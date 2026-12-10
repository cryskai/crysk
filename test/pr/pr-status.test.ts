// The pure builder behind `pr-hero status` (src/pr/pr-status.ts). Raw GitHub facts go in,
// the status object comes out, and no I/O happens here: the shell's fake-gh tests live in
// test/commands/status.test.ts. This file pins what the skill acts on: every next_action
// branch, the override read, the join from a posted finding to its state-block row, the
// triage a finding is owed at its own head, and the two sources of unresolved_blocking.

import { describe, expect, test } from "bun:test";
import {
  MANUAL_REQUIRED_COMMENT_MARKER,
  SKIP_BUDGET_COMMENT_MARKER,
  SKIP_COVERAGE_COMMENT_MARKER,
  SKIP_SIZE_COMMENT_MARKER,
} from "#ci/gates";
import { type LoopPolicy, parseLoopPolicy } from "#ci/loop-policy";
import { OUTCOME_MARKER_PREFIX } from "#ci/outcome";
import { OVERRIDE_DESCRIPTION_PREFIX } from "#ci/override";
import { renderCiAdmissionBlock } from "#ci/review-admission";
import {
  carriedBlockingDescription,
  NOTHING_TO_REVIEW_DESCRIPTION,
} from "#pr/admission";
import {
  AUTO_OVERRIDE_REASON_CODES,
  AUTO_REVIEW_REASON_CODES,
  buildPrStatus,
  loopPolicyAllows,
  PR_STATUS_REASON_CODES,
  type PrStatusFinding,
  type PrStatusInput,
  type PrStatusReviewComment,
  renderPrStatusLines,
  STATUS_WAIT_STARTUP_GRACE_MS,
  shouldWaitPrStatus,
  skillsReloadCommand,
} from "#pr/pr-status";
import {
  COMMIT_STATUS_CONTEXT,
  type CommitStatusFact,
  claimFingerprint,
  findingMarker,
  manualReviewHoldDescription,
  PR_COMMENT_MARKER_PREFIX,
  PR_FINDING_MARKER_PREFIX,
} from "#pr/preflight";
import { type RecoveredTier, TIER_UNRECOVERABLE } from "#rereview/classify";
import {
  renderStateBlock,
  type StateFinding,
  stateFinding,
} from "#rereview/state";
import { adjudicationMarker, CI_ADJUDICATOR_LOGIN } from "#triage/adjudication";
import {
  type TriageTag,
  type TriageVerdict,
  triageMarker,
} from "#triage/triage";
import { matchMarkerPrefix } from "../../src/brand";

const EARLIER = "1".repeat(40);
const CURRENT = "2".repeat(40);
const NOW = Date.parse("2026-10-17T12:00:00Z");

// Minutes before NOW, as the ISO timestamp GitHub would return.
function at(minutesAgo: number): string {
  return new Date(NOW - minutesAgo * 60_000).toISOString();
}

function gate(
  state: string,
  description: string | null,
  minutesAgo = 5,
  targetUrl: string | null = null,
): CommitStatusFact {
  return {
    state,
    context: COMMIT_STATUS_CONTEXT,
    created_at: at(minutesAgo),
    description,
    target_url: targetUrl,
  };
}

const BLOCKING_DESCRIPTION = (n: number) =>
  `pr-hero: ${n} blocking finding(s) — fix and push, or /crysk override`;
const OVERRIDE_DESCRIPTION = `${OVERRIDE_DESCRIPTION_PREFIX}maintainer — no review on this head`;
const SKIP_DESCRIPTION =
  "pr-hero skipped the review: diff over the size gate. /crysk review reviews it anyway";

// One pr-hero summary comment, its state block carrying `rows` (the live findings).
function summary(
  head: string,
  rows: StateFinding[] = [],
  options: { complete?: boolean; reviews?: number } = {},
): string {
  const partial = options.complete === false ? " coverage=partial" : "";
  return [
    `<!-- pr-hero-report head=${head}${partial} -->`,
    "",
    "### Summary",
    "",
    renderStateBlock(head, rows, options.reviews),
  ].join("\n");
}

function stateRow(
  id: string,
  claim: string,
  tier: RecoveredTier = "blocking",
  loc = "src/a.ts:10",
): StateFinding {
  return stateFinding({
    id,
    sev: "CRITICAL",
    tier,
    channel: "inline",
    locs: [loc],
    claim,
  });
}

// A posted finding comment, as renderInlineComment writes it: marker, header, location, claim.
function findingBody(options: {
  head: string;
  claim: string;
  tier?: "blocking" | "advisory";
  path?: string;
  line?: number;
  withHeader?: boolean;
}): string {
  const path = options.path ?? "src/a.ts";
  const line = options.line ?? 10;
  const tier = options.tier ?? "blocking";
  const marker = findingMarker({
    path,
    line,
    headSha: options.head,
    claim: options.claim,
  });
  const header =
    options.withHeader === false
      ? []
      : [
          `${tier === "blocking" ? "🔴" : "🔵"} ${tier} · CRITICAL · introduced · reliability`,
          "",
        ];
  return [marker, "", ...header, `\`${path}:${line}\``, "", options.claim].join(
    "\n",
  );
}

function triageReply(options: {
  id: number;
  parent: number;
  head: string;
  tag: TriageTag;
  verdict?: TriageVerdict;
  actor?: "agent" | "human";
}): { id: number; body: string; in_reply_to_id: number | null } {
  return {
    id: options.id,
    body: `${triageMarker({
      tag: options.tag,
      headSha: options.head,
      actor: options.actor ?? "agent",
      ...(options.verdict === undefined ? {} : { verdict: options.verdict }),
    })}\n\nreasoning`,
    in_reply_to_id: options.parent,
  };
}

// A comment with no author: the engine's own markers come from the CI bot, the only poster status
// reads them from, and anything else from the login the fixtures use for a writer (dev).
function withAuthor<T extends { user?: string; body: string }>(comment: T): T {
  if (comment.user !== undefined) return comment;
  const engine =
    matchMarkerPrefix(comment.body, PR_FINDING_MARKER_PREFIX) !== undefined ||
    matchMarkerPrefix(comment.body, PR_COMMENT_MARKER_PREFIX) !== undefined ||
    matchMarkerPrefix(comment.body, OUTCOME_MARKER_PREFIX) !== undefined;
  return { ...comment, user: engine ? CI_ADJUDICATOR_LOGIN : "dev" };
}

// Every author of a fixture comment has write access, so the reader counts their replies.
function input(overrides: Partial<PrStatusInput> = {}): PrStatusInput {
  const issueComments = (overrides.issueComments ?? []).map(withAuthor);
  const reviewComments = (overrides.reviewComments ?? []).map(withAuthor);
  const authors = [...issueComments, ...reviewComments].map(
    (comment) => comment.user ?? "dev",
  );
  return {
    pr: 12,
    head: CURRENT,
    nowMs: NOW,
    statuses: [],
    ...overrides,
    issueComments,
    reviewComments,
    writers:
      overrides.writers ?? new Map(authors.map((login) => [login, true])),
  };
}

const CLAIM = "the value is stored in seconds and read as milliseconds";

describe("buildPrStatus: next_action, first match wins", () => {
  // Each row is one branch of the table in docs/github-actions.md. The gate and the
  // comments are the whole input; the expectation is the action and the gate state.
  const cases: {
    name: string;
    input: PrStatusInput;
    action: string;
    state: string;
  }[] = [
    {
      name: "a pending gate in flight waits",
      input: input({ statuses: [gate("pending", "pr-hero reviewing", 5)] }),
      action: "wait",
      state: "pending",
    },
    {
      name: "a pending gate past the 90-minute window is not in flight, so review",
      input: input({ statuses: [gate("pending", "pr-hero reviewing", 120)] }),
      action: "review",
      state: "pending",
    },
    {
      // Stage 2 #12: the gate's hold is no run, fresh or not; a human picks review or override.
      name: "a fresh manual-review hold is not in flight: review or override",
      input: input({
        statuses: [
          gate(
            "pending",
            "crysk: waiting for a manual review (review budget for this PR is used up); carried from aaaaaaa — /crysk review or /crysk override",
            5,
          ),
        ],
      }),
      action: "override-or-fix",
      state: "pending",
    },
    {
      name: "no pr-hero status on the head means review",
      input: input(),
      action: "review",
      state: "none",
    },
    {
      name: "an errored gate means review",
      input: input({ statuses: [gate("error", "review did not finish")] }),
      action: "review",
      state: "error",
    },
    {
      name: "a passed gate is done",
      input: input({ statuses: [gate("success", "review posted")] }),
      action: "done",
      state: "success",
    },
    {
      name: "an override that turned the gate green is done",
      input: input({ statuses: [gate("success", OVERRIDE_DESCRIPTION)] }),
      action: "done",
      state: "success",
    },
    {
      name: "a red gate with an untriaged blocking finding on this head needs triage",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
        ],
      }),
      action: "triage",
      state: "failure",
    },
    {
      name: "a red gate whose dismissed blocking finding has no CI ruling needs a recheck",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
        ],
      }),
      action: "recheck",
      state: "failure",
    },
    {
      name: "a red gate with an applied blocking finding needs a fix",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
        ],
      }),
      action: "fix",
      state: "failure",
    },
    {
      name: "a reply stamped with the reviewed head answers a finding carried from an earlier head",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "applied",
          }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
        ],
      }),
      action: "fix",
      state: "failure",
    },
    {
      name: "a triage reply at a head that is neither the posted nor the reviewed one does not answer",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: "9".repeat(40),
            tag: "applied",
          }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
        ],
      }),
      action: "triage",
      state: "failure",
    },
    {
      name: "one untriaged blocking finding outranks an applied one",
      input: input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(2))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
          {
            id: 3,
            body: findingBody({
              head: CURRENT,
              claim: "a second claim that nobody has answered",
              line: 20,
            }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM),
              stateRow("R002", "a second claim that nobody has answered"),
            ]),
          },
        ],
      }),
      action: "triage",
      state: "failure",
    },
    {
      name: "a skipped review with no blocking finding is override-or-fix",
      input: input({ statuses: [gate("failure", SKIP_DESCRIPTION)] }),
      action: "override-or-fix",
      state: "failure",
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const status = buildPrStatus(row.input);
      expect(status.next_action).toBe(row.action as typeof status.next_action);
      expect(status.gate.state).toBe(row.state as typeof status.gate.state);
      expect(status.reason.length).toBeGreaterThan(0);
    });
  }

  test("the stale-pending reason names the 90-minute window, so an operator sees why review", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("pending", "pr-hero reviewing", 120)] }),
    );
    expect(status.reason).toMatch(/90-minute/);
  });

  test("the skip reason names the skip, so the skill is not misled into a fix", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", SKIP_DESCRIPTION)] }),
    );
    expect(status.reason).toMatch(/skipped/);
  });
});

describe("buildPrStatus: gate", () => {
  test("pending_in_flight is true for a fresh pending and false for a stale one", () => {
    expect(
      buildPrStatus(input({ statuses: [gate("pending", "x", 5)] })).gate
        .pending_in_flight,
    ).toBe(true);
    expect(
      buildPrStatus(input({ statuses: [gate("pending", "x", 120)] })).gate
        .pending_in_flight,
    ).toBe(false);
  });

  test("the override is active only on a newest success with the prefix, and names its login", () => {
    const override = buildPrStatus(
      input({ statuses: [gate("success", OVERRIDE_DESCRIPTION)] }),
    ).gate.override;
    expect(override).toEqual({ active: true, by: "maintainer" });
    const plain = buildPrStatus(
      input({ statuses: [gate("success", "review posted")] }),
    ).gate.override;
    expect(plain).toEqual({ active: false, by: null });
  });

  test("an override that a later review superseded is not the newest, so it is not active", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate("success", OVERRIDE_DESCRIPTION, 30),
          gate("failure", BLOCKING_DESCRIPTION(1), 5),
        ],
      }),
    );
    expect(status.gate.state).toBe("failure");
    expect(status.gate.override).toEqual({ active: false, by: null });
  });

  test("the gate carries its description, target_url and created_at from the newest row", () => {
    const url = "https://github.com/MusiveTech/musive/actions/runs/9";
    const status = buildPrStatus(
      input({ statuses: [gate("success", "review posted", 5, url)] }),
    );
    expect(status.gate.description).toBe("review posted");
    expect(status.gate.target_url).toBe(url);
    expect(status.gate.created_at).toBe(at(5));
  });

  test("with no status, the gate's fields are null, not invented", () => {
    const status = buildPrStatus(input());
    expect(status.gate).toEqual({
      state: "none",
      description: null,
      target_url: null,
      created_at: null,
      pending_in_flight: false,
      override: { active: false, by: null },
    });
  });
});

describe("buildPrStatus: report and output shape", () => {
  test("the envelope names its schema, the PR and the PR's head", () => {
    const status = buildPrStatus(input());
    expect(status.schema).toBe("pr-hero.status/v1");
    expect(status.pr).toBe(12);
    expect(status.head).toBe(CURRENT);
  });

  test("the report reads the summary's head, completeness and reviews", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 100, body: summary(CURRENT, [], { reviews: 3 }) },
        ],
      }),
    );
    expect(status.report).toEqual({
      head: CURRENT,
      complete: true,
      reviews: 3,
      outcome_code: null,
      engine_version: null,
    });
  });

  test("a partial summary reads as incomplete, not complete", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 100, body: summary(CURRENT, [], { complete: false }) },
        ],
      }),
    );
    expect(status.report.complete).toBe(false);
  });

  test("with no summary the report fields are null, and nothing is invented", () => {
    expect(buildPrStatus(input()).report).toEqual({
      head: null,
      complete: null,
      reviews: null,
      outcome_code: null,
      engine_version: null,
    });
  });

  test("outcome_code is the newest outcome comment's code", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 200,
            body: `<!-- crysk-outcome v=1 head=${CURRENT} run=1 attempt=1 -->\n\n### CRYSK-CRED-MISSING\n\nbody`,
          },
          {
            id: 201,
            body: `<!-- crysk-outcome v=1 head=${CURRENT} run=2 attempt=1 -->\n\n### CRYSK-CANCELLED: not reviewed\n\nbody`,
          },
        ],
      }),
    );
    expect(status.report.outcome_code).toBe("CRYSK-CANCELLED");
  });

  test("an outcome comment posted before the rename reports its code as CRYSK-*", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 200,
            body: `<!-- pr-hero-outcome v=1 head=${CURRENT} run=1 attempt=1 -->\n\n### PRH-CRED-MISSING\n\nbody`,
          },
          {
            id: 201,
            body: `<!-- pr-hero-outcome v=1 head=${CURRENT} run=2 attempt=1 -->\n\n### PRH-CANCELLED: not reviewed\n\nbody`,
          },
        ],
      }),
    );
    expect(status.report.outcome_code).toBe("CRYSK-CANCELLED");
  });

  test("an older outcome's code is not used when the newest outcome has none", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 200,
            body: `<!-- pr-hero-outcome v=1 head=${CURRENT} run=1 attempt=1 -->\n\n### CRYSK-CRED-MISSING`,
          },
          {
            id: 201,
            body: `<!-- pr-hero-outcome v=1 head=${CURRENT} run=2 attempt=1 -->\n\nno heading`,
          },
        ],
      }),
    );
    expect(status.report.outcome_code).toBeNull();
  });

  test("the line renderer names the action and never carries an escape byte", () => {
    const lines = renderPrStatusLines(
      buildPrStatus(input({ statuses: [gate("success", "review posted")] })),
    );
    expect(lines.join("\n")).toContain("done");
    for (const line of lines) expect(line).not.toContain("\x1b");
  });
});

describe("buildPrStatus: findings", () => {
  test("a posted finding is reported from its marker, on its own head", () => {
    const status = buildPrStatus(
      input({
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM, line: 33 }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings).toEqual([
      {
        id: null,
        path: "src/a.ts",
        line: 33,
        head: EARLIER,
        comment_id: 41,
        channel: "inline",
        severity: "CRITICAL",
        tier: "blocking",
        blocking: true,
        live_on_head: false,
        triage: null,
        ci_verdict: null,
        needs_reply: false,
        inconclusive_heads: 0,
        claim: null,
        locs: [],
        claim_matches_comment: null,
        claim_head: null,
      },
    ]);
  });

  test("an issue-comment finding is the outside channel, and findings come out in comment order", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 60,
            body: findingBody({ head: CURRENT, claim: "b", path: "src/b.ts" }),
          },
        ],
        reviewComments: [
          {
            id: 50,
            body: findingBody({ head: CURRENT, claim: "a" }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings.map((f) => [f.comment_id, f.channel])).toEqual([
      [50, "inline"],
      [60, "outside"],
    ]);
  });

  test("a comment without a finding marker is not a finding, and neither is the summary", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
          { id: 101, body: "a human's reply, with no marker at all" },
        ],
      }),
    );
    // The state row is a live finding with no thread (the gate counts it), so it is emitted; the
    // human reply and the summary are still not findings.
    expect(status.findings.map((f) => [f.id, f.comment_id])).toEqual([
      ["R001", null],
    ]);
  });

  test("the state block joins a finding by claim fingerprint and supplies the id", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R002", CLAIM)]) },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]?.id).toBe("R002");
    expect(status.findings[0]?.live_on_head).toBe(true);
  });

  test("the severity and tier come from the header, and the state row supplies them when the header is missing", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R003", CLAIM, "advisory")]),
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              withHeader: false,
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]).toMatchObject({
      id: "R003",
      severity: "CRITICAL",
      tier: "advisory",
    });
  });

  test("a claim-less state row joins by its location, the way the engine binds a prior with no claim", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R004", "")]) },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]?.id).toBe("R004");
  });

  test("two findings with the same claim on different paths join to different rows", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "blocking", "src/a.ts:10"),
              stateRow("R002", CLAIM, "blocking", "src/b.ts:10"),
            ]),
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              path: "src/a.ts",
            }),
            in_reply_to_id: null,
          },
          {
            id: 2,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              path: "src/b.ts",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings.map((f) => f.id)).toEqual(["R001", "R002"]);
  });

  test("a finding whose row sits on another path does not join it, and is live only on its own head", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "blocking", "src/a.ts:10"),
            ]),
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              path: "src/b.ts",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]?.id).toBeNull();
    expect(status.findings[0]?.live_on_head).toBe(true);
  });

  test("live_on_head is true for a state-block row or a finding posted on this head, and false otherwise", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [stateRow("R005", "carried claim")]),
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: "carried claim" }),
            in_reply_to_id: null,
          },
          {
            id: 2,
            body: findingBody({
              head: EARLIER,
              claim: "a fixed claim",
              line: 5,
            }),
            in_reply_to_id: null,
          },
          {
            id: 3,
            body: findingBody({ head: CURRENT, claim: "a new claim", line: 6 }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings.map((f) => f.live_on_head)).toEqual([
      true,
      false,
      true,
    ]);
  });

  test("triage is the newest reply in the thread, and applied has no verdict", () => {
    const status = buildPrStatus(
      input({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "rejected",
          }),
          triageReply({ id: 3, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.findings[0]?.triage).toEqual({
      tag: "applied",
      verdict: null,
      actor: "agent",
      head: CURRENT,
    });
  });

  // triage-without-skill S1: a plain `applied` reply reads as the marker crysk triage reply would write.
  test("a plain applied reply is the finding's triage, at the finding's head, by a human", () => {
    const status = buildPrStatus(
      input({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          { id: 2, body: "applied, fixed in the next push", in_reply_to_id: 1 },
        ],
      }),
    );
    expect(status.findings[0]?.triage).toEqual({
      tag: "applied",
      verdict: null,
      actor: "human",
      head: CURRENT,
    });
  });

  test("a reply to another thread is not this finding's triage", () => {
    const status = buildPrStatus(
      input({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 99, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.findings[0]?.triage).toBeNull();
  });
});

describe("buildPrStatus: a renamed file still joins its state row", () => {
  // The re-review rewrites a row's locs to the new path, while the posted comment's marker keeps
  // the path it was posted on. GitHub's live review comment follows the rename, so its live path
  // binds the row, as the engine's own callers do (pr/discovery.ts passes livePath and liveLine).
  test("a row on the new path binds through the live path, so the finding is live and owes triage", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: gate red, see the findings")],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "blocking", "src/new.ts:10"),
            ]),
          },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({
              head: EARLIER,
              claim: CLAIM,
              path: "src/old.ts",
              line: 10,
              tier: "blocking",
            }),
            in_reply_to_id: null,
            path: "src/new.ts",
            line: 10,
          },
        ],
      }),
    );
    const [finding] = status.findings;
    expect(finding?.id).toBe("R001");
    expect(finding?.live_on_head).toBe(true);
    expect(status.next_action).toBe("triage");
  });
});

describe("buildPrStatus: an unrecoverable tier still blocks", () => {
  // The gate's own rule counts a row whose tier cannot be read as blocking (rereview/state.ts
  // unresolvedBlockingCount), and a finding with no readable tier at all is unrecoverable too
  // (priorsFromPostedMarkers), so this read counts both. The tier reads as unrecoverable, never null:
  // an unreadable tier is named, not dropped.
  test("an unrecoverable live finding with no reply on a red gate is triage, not override-or-fix", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: gate red, see the findings")],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, TIER_UNRECOVERABLE),
            ]),
          },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              withHeader: false,
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
    expect(status.unresolved_blocking).toBe(1);
  });

  test("blocking is true for an unrecoverable tier and false for an advisory one, and tier stays as reported", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, TIER_UNRECOVERABLE),
              stateRow(
                "R002",
                "a second claim the reviewers raised as advisory",
                "advisory",
                "src/b.ts:20",
              ),
            ]),
          },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              withHeader: false,
            }),
            in_reply_to_id: null,
          },
          {
            id: 42,
            body: findingBody({
              head: CURRENT,
              claim: "a second claim the reviewers raised as advisory",
              tier: "advisory",
              path: "src/b.ts",
              line: 20,
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const [unrecoverable, advisory] = status.findings;
    expect(unrecoverable?.tier).toBe(TIER_UNRECOVERABLE);
    expect(unrecoverable?.blocking).toBe(true);
    expect(advisory?.tier).toBe("advisory");
    expect(advisory?.blocking).toBe(false);
  });

  test("an unparseable badge with no state row blocks: tier is unrecoverable and the finding is counted", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: gate red, see the findings")],
        reviewComments: [
          {
            id: 41,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              withHeader: false,
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const [finding] = status.findings;
    expect(finding?.id).toBeNull();
    expect(finding?.tier).toBe(TIER_UNRECOVERABLE);
    expect(finding?.blocking).toBe(true);
    expect(status.unresolved_blocking).toBe(1);
    expect(status.next_action).toBe("triage");
  });
});

describe("buildPrStatus: unresolved_blocking", () => {
  test("a red gate's own count wins when its description carries one", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(3))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.unresolved_blocking).toBe(3);
  });

  test("with no count in the description, it is the live blocking findings on this head", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", SKIP_DESCRIPTION)],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            id: 2,
            body: findingBody({
              head: EARLIER,
              claim: "an advisory claim",
              tier: "advisory",
              line: 4,
            }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.unresolved_blocking).toBe(1);
  });

  test("a finding posted on an older head with no state row is not counted as live", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", SKIP_DESCRIPTION)],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.unresolved_blocking).toBe(0);
  });
});

// A top-level issue-comment reply (the outside-channel finding's only kind of reply). It
// binds to its finding by the link triage/reply writes: `In reply to: <url>#issuecomment-<id>`.
function issueReply(options: {
  id: number;
  parent: number;
  head: string;
  tag: TriageTag;
  verdict?: TriageVerdict;
}): { id: number; body: string } {
  return {
    id: options.id,
    body: [
      triageMarker({
        tag: options.tag,
        headSha: options.head,
        actor: "agent",
        ...(options.verdict === undefined ? {} : { verdict: options.verdict }),
      }),
      "",
      "reasoning",
      "",
      `In reply to: https://github.com/MusiveTech/musive/pull/12#issuecomment-${options.parent}`,
    ].join("\n"),
  };
}

// A green gate is not the end of the loop while a finding on this head has no reply. The
// triage skill answers every finding, advisory included, so `done` needs every finding posted
// on the current head to be answered at that head. An override is a human's unlock, so it stays
// `done` whatever the findings say.
describe("buildPrStatus: a red partial review is run again (S6)", () => {
  const PARTIAL =
    "pr-hero: review partial (1 of 4 hunters failed, set 938084) — /crysk review retries it";
  const PARTIAL_CARRIED =
    "pr-hero: review partial (1 of 4 hunters failed, set 938084) carried from aaaaaaa — /crysk review retries it";

  test("a red gate that is a partial review is review, naming the partial review and the retry", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", PARTIAL)] }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason).toBe(
      "The last review of this head was partial (some reviewers failed); run /crysk review, which retries it. If the same reviewers fail every time (an unavailable model, a broken route), fix that route or override the gate.",
    );
  });

  test("the carried form of the partial review reads the same way", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", PARTIAL_CARRIED)] }),
    );
    expect(status.next_action).toBe("review");
  });

  // W3-PARTIAL F004: a retry already failed the same way, so the repeat form asks for a route fix or an override, not review.
  test("the repeat form of the partial review asks for a fix or an override", () => {
    const REPEAT =
      "pr-hero: review partial again (1 of 4 hunters failed, set 938084) — fix the failing route or /crysk override";
    const status = buildPrStatus(
      input({ statuses: [gate("failure", REPEAT)] }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason).toBe(
      "The review is partial again with the same hunters failing: a retry already failed the same way; fix the failing hunter's route (model or provider) or run /crysk override.",
    );
  });

  // W4-R363 S1: a partial text from before the set key is still a partial verdict, so the gate reads it.
  test("a partial text without a set key is still the partial review verdict", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "failure",
            "pr-hero: review partial (1 of 4 hunters failed) — /crysk review retries it",
          ),
        ],
      }),
    );
    expect(status.next_action).toBe("review");
  });

  test("a red partial review names no blocking count: unresolved_blocking is the live count, zero here", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", PARTIAL)] }),
    );
    expect(status.unresolved_blocking).toBe(0);
  });
});

describe("buildPrStatus: a partial review of this head is run again", () => {
  // The engine's own admission re-runs a partial review of the same head (partialSameHead in
  // ci/review-admission.ts). A green gate over such a review must read as review, not done, or
  // a partial run settles as complete. The same marker on an older head is that head's history.
  test("a green gate over a partial review of this head is review, with the partial reason", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "pr-hero: review passed")],
        issueComments: [
          { id: 100, body: summary(CURRENT, [], { complete: false }) },
        ],
      }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason).toBe(
      "The last review of this head was partial (some reviewers failed); run /crysk review.",
    );
  });

  test("a green gate over a partial review of an older head keeps the normal rows", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "pr-hero: review passed")],
        issueComments: [
          { id: 100, body: summary(EARLIER, [], { complete: false }) },
        ],
      }),
    );
    expect(status.next_action).toBe("done");
  });
});

describe("buildPrStatus: a green gate still owes a reply on this head", () => {
  const green = (extra: Partial<PrStatusInput> = {}) =>
    input({ statuses: [gate("success", "review posted")], ...extra });

  test("green plus one untriaged advisory on this head is triage, and the reason counts it", () => {
    const status = buildPrStatus(
      green({
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
    expect(status.reason).toMatch(
      /^The gate is green, but 1 finding\(s\) on this head have no reply yet/,
    );
    expect(status.unresolved_blocking).toBe(0);
  });

  test("green with every finding on this head triaged at this head is done", () => {
    const status = buildPrStatus(
      green({
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          {
            id: 3,
            body: findingBody({
              head: CURRENT,
              claim: "a second claim",
              line: 20,
            }),
            in_reply_to_id: null,
          },
          triageReply({ id: 4, parent: 3, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("done");
  });

  test("green with an untriaged finding only on an older head is done", () => {
    const status = buildPrStatus(
      green({
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: EARLIER,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.next_action).toBe("done");
  });

  test("an override with an untriaged finding on this head is done", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", OVERRIDE_DESCRIPTION)],
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.next_action).toBe("done");
    expect(status.gate.override.active).toBe(true);
  });

  test("a reply at another head does not answer a green gate's finding on this head", () => {
    const status = buildPrStatus(
      green({
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: EARLIER,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("an outside-channel finding on this head with no reply is owed one", () => {
    const status = buildPrStatus(
      green({
        issueComments: [
          {
            id: 60,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("an outside-channel finding answered by a reply that links it, at this head, is done", () => {
    const status = buildPrStatus(
      green({
        issueComments: [
          {
            id: 60,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
          },
          issueReply({
            id: 61,
            parent: 60,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
      }),
    );
    expect(status.next_action).toBe("done");
    expect(status.findings[0]?.triage).toEqual({
      tag: "dismissed",
      verdict: "upheld",
      actor: "agent",
      head: CURRENT,
    });
  });

  test("an issue reply that links a different comment does not answer this finding", () => {
    const status = buildPrStatus(
      green({
        issueComments: [
          {
            id: 60,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
          },
          issueReply({
            id: 61,
            parent: 6,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("a red gate whose blocking outside-channel finding is answered at this head is override-or-fix, never a recheck that cannot settle it", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        issueComments: [
          {
            id: 60,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
          },
          issueReply({
            id: 61,
            parent: 60,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
      }),
    );
    // An outside-channel finding has no review thread, so the CI adjudicator never rules on it:
    // a recheck could not settle it, and only a fix or an override can.
    expect(status.next_action).toBe("override-or-fix");
  });
});

describe("buildPrStatus: the CI adjudicator's ruling on a dismissal", () => {
  const CLAIM_TWO = "a second claim the author dismissed on another line";
  const NEW_REASON =
    "The gate is red with 1 live blocking finding(s), all triaged and none applied or pending a CI ruling (a rejected dismissal, or a deferred or misclassified tag, never leaves the count): fix and push, or override the gate.";

  // One blocking inline finding whose newest reply is a dismissed, upheld triage at CURRENT.
  function dismissed(extra: PrStatusReviewComment[] = []): PrStatusInput {
    return input({
      statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
      reviewComments: [
        {
          id: 1,
          body: findingBody({ head: CURRENT, claim: CLAIM }),
          in_reply_to_id: null,
        },
        triageReply({
          id: 2,
          parent: 1,
          head: CURRENT,
          tag: "dismissed",
          verdict: "upheld",
        }),
        ...extra,
      ],
      issueComments: [
        { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
      ],
    });
  }

  function ruling(options: {
    id: number;
    user: string;
    reply: number;
    verdict: "upheld" | "rejected" | "inconclusive";
    head?: string;
  }): PrStatusReviewComment {
    return {
      id: options.id,
      user: options.user,
      body: `${adjudicationMarker({
        verdict: options.verdict,
        reply: options.reply,
        head: options.head ?? CURRENT,
      })}\n\nruling`,
      in_reply_to_id: 1,
    };
  }

  test("(a) a dismissal with no bot reply has no ruling and needs a recheck", () => {
    const status = buildPrStatus(dismissed());
    expect(status.findings[0]?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
    expect(status.reason).toMatch(/comment \/crysk recheck/);
  });

  test("(b) a bot ruling upheld on the newest reply and this head counts, and the review no longer waits on it", () => {
    const status = buildPrStatus(
      dismissed([
        ruling({
          id: 3,
          user: CI_ADJUDICATOR_LOGIN,
          reply: 2,
          verdict: "upheld",
        }),
      ]),
    );
    expect(status.findings[0]?.ci_verdict).toBe("upheld");
    expect(status.next_action).toBe("review");
    expect(status.reason).toMatch(/upheld every dismissal/);
  });

  // #348 F002: the gate counts a blocking finding this read cannot see (one only in the summary).
  test("(j) every visible dismissal upheld, but the gate counts more: not review again", () => {
    const upheld = ruling({
      id: 3,
      user: CI_ADJUDICATOR_LOGIN,
      reply: 2,
      verdict: "upheld",
    });
    const status = buildPrStatus({
      ...dismissed([upheld]),
      statuses: [gate("failure", BLOCKING_DESCRIPTION(2))],
    });
    expect(status.next_action).toBe("override-or-fix");
  });

  // #348 F001: an upheld dismissal left the gate's count, so the fallback count leaves it too.
  test("(k) a green gate after the review that consumed an upheld dismissal reports 0 unresolved", () => {
    const upheld = ruling({
      id: 3,
      user: CI_ADJUDICATOR_LOGIN,
      reply: 2,
      verdict: "upheld",
    });
    const status = buildPrStatus({
      ...dismissed([upheld]),
      statuses: [gate("success", "review posted")],
    });
    expect(status.unresolved_blocking).toBe(0);
  });

  test("(c) the same marker posted by another login is not the adjudicator's ruling", () => {
    const status = buildPrStatus(
      dismissed([
        ruling({ id: 3, user: "mallory", reply: 2, verdict: "upheld" }),
      ]),
    );
    expect(status.findings[0]?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  // odd/tasks/platform-commands.md (platform repo) S5: in platform mode the run posts as the platform
  // App's bot, so its ruling counts when that same bot posted the finding it rules on.
  function postedBy(
    login: string | undefined,
    extra: PrStatusReviewComment[],
    adjudicatorTrust?: PrStatusInput["adjudicatorTrust"],
  ): PrStatusInput {
    const base = dismissed(extra);
    return {
      ...base,
      reviewComments: base.reviewComments.map((c) =>
        c.id === 1 ? { ...c, user: login } : c,
      ),
      ...(adjudicatorTrust === undefined ? {} : { adjudicatorTrust }),
    };
  }
  const platformRuling = (user: string) =>
    ruling({ id: 3, user, reply: 2, verdict: "upheld" });
  const CI_PLATFORM = { kind: "ci", platformActor: "crysk-ai[bot]" } as const;

  test("(c2) a run's read counts the platform bot's ruling on a finding that bot posted", () => {
    const status = buildPrStatus(
      postedBy("crysk-ai[bot]", [platformRuling("crysk-ai[bot]")], CI_PLATFORM),
    );
    expect(status.findings[0]?.ci_verdict).toBe("upheld");
    expect(status.next_action).toBe("review");
  });

  test("(c3) a run's read ignores any other bot, even on a finding that bot posted, and a standalone run trusts no bot but github-actions", () => {
    for (const [poster, ruler, trust] of [
      ["other-app[bot]", "other-app[bot]", CI_PLATFORM],
      ["crysk-ai[bot]", "other-app[bot]", CI_PLATFORM],
      ["crysk-ai[bot]", "crysk-ai[bot]", undefined],
      [undefined, "crysk-ai[bot]", CI_PLATFORM],
    ] as const) {
      const status = buildPrStatus(
        postedBy(poster, [platformRuling(ruler)], trust),
      );
      expect(status.findings[0]?.ci_verdict).toBeNull();
    }
  });

  test("(c4) crysk status on a developer's machine counts an App bot's ruling on a finding it posted, never a person's", () => {
    const local = { kind: "local" } as const;
    expect(
      buildPrStatus(
        postedBy("crysk-ai[bot]", [platformRuling("crysk-ai[bot]")], local),
      ).findings[0]?.ci_verdict,
    ).toBe("upheld");
    for (const [poster, ruler] of [
      ["mallory", "mallory"],
      ["crysk-ai[bot]", "other-app[bot]"],
    ] as const) {
      expect(
        buildPrStatus(postedBy(poster, [platformRuling(ruler)], local))
          .findings[0]?.ci_verdict,
      ).toBeNull();
    }
  });

  test("(d) a bot ruling on another head is not counted", () => {
    const status = buildPrStatus(
      dismissed([
        ruling({
          id: 3,
          user: CI_ADJUDICATOR_LOGIN,
          reply: 2,
          verdict: "upheld",
          head: EARLIER,
        }),
      ]),
    );
    expect(status.findings[0]?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(e) a bot ruling on an older triage reply does not rule on a newer dismissal", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          triageReply({
            id: 4,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          ruling({
            id: 5,
            user: CI_ADJUDICATOR_LOGIN,
            reply: 2,
            verdict: "upheld",
          }),
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.findings[0]?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(f) an inconclusive bot ruling still needs a recheck", () => {
    const status = buildPrStatus(
      dismissed([
        ruling({
          id: 3,
          user: CI_ADJUDICATOR_LOGIN,
          reply: 2,
          verdict: "inconclusive",
        }),
      ]),
    );
    expect(status.findings[0]?.ci_verdict).toBe("inconclusive");
    expect(status.next_action).toBe("recheck");
  });

  test("(g) a bot ruling rejected leaves the dismissal counted, with the new reason text", () => {
    const status = buildPrStatus(
      dismissed([
        ruling({
          id: 3,
          user: CI_ADJUDICATOR_LOGIN,
          reply: 2,
          verdict: "rejected",
        }),
      ]),
    );
    expect(status.findings[0]?.ci_verdict).toBe("rejected");
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason).toBe(NEW_REASON);
  });

  test("(h) a live deferred finding keeps the gate red even when the dismissal was upheld", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(2))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          ruling({
            id: 3,
            user: CI_ADJUDICATOR_LOGIN,
            reply: 2,
            verdict: "upheld",
          }),
          {
            id: 4,
            body: findingBody({ head: CURRENT, claim: CLAIM_TWO, line: 20 }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 5,
            parent: 4,
            head: CURRENT,
            tag: "deferred",
            verdict: "upheld",
          }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM),
              stateRow("R002", CLAIM_TWO, "blocking", "src/a.ts:20"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).not.toBe("review");
    expect(status.next_action).toBe("override-or-fix");
  });

  test("(i) an applied finding still wins over a ruled dismissal", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(2))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          ruling({
            id: 3,
            user: CI_ADJUDICATOR_LOGIN,
            reply: 2,
            verdict: "upheld",
          }),
          {
            id: 4,
            body: findingBody({ head: CURRENT, claim: CLAIM_TWO, line: 20 }),
            in_reply_to_id: null,
          },
          triageReply({ id: 5, parent: 4, head: CURRENT, tag: "applied" }),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM),
              stateRow("R002", CLAIM_TWO, "blocking", "src/a.ts:20"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("fix");
  });
});

describe("buildPrStatus: a live blocking row with no comment thread", () => {
  const CLAIM_TWO = "a second claim that only the state block carries";
  const BUDGET_DESCRIPTION =
    "pr-hero: review budget for this PR is used up — /crysk review reviews this head";
  const MANUAL_DESCRIPTION =
    "pr-hero: review needs a manual trigger (ci_review_policy is manual_only) — /crysk review reviews this head";

  test("(a) a state row with no comment behind a red gate is a finding with no thread, and it is owed a reply", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "blocking", "src/b.ts:42"),
            ]),
          },
        ],
      }),
    );
    expect(status.findings).toHaveLength(1);
    expect(status.findings[0]).toMatchObject({
      id: "R001",
      path: "src/b.ts",
      line: 42,
      head: null,
      comment_id: null,
      channel: "inline",
      tier: "blocking",
      blocking: true,
      live_on_head: true,
      triage: null,
      ci_verdict: null,
    });
    expect(status.unresolved_blocking).toBe(1);
    expect(status.next_action).toBe("triage");
    expect(status.reason).toBe(
      "1 live blocking finding(s) on this head have no triage reply that answers this review; triage them first.",
    );
  });

  // #348 R001/R003: the upheld dismissal was consumed, the gate still counts a summary-only row.
  // The summary-only row is owed a reply, never review: review would loop on the same red gate.
  test("(b) upheld dismissals consumed and one summary-only blocking row: never review, the row is owed a reply", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
          {
            id: 3,
            user: CI_ADJUDICATOR_LOGIN,
            body: `${adjudicationMarker({
              verdict: "upheld",
              reply: 2,
              head: CURRENT,
            })}\n\nruling`,
            in_reply_to_id: 1,
          },
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM),
              stateRow("R002", CLAIM_TWO, "blocking", "src/c.ts:7"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
    expect(status.next_action).not.toBe("review");
    expect(status.reason).toBe(
      "1 live blocking finding(s) on this head have no triage reply that answers this review; triage them first.",
    );
    expect(status.reason).not.toMatch(/upheld every dismissal/);
  });

  test("(c) a used-up automatic budget with no live blocking finding is review", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", BUDGET_DESCRIPTION)] }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason).toMatch(/automatic review budget/);
    expect(status.reason).toMatch(/\/crysk review/);
  });

  test("(c) a manual_only policy with no live blocking finding is review", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("failure", MANUAL_DESCRIPTION)] }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason).toMatch(/manual-only|manual_only/);
    expect(status.reason).toMatch(/\/crysk review/);
  });

  test("(c) a used-up budget answers review even with a live blocking finding (no push gets reviewed there; review #348 R006)", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BUDGET_DESCRIPTION)],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.next_action).toBe("review");
  });

  test("R006: a budget gate after a push with an older head's thread-less row answers review, not fix", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BUDGET_DESCRIPTION)],
        issueComments: [
          {
            id: 100,
            body: summary("0".repeat(40), [
              stateRow("R001", CLAIM, "blocking", "src/b.ts:42"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("review");
  });

  test("R006: a skipped gate with a thread-less row falls to the skip branch, not fix", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "failure",
            "pr-hero skipped the review: the diff is over the size gate — /crysk review reviews it anyway",
          ),
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "blocking", "src/b.ts:42"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason).toContain("was skipped");
  });

  test("(d) a row bound to its posted comment is emitted once, with its comment", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.findings).toHaveLength(1);
    expect(status.findings[0]?.comment_id).toBe(1);
    expect(status.findings[0]?.id).toBe("R001");
    expect(status.unresolved_blocking).toBe(1);
  });

  test("unresolved_blocking counts a threaded and an unthreaded row once each", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BUDGET_DESCRIPTION)],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM),
              stateRow("R002", CLAIM_TWO, "blocking", "src/c.ts:7"),
            ]),
          },
        ],
      }),
    );
    expect(status.unresolved_blocking).toBe(2);
    expect(status.findings.filter((f) => f.comment_id === null)).toHaveLength(
      1,
    );
  });

  // PR #472: a first review's outside-diff advisories live only in the summary. A green gate is still
  // done (no thread can carry a reply), but the reason must name them, or the loop merges unread.
  test("a green gate with a summary-only advisory is done, and the reason names it", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "review posted")],
        issueComments: [
          {
            id: 100,
            body: summary(CURRENT, [
              stateRow("R001", CLAIM, "advisory", "src/c.ts:7"),
            ]),
          },
        ],
      }),
    );
    expect(status.next_action).toBe("done");
    expect(status.reason).toBe(
      "The review on this head passed the gate, and every finding on this head has a reply. 1 finding(s) live only in the summary comment (outside the diff, no thread to reply in); read them there before merging.",
    );
  });

  // PR #475 R002: every green `done`, not only the plain one, names the summary-only rows.
  test.each([
    ["an override", OVERRIDE_DESCRIPTION],
    [
      "an unverified-fixes green",
      "crysk: 1 answered finding(s), fixes unverified (review budget for this PR is used up); carried from aaaaaaa",
    ],
    [
      "a nothing-to-review green",
      "crysk: nothing to review — every changed file is excluded",
    ],
  ])(
    "%s with a summary-only advisory names it in its done reason",
    (_name, description) => {
      const status = buildPrStatus(
        input({
          statuses: [gate("success", description)],
          issueComments: [
            {
              id: 100,
              body: summary(CURRENT, [
                stateRow("R001", CLAIM, "advisory", "src/c.ts:7"),
              ]),
            },
          ],
        }),
      );
      expect(status.next_action).toBe("done");
      expect(status.reason).toContain(
        "1 finding(s) live only in the summary comment (outside the diff, no thread to reply in); read them there before merging.",
      );
    },
  );
});

describe("buildPrStatus — answering a row with no comment", () => {
  const RED = gate("failure", BLOCKING_DESCRIPTION(1));

  // A top-level reply that names a summary row (triage/triage.ts `row`).
  function rowReply(options: {
    id: number;
    row: string;
    head: string;
    tag: TriageTag;
    verdict?: TriageVerdict;
  }): { id: number; body: string } {
    return {
      id: options.id,
      body: `${triageMarker({
        tag: options.tag,
        headSha: options.head,
        actor: "agent",
        row: options.row,
        ...(options.verdict === undefined ? {} : { verdict: options.verdict }),
      })}\n\nreasoning`,
    };
  }

  // The summary for CURRENT with one blocking row R001 and no finding comment, posted by the CI bot.
  function rowSummary(
    extra: { id: number; body: string; user?: string; created_at?: string }[],
  ) {
    return input({
      statuses: [RED],
      issueComments: [
        {
          id: 100,
          user: CI_ADJUDICATOR_LOGIN,
          body: summary(CURRENT, [stateRow("R001", CLAIM)]),
        },
        ...extra,
      ],
    });
  }

  // The CI adjudicator's ruling on a row reply: a top-level comment that names the reply by its id.
  function rowRuling(options: {
    id: number;
    reply: number;
    verdict: "upheld" | "rejected" | "inconclusive";
    user?: string;
    head?: string;
  }): { id: number; user: string; body: string } {
    return {
      id: options.id,
      user: options.user ?? CI_ADJUDICATOR_LOGIN,
      body: `${adjudicationMarker({
        verdict: options.verdict,
        reply: options.reply,
        head: options.head ?? CURRENT,
      })}\n\nruling`,
    };
  }

  // The dismissal the author typed on R001 at CURRENT, comment id 60, by a person.
  function rowDismissal(verdict: TriageVerdict = "upheld"): {
    id: number;
    user: string;
    body: string;
  } {
    return {
      ...rowReply({
        id: 60,
        row: "R001",
        head: CURRENT,
        tag: "dismissed",
        verdict,
      }),
      user: "dev",
    };
  }

  test("1: with no reply, the row is owed a triage and its triage is null", () => {
    const status = buildPrStatus(rowSummary([]));
    expect(status.next_action).toBe("triage");
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.comment_id).toBeNull();
    expect(row?.triage).toBeNull();
  });

  test("2: an applied row reply stamped with the reviewed head answers the row, so it is fixed", () => {
    const status = buildPrStatus(
      rowSummary([
        rowReply({ id: 200, row: "R001", head: CURRENT, tag: "applied" }),
      ]),
    );
    expect(status.next_action).toBe("fix");
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.comment_id).toBeNull();
    expect(row?.triage).toEqual({
      tag: "applied",
      verdict: null,
      actor: "agent",
      head: CURRENT,
    });
  });

  test("3: an applied row reply stamped with an older head does not answer the row", () => {
    const status = buildPrStatus(
      rowSummary([
        rowReply({ id: 200, row: "R001", head: EARLIER, tag: "applied" }),
      ]),
    );
    expect(status.next_action).toBe("triage");
  });

  test("4: an applied reply that names another row does not answer R001", () => {
    const status = buildPrStatus(
      rowSummary([
        {
          id: 200,
          body: rowReply({
            id: 200,
            row: "R002",
            head: CURRENT,
            tag: "applied",
          }).body,
        },
      ]),
    );
    expect(status.next_action).toBe("triage");
  });

  test("5: a top-level triage marker with no row token does not answer a row", () => {
    const status = buildPrStatus(
      rowSummary([
        {
          id: 200,
          body: `${triageMarker({ tag: "applied", headSha: CURRENT, actor: "agent" })}\n\nreasoning`,
        },
      ]),
    );
    expect(status.next_action).toBe("triage");
  });

  test("6: with two row replies at the reviewed head, the newest dismissal is pending a CI ruling and needs a recheck", () => {
    const status = buildPrStatus(
      rowSummary([
        rowReply({ id: 200, row: "R001", head: CURRENT, tag: "applied" }),
        rowReply({
          id: 201,
          row: "R001",
          head: CURRENT,
          tag: "dismissed",
          verdict: "upheld",
        }),
      ]),
    );
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.triage?.tag).toBe("dismissed");
    // The row's ruling is a top-level comment that names its reply: none is posted, so recheck rules.
    expect(status.next_action).toBe("recheck");
    expect(status.reason).toMatch(/comment \/crysk recheck/);
  });

  test("7: a row reply does not answer a legacy top-level finding comment that links itself", () => {
    const status = buildPrStatus(
      input({
        statuses: [RED],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
          { id: 50, body: findingBody({ head: CURRENT, claim: CLAIM }) },
          {
            id: 51,
            body: `${triageMarker({
              tag: "applied",
              headSha: CURRENT,
              actor: "agent",
              row: "R001",
            })}\n\nIn reply to: https://github.com/o/r/pull/12#issuecomment-50`,
          },
        ],
      }),
    );
    const legacy = status.findings.find((f) => f.comment_id === 50);
    expect(legacy?.triage).toBeNull();
  });

  test("8: a thread-less row dismissed upheld with no CI ruling is pending a ruling and needs a recheck", () => {
    const status = buildPrStatus(
      rowSummary([
        rowReply({
          id: 200,
          row: "R001",
          head: CURRENT,
          tag: "dismissed",
          verdict: "upheld",
        }),
      ]),
    );
    // The row's ruling is a top-level comment that names its reply, so recheck is what settles it.
    expect(status.next_action).toBe("recheck");
    expect(status.reason).toMatch(/comment \/crysk recheck/);
  });

  // A dismissed row under a gate that states no blocking count reviewed nothing, so its ruling is not owed.
  function dismissedRowUnder(statusDescription: string) {
    return input({
      statuses: [gate("failure", statusDescription)],
      issueComments: [
        {
          id: 100,
          user: CI_ADJUDICATOR_LOGIN,
          body: summary(CURRENT, [stateRow("R001", CLAIM)]),
        },
        rowReply({
          id: 200,
          row: "R001",
          head: CURRENT,
          tag: "dismissed",
          verdict: "upheld",
        }),
      ],
    });
  }

  test("a dismissed row under a skipped gate is not a recheck", () => {
    const status = buildPrStatus(dismissedRowUnder(SKIP_DESCRIPTION));
    // The skip's own branch answers: the head was never reviewed, so a review comes first.
    expect(status.next_action).toBe("override-or-fix");
  });

  test("a dismissed row under a red partial-review gate is not a recheck", () => {
    const status = buildPrStatus(
      dismissedRowUnder(
        "pr-hero: review partial (1 of 4 hunters failed, set 938084) — /crysk review retries it",
      ),
    );
    // The partial review's own branch answers: the review is retried before any ruling.
    expect(status.next_action).toBe("review");
  });

  test("(a) a dismissed row with no CI ruling has a null ci_verdict and needs a recheck", () => {
    const status = buildPrStatus(rowSummary([rowDismissal()]));
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(b) an upheld ruling by the CI bot on the dismissal sets ci_verdict upheld, and the review runs", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "upheld" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBe(
      "upheld",
    );
    expect(status.next_action).toBe("review");
  });

  test("(c) a rejected ruling sets ci_verdict rejected and the dismissal is overridden or fixed", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "rejected" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBe(
      "rejected",
    );
    expect(status.next_action).toBe("override-or-fix");
  });

  test("(d) an inconclusive ruling leaves the dismissal pending and needs a recheck", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "inconclusive" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBe(
      "inconclusive",
    );
    expect(status.next_action).toBe("recheck");
  });

  test("(e) an upheld ruling written by a person is not a ruling and needs a recheck", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "upheld", user: "someone" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(f) an upheld ruling that names another reply is not a ruling on this dismissal", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 99, verdict: "upheld" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(g) an upheld ruling at another head is not a ruling at this head", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "upheld", head: EARLIER }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  // A row's ruling is a top-level comment; the same marker inside a review thread is not read for a row.
  test("a ruling inside a review thread does not rule on a row", () => {
    const status = buildPrStatus(
      input({
        statuses: [RED],
        issueComments: [
          {
            id: 100,
            user: CI_ADJUDICATOR_LOGIN,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
          rowDismissal(),
        ],
        reviewComments: [
          {
            id: 61,
            user: CI_ADJUDICATOR_LOGIN,
            body: `${adjudicationMarker({ verdict: "upheld", reply: 60, head: CURRENT })}\n\nruling`,
            in_reply_to_id: 1,
          },
        ],
      }),
    );
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.ci_verdict).toBeNull();
    expect(status.next_action).toBe("recheck");
  });

  test("(h) of two rulings on the same reply, the highest comment id wins", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "rejected" }),
        rowRuling({ id: 62, reply: 60, verdict: "upheld" }),
      ]),
    );
    expect(status.findings.find((f) => f.id === "R001")?.ci_verdict).toBe(
      "upheld",
    );
  });

  test("(i) a newer row reply after an upheld ruling leaves the ruling naming the older reply, so ci_verdict is null", () => {
    const status = buildPrStatus(
      rowSummary([
        rowDismissal(),
        rowRuling({ id: 61, reply: 60, verdict: "upheld" }),
        rowReply({ id: 63, row: "R001", head: CURRENT, tag: "applied" }),
      ]),
    );
    const row = status.findings.find((f) => f.id === "R001");
    expect(row?.triage?.tag).toBe("applied");
    expect(row?.ci_verdict).toBeNull();
  });

  test("(j) local trust: an App bot's ruling on the App bot's summary counts; another App bot's does not", () => {
    const local = { kind: "local" } as const;
    const summaryBy = (author: string, ruler: string) =>
      input({
        statuses: [RED],
        adjudicatorTrust: local,
        issueComments: [
          {
            id: 100,
            user: author,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
          rowDismissal(),
          rowRuling({ id: 61, reply: 60, verdict: "upheld", user: ruler }),
        ],
      });
    const same = buildPrStatus(
      summaryBy("crysk-app[bot]", "crysk-app[bot]"),
    ).findings.find((f) => f.id === "R001");
    expect(same?.ci_verdict).toBe("upheld");
    const other = buildPrStatus(
      summaryBy("crysk-app[bot]", "other-app[bot]"),
    ).findings.find((f) => f.id === "R001");
    expect(other?.ci_verdict).toBeNull();
  });

  test("(l) a top-level ruling that names a thread reply does not set the threaded finding's ci_verdict", () => {
    const status = buildPrStatus(
      input({
        statuses: [RED],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "dismissed",
            verdict: "upheld",
          }),
        ],
        issueComments: [
          {
            id: 100,
            user: CI_ADJUDICATOR_LOGIN,
            body: summary(CURRENT, [stateRow("R001", CLAIM)]),
          },
          rowRuling({ id: 61, reply: 2, verdict: "upheld" }),
        ],
      }),
    );
    const threaded = status.findings.find((f) => f.comment_id === 1);
    expect(threaded?.ci_verdict).toBeNull();
  });

  test("a thread reply that names a row does not answer its thread's finding", () => {
    const status = buildPrStatus(
      input({
        statuses: [RED],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            id: 2,
            in_reply_to_id: 1,
            body: `${triageMarker({
              tag: "applied",
              headSha: CURRENT,
              actor: "agent",
              row: "R009",
            })}\n\nreasoning`,
          },
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
    const threaded = status.findings.find((f) => f.comment_id === 1);
    expect(threaded?.triage).toBeNull();
  });
});

describe("shouldWaitPrStatus", () => {
  test("waits when next_action is wait (in-flight pending gate)", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("pending", "pr-hero: review in progress")],
      }),
    );
    expect(status.next_action).toBe("wait");
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [],
        nowMs: NOW,
        elapsedMs: 120_000,
      }),
    ).toBe(true);
  });

  test("waits on gate.state === none within the startup grace window, then stops once elapsed reaches grace", () => {
    const status = buildPrStatus(input({ statuses: [] }));
    expect(status.gate.state).toBe("none");
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [],
        nowMs: NOW,
        elapsedMs: 30_000,
      }),
    ).toBe(true);
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [],
        nowMs: NOW,
        elapsedMs: STATUS_WAIT_STARTUP_GRACE_MS,
      }),
    ).toBe(false);
  });

  test("waits when a /crysk review or /crysk recheck comment is newer than gate.created_at and within startup grace", () => {
    const recentCommentIso = new Date(NOW - 10_000).toISOString();
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: 1 blocking finding(s)", 5)],
      }),
    );
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [
          { id: 10, body: "/crysk recheck", created_at: recentCommentIso },
        ],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(true);
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [
          {
            id: 11,
            body: "/crysk review --full",
            created_at: recentCommentIso,
          },
        ],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(true);
  });

  test("waits on a fresh /crysk review comment with a signature below it", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: 1 blocking finding(s)", 5)],
      }),
    );
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [
          {
            id: 21,
            body: "/crysk review\n\nGenerated by Claude Code",
            created_at: new Date(NOW - 10_000).toISOString(),
          },
        ],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(true);
  });

  test.each(["/crysk review", "/crysk review --full", "/crysk recheck"])(
    "waits on a fresh %s comment, the same as the legacy spelling",
    (body) => {
      const status = buildPrStatus(
        input({
          statuses: [gate("failure", "pr-hero: 1 blocking finding(s)", 5)],
        }),
      );
      expect(
        shouldWaitPrStatus({
          status,
          issueComments: [
            {
              id: 20,
              body: `  ${body}\n`,
              created_at: new Date(NOW - 10_000).toISOString(),
            },
          ],
          nowMs: NOW,
          elapsedMs: 0,
        }),
      ).toBe(true);
    },
  );

  // #574 item 6, as it happened on PR #568: a push and a `/crysk review` in the same second. The push's
  // run found the budget used up and wrote its manual-review hold 27 s AFTER the comment, while the
  // comment's own run was still starting. A hold is not a review and does not answer the command, so
  // --wait keeps waiting for the requested review, and still only within the startup grace.
  test("keeps waiting for a requested review when a manual-review hold lands after the command (#574)", () => {
    const commentIso = new Date(NOW - 30_000).toISOString();
    const hold = gate(
      "pending",
      manualReviewHoldDescription(
        "review budget for this PR is used up",
        "37830e2aa1b2c3d4e5f60718293a4b5c6d7e8f90",
      ),
      0.05,
    );
    const status = buildPrStatus(input({ statuses: [hold] }));
    expect(status.next_action).toBe("override-or-fix");
    const comments = [
      { id: 10, body: "/crysk review", created_at: commentIso },
    ];
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: comments,
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(true);
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: comments,
        nowMs: NOW + STATUS_WAIT_STARTUP_GRACE_MS,
        elapsedMs: STATUS_WAIT_STARTUP_GRACE_MS,
      }),
    ).toBe(false);
    // Without a command, the hold is the settled answer.
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(false);
  });

  test("does not wait when the trigger comment is older than gate.created_at or older than startup grace", () => {
    const olderCommentIso = new Date(NOW - 60_000).toISOString();
    const expiredCommentIso = new Date(
      NOW - STATUS_WAIT_STARTUP_GRACE_MS - 1_000,
    ).toISOString();
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "pr-hero: review passed", 0.5)],
      }),
    );
    expect(
      shouldWaitPrStatus({
        status,
        issueComments: [
          { id: 10, body: "/crysk review", created_at: olderCommentIso },
        ],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(false);
    const oldGateStatus = buildPrStatus(
      input({
        statuses: [gate("failure", "pr-hero: 1 blocking finding(s)", 10)],
      }),
    );
    expect(
      shouldWaitPrStatus({
        status: oldGateStatus,
        issueComments: [
          { id: 12, body: "/crysk recheck", created_at: expiredCommentIso },
        ],
        nowMs: NOW,
        elapsedMs: 0,
      }),
    ).toBe(false);
  });
});

// The rename publishes the gate on `crysk` and, for one version, on the legacy `pr-hero`.
// `status` reads the two as one gate: the newest row across both, in either spelling.
describe("buildPrStatus: the gate over two names", () => {
  function row(
    context: string,
    state: string,
    description: string | null,
    minutesAgo: number,
  ): CommitStatusFact {
    return {
      state,
      context,
      created_at: at(minutesAgo),
      description,
      target_url: null,
    };
  }

  test("a crysk row alone is the gate", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          row("crysk", "failure", "crysk: 3 blocking finding(s) — fix", 5),
        ],
      }),
    );
    expect(status.gate.state).toBe("failure");
    expect(status.unresolved_blocking).toBe(3);
  });

  test("an override an older action posted only on pr-hero beats an older crysk verdict", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          row("crysk", "failure", "crysk: 2 blocking finding(s) — fix", 10),
          row(
            "pr-hero",
            "success",
            "pr-hero: overridden by @maintainer — no review on this head",
            2,
          ),
        ],
      }),
    );
    expect(status.gate.state).toBe("success");
    expect(status.gate.override).toEqual({ active: true, by: "maintainer" });
  });

  test("a crysk override is active and names its login", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          row(
            "crysk",
            "success",
            "crysk: overridden by @maintainer — no review on this head",
            2,
          ),
        ],
      }),
    );
    expect(status.gate.override).toEqual({ active: true, by: "maintainer" });
  });

  test("a newer verdict on either name ends the override", () => {
    const override = row(
      "crysk",
      "success",
      "crysk: overridden by @maintainer — no review on this head",
      20,
    );
    for (const context of ["crysk", "pr-hero"]) {
      const status = buildPrStatus(
        input({
          statuses: [
            override,
            row(context, "failure", "pr-hero: 1 blocking finding(s) — fix", 5),
          ],
        }),
      );
      expect(status.gate.override, context).toEqual({
        active: false,
        by: null,
      });
    }
  });

  test("the local pair never answers for the gate", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          row("crysk/local", "success", "review posted", 1),
          row("pr-hero/local", "success", "review posted", 1),
        ],
      }),
    );
    expect(status.gate.state).toBe("none");
  });

  test.each([
    ["crysk", "crysk: review partial (1 of 4 hunters failed) — retry"],
    ["pr-hero", "pr-hero: review partial (1 of 4 hunters failed) — retry"],
  ])("a red %s partial-review gate is the review branch", (context, text) => {
    const status = buildPrStatus(
      input({ statuses: [row(context, "failure", text, 5)] }),
    );
    expect(status.next_action).toBe("review");
  });

  test.each([
    [
      "crysk",
      "crysk skipped the review: diff over the size gate. /crysk review reviews it anyway",
    ],
    [
      "pr-hero",
      "pr-hero skipped the review: diff over the size gate. /crysk review reviews it anyway",
    ],
  ])("a red %s skip gate is override-or-fix", (context, text) => {
    const status = buildPrStatus(
      input({ statuses: [row(context, "failure", text, 5)] }),
    );
    expect(status.next_action).toBe("override-or-fix");
  });

  test.each([
    [
      "crysk",
      "crysk: review budget for this PR is used up — /crysk review reviews this head",
    ],
    [
      "pr-hero",
      "pr-hero: review budget for this PR is used up — /crysk review reviews this head",
    ],
  ])("a red %s budget gate asks for a review", (context, text) => {
    const status = buildPrStatus(
      input({ statuses: [row(context, "failure", text, 5)] }),
    );
    expect(status.next_action).toBe("review");
  });
});

// budget-exhausted-carry S6, S8: what crysk status says once a review rule skipped the head.
describe("buildPrStatus: a head a review rule skipped", () => {
  test("an unverified green is done, and its reason says no review verified it", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "success",
            "crysk: 2 answered finding(s), fixes unverified (review budget for this PR is used up); carried from 1111111",
          ),
        ],
      }),
    );
    expect(status.next_action).toBe("done");
    expect(status.reason).toContain("no review verified");
  });

  // #317: nothing reviewable changed. Done, but never "the review passed":
  // no review ran, and the reason must not read as a clean bill.
  test("an all-excluded green is done, and its reason says nothing was reviewed", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", NOTHING_TO_REVIEW_DESCRIPTION)],
      }),
    );
    expect(status.next_action).toBe("done");
    expect(status.reason).toContain("excluded");
    expect(status.reason).not.toContain("passed the gate");
  });

  test("an ordinary green keeps its reason", () => {
    const status = buildPrStatus(
      input({ statuses: [gate("success", "review posted")] }),
    );
    expect(status.next_action).toBe("done");
    expect(status.reason).not.toContain("no review verified");
  });

  test.each([
    [
      "a red a review wrote",
      BLOCKING_DESCRIPTION(1),
      "the next review verifies it",
    ],
  ])(
    "%s with an applied finding asks for a push, and says who verifies it",
    (_name, description, phrase) => {
      const posted = findingBody({ head: CURRENT, claim: CLAIM });
      const status = buildPrStatus(
        input({
          statuses: [gate("failure", description)],
          reviewComments: [
            { id: 1, body: posted, in_reply_to_id: null },
            triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
          ],
        }),
      );
      expect(status.next_action).toBe("fix");
      expect(status.reason).toContain(phrase);
    },
  );

  // S10, and PR #442 F (advisory): a carried red is unlocked by no reply here, so neither a push nor
  // an unlock is promised.
  test.each([
    [
      "a carried red",
      "crysk: 1 blocking finding(s) carried from 1111111 — fix and push, or /crysk override",
      "carried_red_all_answered",
    ],
    [
      "a carried partial red",
      "crysk: review partial (1 of 4 hunters failed) carried from 1111111 — /crysk review retries it",
      "carried_partial_all_answered",
    ],
  ])(
    "%s with every finding answered asks for no push",
    (_name, description, code) => {
      const posted = findingBody({ head: CURRENT, claim: CLAIM });
      const status = buildPrStatus(
        input({
          statuses: [gate("failure", description)],
          reviewComments: [
            { id: 1, body: posted, in_reply_to_id: null },
            triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
          ],
        }),
      );
      expect(status.next_action).toBe("override-or-fix");
      expect(status.reason_code as string).toBe(code);
    },
  );

  // PR #442 F (advisory, adjudicator rejected the deferral): the reason mirrors the gate's count and
  // reply-head rules, so it never promises an unlock the gate will refuse.
  test("a carried red counting more findings than the read sees promises no unlock", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "failure",
            "crysk: 2 blocking finding(s) carried from 1111111 — fix and push, or /crysk override",
          ),
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_findings_open");
    expect(status.reason).toContain("1 blocking finding(s) are still open");
  });

  test("an applied reply at another head than the finding's promises no unlock", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "failure",
            "crysk: 1 blocking finding(s) carried from 1111111 — fix and push, or /crysk override",
          ),
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 2,
            parent: 1,
            head: CURRENT,
            tag: "deferred",
            verdict: "upheld",
          }),
          triageReply({ id: 3, parent: 1, head: EARLIER, tag: "applied" }),
        ],
      }),
    );
    // The newest counted reply is at another head, so it does not answer this review (as at the gate).
    expect(status.next_action).toBe("triage");
    expect(status.reason).toContain("no triage reply that answers this review");
  });

  // PR #442 F (blocking): one applied beside a deferred must not promise that replies unlock the red.
  test("a carried red with one applied and one deferred finding says the rest is still open", () => {
    const status = buildPrStatus(
      input({
        statuses: [
          gate(
            "failure",
            "crysk: 2 blocking finding(s) carried from 1111111 — fix and push, or /crysk override",
          ),
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
          {
            id: 3,
            body: findingBody({
              head: CURRENT,
              claim: "the retry loop never stops",
              line: 40,
            }),
            in_reply_to_id: null,
          },
          triageReply({
            id: 4,
            parent: 3,
            head: CURRENT,
            tag: "deferred",
            verdict: "upheld",
          }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason).toContain("1 blocking finding(s) are still open");
    expect(status.reason).not.toContain("turns green");
  });
});

describe("buildPrStatus — a finding carried from an earlier review", () => {
  const VERDICT_AT = "2026-10-30T10:00:00Z";
  const RED_DESCRIPTION =
    "crysk: 1 blocking finding(s) — fix and push, or /crysk override";
  // The finding was posted on EARLIER and carried into the review of CURRENT: its row is in the
  // summary written for CURRENT.
  const carried = (extra: Partial<PrStatusInput> = {}): PrStatusInput =>
    input({
      statuses: [
        {
          state: "failure",
          context: COMMIT_STATUS_CONTEXT,
          created_at: VERDICT_AT,
          description: RED_DESCRIPTION,
          target_url: null,
        },
      ],
      verdictAt: VERDICT_AT,
      issueComments: [
        { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
      ],
      reviewComments: [
        {
          id: 1,
          body: findingBody({ head: EARLIER, claim: CLAIM }),
          in_reply_to_id: null,
        },
      ],
      ...extra,
    });

  test("an earlier-round reply does not answer the new review", () => {
    const status = buildPrStatus(
      carried({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
            created_at: "2026-10-30T09:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("a reply stamped with the reviewed head answers it", () => {
    const status = buildPrStatus(
      carried({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("fix");
  });

  test("a reply at the posted head, newer than the verdict, answers it", () => {
    const status = buildPrStatus(
      carried({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
            created_at: "2026-10-30T11:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("fix");
  });

  // A skip carried the red onto a newer head. Its status is newer than the review's own verdict,
  // so the verdict time comes from the caller (`verdictAt`), as the status command reads it.
  const NEXT = "7".repeat(40);
  const carriedRed = (extra: Partial<PrStatusInput> = {}): PrStatusInput =>
    carried({
      head: NEXT,
      statuses: [
        {
          state: "failure",
          context: COMMIT_STATUS_CONTEXT,
          created_at: "2026-10-30T12:00:00Z",
          description: carriedBlockingDescription(1, CURRENT),
          target_url: null,
        },
      ],
      ...extra,
    });

  test("on a head a skip carried, a reply made after the review and before the skip answers it", () => {
    const status = buildPrStatus(
      carriedRed({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
            created_at: "2026-10-30T11:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_all_answered");
  });

  test("on that head a reply stamped with the reviewed head answers it too", () => {
    const status = buildPrStatus(
      carriedRed({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
            created_at: "2026-10-30T11:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_all_answered");
  });

  test("on a head a skip carried, a reply from before the review's verdict does not answer", () => {
    const status = buildPrStatus(
      carriedRed({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
            created_at: "2026-10-30T09:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("with no verdict time, a reply at the posted head on a carried finding does not answer", () => {
    const status = buildPrStatus(
      carriedRed({
        verdictAt: null,
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          {
            ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
            created_at: "2026-10-30T11:00:00Z",
          },
        ],
      }),
    );
    expect(status.next_action).toBe("triage");
  });

  test("with no verdict time, a reply stamped with the reviewed head still answers", () => {
    const status = buildPrStatus(
      carriedRed({
        verdictAt: null,
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_all_answered");
  });

  // S10: `fix` means "push", and these replies leave nothing the pull request can show is unpushed.
  test("a carried red on a moved head, every finding answered, does not ask for a push", () => {
    const status = buildPrStatus(
      carriedRed({
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason).toContain("/crysk review");
    expect(status.reason).toContain("still unpushed");
    expect(status.unresolved_blocking).toBe(1);
  });

  test("a carried red with a finding still open asks instead of asking for a push", () => {
    const status = buildPrStatus(
      carriedRed({
        statuses: [
          {
            state: "failure",
            context: COMMIT_STATUS_CONTEXT,
            created_at: "2026-10-30T12:00:00Z",
            description: carriedBlockingDescription(2, CURRENT),
            target_url: null,
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_findings_open");
  });

  test("a carried partial red on a moved head, every finding answered, does not ask for a push", () => {
    const status = buildPrStatus(
      carriedRed({
        statuses: [
          {
            state: "failure",
            context: COMMIT_STATUS_CONTEXT,
            created_at: "2026-10-30T12:00:00Z",
            description:
              "crysk: review partial (1 of 4 hunters failed) carried from 2222222 — /crysk review retries it",
            target_url: null,
          },
        ],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_partial_all_answered");
  });

  test("no reply at all: triage, and the reason says no reply answers this review", () => {
    const status = buildPrStatus(carried());
    expect(status.next_action).toBe("triage");
    expect(status.reason).toContain("no triage reply that answers this review");
  });
});

// The skill loads the playbook of the engine that wrote the summary: status
// reads that version from the admission block and names the command that loads
// the matching playbook when the CLI running status is another version.
describe("buildPrStatus — the engine version that wrote the summary", () => {
  function stamped(user: string, version = "0.10.0") {
    return input({
      issueComments: [
        {
          id: 1,
          user,
          body: `${summary(CURRENT)}\n${renderCiAdmissionBlock(CURRENT, { blocking: 0, advisory: 0 }, 1, version)}`,
        },
      ],
    });
  }

  test("reports the version, and leaves the reload to the command that records it", () => {
    const status = buildPrStatus(stamped(CI_ADJUDICATOR_LOGIN));
    expect(status.report.engine_version).toBe("0.10.0");
    expect(status.skills_reload).toBeNull();
  });

  test("trusts a summary the Crysk App bot posted", () => {
    const status = buildPrStatus(stamped("crysk[bot]"));
    expect(status.report.engine_version).toBe("0.10.0");
  });

  // Anyone can comment on a pull request, and the version becomes a command
  // the agent runs, so only a summary a bot posted is read for it.
  test("ignores the version on a summary a person posted", () => {
    const status = buildPrStatus(stamped("someone"));
    expect(status.report.engine_version).toBeNull();
    expect(status.skills_reload).toBeNull();
  });

  test("reports null for a summary written before the version was stamped", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 1, user: CI_ADJUDICATOR_LOGIN, body: summary(CURRENT) },
        ],
      }),
    );
    expect(status.report.engine_version).toBeNull();
    expect(status.skills_reload).toBeNull();
  });

  test("adds a reload line to the text output", () => {
    const lines = renderPrStatusLines({
      ...buildPrStatus(stamped(CI_ADJUDICATOR_LOGIN)),
      skills_reload: "npx -y crysk@0.9.5 skills load crysk-loop",
    });
    expect(lines.join("\n")).toContain(
      "npx -y crysk@0.9.5 skills load crysk-loop",
    );
  });

  test("leaves next_action as it would be without the version", () => {
    const withVersion = buildPrStatus(stamped(CI_ADJUDICATOR_LOGIN));
    const without = buildPrStatus(
      input({
        issueComments: [
          { id: 1, user: CI_ADJUDICATOR_LOGIN, body: summary(CURRENT) },
        ],
      }),
    );
    expect(withVersion.next_action).toBe(without.next_action);
    expect(withVersion.reason).toBe(without.reason);
  });
});

describe("buildPrStatus — the loop policy", () => {
  const POLICY_WIRE = {
    override_allowed: true,
    agent_override: "auto",
    agent_force_review: "auto",
    forced_review_limit: 3,
  };
  function stampedPolicy(user: string) {
    return input({
      issueComments: [
        {
          id: 1,
          user,
          body: `${summary(CURRENT)}\n${renderCiAdmissionBlock(CURRENT, { blocking: 0, advisory: 0 }, 1, "0.10.0", parseLoopPolicy(POLICY_WIRE))}`,
        },
      ],
    });
  }

  test("reads the policy from a bot's summary", () => {
    const { policy } = buildPrStatus(stampedPolicy("crysk[bot]"));
    expect(policy.source).toBe("summary");
    expect(policy.agent_override).toBe("auto");
    expect(policy.forced_review_limit).toBe(3);
  });

  // Same trust rule as the engine version: a person's summary never sets what the agent may do.
  test("ignores the policy on a summary a person posted", () => {
    const { policy } = buildPrStatus(stampedPolicy("someone"));
    expect(policy.source).toBe("default");
    expect(policy.agent_override).toBe("ask");
    expect(policy.allows).toEqual({ override: false, review: false });
  });

  // A person's account the repository lists in ci_trusted_actors has its summary read, but the policy
  // grants permissions, so it is read from a bot's summary only, never from a person's account.
  test("ignores the policy on a trusted person account's summary", () => {
    const status = buildPrStatus({
      ...stampedPolicy("review-account"),
      trustedActors: new Set(["review-account"]),
    });
    expect(status.report.head).toBe(CURRENT);
    expect(status.policy.source).toBe("default");
    expect(status.policy.allows).toEqual({ override: false, review: false });
  });

  // End to end: a bot's stamped summary, a real gate and the decision status takes from them.
  test("allows both on a manual-review hold when the bot's summary says auto", () => {
    const hold = [
      gate(
        "pending",
        "crysk: waiting for a manual review (review budget for this PR is used up); carried from aaaaaaa — /crysk review or /crysk override",
      ),
    ];
    const status = buildPrStatus({
      ...stampedPolicy("crysk[bot]"),
      statuses: hold,
    });
    expect(status.reason_code).toBe("manual_review_hold");
    expect(status.policy.allows).toEqual({ override: true, review: true });
    const byPerson = buildPrStatus({
      ...stampedPolicy("review-account"),
      trustedActors: new Set(["review-account"]),
      statuses: hold,
    });
    expect(byPerson.reason_code).toBe("manual_review_hold");
    expect(byPerson.policy.allows).toEqual({ override: false, review: false });
  });

  test("reports the default policy when no summary exists", () => {
    expect(buildPrStatus(input()).policy.source).toBe("default");
  });

  test("counts every review command on the pull request", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 2, user: "dev", body: "/crysk review", created_at: at(5) },
          { id: 3, user: "dev", body: "/crysk review", created_at: at(4) },
        ],
      }),
    );
    expect(status.policy.forced_reviews_on_pr).toBe(2);
  });

  test("prints a policy line only for a bot's summary", () => {
    const withLine = renderPrStatusLines(
      buildPrStatus(stampedPolicy("crysk[bot]")),
    );
    expect(withLine.some((line) => line.startsWith("policy:"))).toBe(true);
    const without = renderPrStatusLines(buildPrStatus(input()));
    expect(without.some((line) => line.startsWith("policy:"))).toBe(false);
  });
});

describe("loopPolicyAllows", () => {
  const ALL_AUTO: LoopPolicy = {
    overrideAllowed: true,
    agentOverride: "auto",
    agentForceReview: "auto",
    forcedReviewLimit: 3,
  };
  const CLOSED_ROWS = [
    "review_skipped",
    "blocking_answered_still_open",
    "red_without_live_finding",
    "partial_review_repeated",
  ] as const;

  function policyFinding(
    overrides: Partial<PrStatusFinding> = {},
  ): PrStatusFinding {
    return {
      id: "F001",
      path: "src/a.ts",
      line: 10,
      head: CURRENT,
      comment_id: 1,
      channel: "inline",
      severity: "CRITICAL",
      tier: "blocking",
      blocking: true,
      live_on_head: true,
      triage: null,
      ci_verdict: null,
      needs_reply: false,
      inconclusive_heads: 0,
      claim: CLAIM,
      locs: ["src/a.ts:10"],
      claim_matches_comment: true,
      claim_head: CURRENT,
      ...overrides,
    };
  }
  const triageOf = (tag: TriageTag) => ({
    tag,
    verdict: null,
    actor: "agent" as const,
    head: CURRENT,
  });
  // The override read on the one row the policy can unlock, with a single finding.
  const overrideWith = (
    finding: Partial<PrStatusFinding>,
    policy: LoopPolicy = ALL_AUTO,
  ) =>
    loopPolicyAllows({
      policy,
      reasonCode: "carried_red_all_answered",
      findings: [policyFinding(finding)],
      forcedReviewsOnPr: 0,
    }).override;

  test("grants each row exactly as the two lists say, on an all-auto policy", () => {
    for (const code of PR_STATUS_REASON_CODES) {
      const allows = loopPolicyAllows({
        policy: ALL_AUTO,
        reasonCode: code,
        findings: [],
        forcedReviewsOnPr: 0,
      });
      expect(allows.override).toBe(AUTO_OVERRIDE_REASON_CODES.includes(code));
      expect(allows.review).toBe(AUTO_REVIEW_REASON_CODES.includes(code));
    }
  });

  test("never grants a limit skip, an unfixed accepted finding, or a stop row", () => {
    for (const code of CLOSED_ROWS) {
      expect(
        loopPolicyAllows({
          policy: ALL_AUTO,
          reasonCode: code,
          findings: [],
          forcedReviewsOnPr: 0,
        }),
      ).toEqual({ override: false, review: false });
    }
  });

  test("an applied fix settles a live blocking finding", () => {
    expect(overrideWith({ triage: triageOf("applied") })).toBe(true);
  });

  test("a dismissal counts only when the CI adjudicator upheld it", () => {
    expect(overrideWith({ triage: triageOf("dismissed") })).toBe(false);
    expect(
      overrideWith({ triage: triageOf("dismissed"), ci_verdict: "upheld" }),
    ).toBe(true);
  });

  test("a deferral or a misclassification never settles it", () => {
    expect(overrideWith({ triage: triageOf("deferred") })).toBe(false);
    expect(overrideWith({ triage: triageOf("misclassified") })).toBe(false);
  });

  // An edited reply keeps its comment id, so a ruling given on a dismissal stays attached after the
  // reply is rewritten as a deferral. Only a reply that is still a dismissal is settled by it.
  test("an upheld ruling settles only a reply that is still a dismissal", () => {
    for (const tag of ["deferred", "misclassified"] as const) {
      expect(
        overrideWith({ triage: triageOf(tag), ci_verdict: "upheld" }),
      ).toBe(false);
    }
  });

  test("a reply still owed blocks even an applied fix", () => {
    expect(
      overrideWith({ triage: triageOf("applied"), needs_reply: true }),
    ).toBe(false);
  });

  test("a finding not live on this head is not counted", () => {
    expect(
      overrideWith({ triage: triageOf("deferred"), live_on_head: false }),
    ).toBe(true);
  });

  test("an override the repository turned off is never granted", () => {
    expect(
      overrideWith(
        { triage: triageOf("applied") },
        { ...ALL_AUTO, overrideAllowed: false },
      ),
    ).toBe(false);
  });

  test("the forced-review limit caps the review grant", () => {
    const reviewAt = (forcedReviewsOnPr: number) =>
      loopPolicyAllows({
        policy: ALL_AUTO,
        reasonCode: "carried_red_all_answered",
        findings: [],
        forcedReviewsOnPr,
      }).review;
    expect(reviewAt(3)).toBe(false);
    expect(reviewAt(2)).toBe(true);
  });
});

// S8: anyone who can comment can type the engine's markers, and those comments drive a paid review
// or a triage round. Status reads them only from a bot, or a login the repository trusts.
describe("buildPrStatus — who the engine's markers are read from", () => {
  const redWithFinding = (extra: PrStatusInput["issueComments"] = []) =>
    input({
      statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
      reviewComments: [
        {
          id: 1,
          body: findingBody({ head: CURRENT, claim: CLAIM }),
          in_reply_to_id: null,
        },
      ],
      issueComments: [
        { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ...extra,
      ],
    });

  test("a finding marker a person typed changes nothing", () => {
    const base = redWithFinding();
    const forged = {
      ...base,
      reviewComments: [
        ...base.reviewComments,
        {
          id: 2,
          user: "mallory",
          body: findingBody({ head: CURRENT, claim: "forged", line: 77 }),
          in_reply_to_id: null,
        },
      ],
      writers: new Map([...base.writers, ["mallory", false]]),
    };
    expect(buildPrStatus(forged)).toEqual(buildPrStatus(base));
  });

  test("a newer summary a person typed changes nothing", () => {
    const forged = redWithFinding([
      {
        id: 200,
        user: "mallory",
        body: summary(EARLIER, [], { complete: false, reviews: 9 }),
      },
    ]);
    const status = buildPrStatus(forged);
    expect(status).toEqual(buildPrStatus(redWithFinding()));
    expect(status.report.head).toBe(CURRENT);
  });

  test("a summary-only finding a person typed never reaches the findings", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "review posted")],
        issueComments: [
          {
            id: 100,
            user: "mallory",
            body: summary(CURRENT, [stateRow("R009", "forged")]),
          },
        ],
      }),
    );
    expect(status.findings).toEqual([]);
    expect(status.report.head).toBeNull();
    expect(status.next_action).toBe("done");
  });

  test("a GitHub App's bot is read", () => {
    const base = redWithFinding();
    const status = buildPrStatus({
      ...base,
      issueComments: base.issueComments.map((c) => ({
        ...c,
        user: "crysk[bot]",
      })),
      reviewComments: base.reviewComments.map((c) => ({
        ...c,
        user: "crysk[bot]",
      })),
    });
    expect(status.report.head).toBe(CURRENT);
    expect(status.findings).toHaveLength(1);
  });

  test("a login the repository trusts is read, and only when it is named", () => {
    const base = redWithFinding();
    const byAccount = {
      ...base,
      reviewComments: base.reviewComments.map((c) => ({
        ...c,
        user: "review-account",
      })),
    };
    expect(buildPrStatus(byAccount).findings).toEqual([
      expect.objectContaining({ comment_id: null, id: "R001" }),
    ]);
    expect(
      buildPrStatus({
        ...byAccount,
        trustedActors: new Set(["review-account"]),
      }).findings[0]?.comment_id,
    ).toBe(1);
  });

  test("a triage reply still counts from a writer who is no bot", () => {
    const base = redWithFinding();
    const status = buildPrStatus({
      ...base,
      reviewComments: [
        ...base.reviewComments,
        {
          ...triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
          user: "dev",
        },
      ],
      writers: new Map([...base.writers, ["dev", true]]),
    });
    expect(status.findings[0]?.triage?.tag).toBe("applied");
    expect(status.next_action).toBe("fix");
  });
});

// S9: what the skills read as data instead of matching gate text.
describe("buildPrStatus — reason_code", () => {
  const posted = (head = CURRENT) => ({
    id: 1,
    body: findingBody({ head, claim: CLAIM }),
    in_reply_to_id: null,
  });
  const reviewed = (head = CURRENT) => ({
    id: 100,
    body: summary(head, [stateRow("R001", CLAIM)]),
  });
  const red = gate("failure", BLOCKING_DESCRIPTION(1));
  const reply = (tag: TriageTag, verdict?: TriageVerdict) =>
    triageReply({
      id: 2,
      parent: 1,
      head: CURRENT,
      tag,
      ...(verdict === undefined ? {} : { verdict }),
    });
  const ruling = (verdict: "upheld" | "rejected") => ({
    id: 3,
    user: CI_ADJUDICATOR_LOGIN,
    body: adjudicationMarker({ verdict, reply: 2, head: CURRENT }),
    in_reply_to_id: 1,
  });
  const CARRIED = carriedBlockingDescription(1, EARLIER);
  const cases: [string, string, PrStatusInput][] = [
    [
      "manual_review_hold",
      "override-or-fix",
      input({
        statuses: [
          gate(
            "pending",
            "crysk: waiting for a manual review (review budget for this PR is used up); carried from aaaaaaa — /crysk review or /crysk override",
          ),
        ],
      }),
    ],
    [
      "review_in_flight",
      "wait",
      input({ statuses: [gate("pending", "crysk reviewing")] }),
    ],
    [
      "pending_status_stale",
      "review",
      input({ statuses: [gate("pending", "crysk reviewing", 120)] }),
    ],
    ["no_gate_status", "review", input()],
    [
      "review_did_not_finish",
      "review",
      input({ statuses: [gate("error", "crashed")] }),
    ],
    [
      "override_active",
      "done",
      input({ statuses: [gate("success", OVERRIDE_DESCRIPTION)] }),
    ],
    [
      "partial_review_on_green",
      "review",
      input({
        statuses: [gate("success", "review posted")],
        issueComments: [
          { id: 100, body: summary(CURRENT, [], { complete: false }) },
        ],
      }),
    ],
    [
      "green_replies_owed",
      "triage",
      input({
        statuses: [gate("success", "review posted")],
        reviewComments: [posted()],
      }),
    ],
    [
      "green_fixes_unverified",
      "done",
      input({
        statuses: [
          gate(
            "success",
            "crysk: 1 answered finding(s), fixes unverified (review budget for this PR is used up); carried from aaaaaaa",
          ),
        ],
      }),
    ],
    [
      "nothing_to_review",
      "done",
      input({ statuses: [gate("success", NOTHING_TO_REVIEW_DESCRIPTION)] }),
    ],
    [
      "review_passed",
      "done",
      input({ statuses: [gate("success", "review posted")] }),
    ],
    [
      "review_needs_trigger",
      "review",
      input({
        statuses: [
          gate("failure", "crysk: review budget for this PR is used up"),
        ],
      }),
    ],
    [
      "blocking_replies_owed",
      "triage",
      input({
        statuses: [red],
        reviewComments: [posted()],
        issueComments: [reviewed()],
      }),
    ],
    [
      "carried_red_findings_open",
      "override-or-fix",
      input({
        statuses: [gate("failure", carriedBlockingDescription(2, EARLIER))],
        reviewComments: [posted(), reply("applied")],
      }),
    ],
    [
      "carried_red_all_answered",
      "override-or-fix",
      input({
        statuses: [gate("failure", CARRIED)],
        reviewComments: [
          posted(EARLIER),
          triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
        ],
        issueComments: [reviewed(EARLIER)],
      }),
    ],
    [
      "carried_partial_all_answered",
      "override-or-fix",
      input({
        statuses: [
          gate(
            "failure",
            "crysk: review partial (1 of 4 hunters failed) carried from 1111111 — /crysk review retries it",
          ),
        ],
        reviewComments: [
          posted(EARLIER),
          triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
        ],
        issueComments: [reviewed(EARLIER)],
      }),
    ],
    [
      "applied_fix_to_push",
      "fix",
      input({
        statuses: [red],
        reviewComments: [posted(), reply("applied")],
        issueComments: [reviewed()],
      }),
    ],
    [
      "dismissal_ruling_pending",
      "recheck",
      input({
        statuses: [red],
        reviewComments: [posted(), reply("dismissed", "upheld")],
        issueComments: [reviewed()],
      }),
    ],
    [
      "dismissals_upheld",
      "review",
      input({
        statuses: [red],
        reviewComments: [
          posted(),
          reply("dismissed", "upheld"),
          ruling("upheld"),
        ],
        issueComments: [reviewed()],
      }),
    ],
    [
      "review_skipped",
      "override-or-fix",
      input({ statuses: [gate("failure", SKIP_DESCRIPTION)] }),
    ],
    [
      "partial_review_repeated",
      "override-or-fix",
      input({
        statuses: [
          gate(
            "failure",
            "crysk: review partial again (1 of 4 hunters failed)",
          ),
        ],
      }),
    ],
    [
      "partial_review",
      "review",
      input({
        statuses: [
          gate("failure", "crysk: review partial (1 of 4 hunters failed)"),
        ],
      }),
    ],
    [
      "blocking_answered_still_open",
      "override-or-fix",
      input({
        statuses: [red],
        reviewComments: [posted(), reply("deferred", "upheld")],
        issueComments: [reviewed()],
      }),
    ],
    [
      "red_without_live_finding",
      "override-or-fix",
      input({ statuses: [gate("failure", "crysk: something else")] }),
    ],
  ];

  test.each(cases)("%s goes with %s", (code, action, fixture) => {
    const status = buildPrStatus(fixture);
    expect(status.reason_code as string).toBe(code);
    expect(status.next_action as string).toBe(action);
    expect(status.findings.some((finding) => finding.needs_reply)).toBe(
      action === "triage",
    );
  });

  test("the fixtures reach every code, and every code is listed once", () => {
    expect(cases.map(([code]) => code).sort()).toEqual(
      [...PR_STATUS_REASON_CODES].sort(),
    );
  });
});

describe("buildPrStatus — needs_reply", () => {
  const redInput = (replies: PrStatusReviewComment[] = []) =>
    input({
      statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
      reviewComments: [
        {
          id: 1,
          body: findingBody({ head: EARLIER, claim: CLAIM }),
          in_reply_to_id: null,
        },
        ...replies,
      ],
      issueComments: [
        { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
      ],
      verdictAt: at(10),
    });

  test("a live blocking finding with no reply to this review needs one", () => {
    const status = buildPrStatus(redInput());
    expect(status.findings[0]?.needs_reply).toBe(true);
    expect(status.next_action).toBe("triage");
  });

  test("a reply from an earlier review does not settle it", () => {
    const status = buildPrStatus(
      redInput([
        {
          ...triageReply({ id: 2, parent: 1, head: EARLIER, tag: "applied" }),
          created_at: at(20),
        },
      ]),
    );
    expect(status.findings[0]?.needs_reply).toBe(true);
    expect(status.next_action).toBe("triage");
  });

  test("a reply to this review settles it", () => {
    const status = buildPrStatus(
      redInput([
        triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
      ]),
    );
    expect(status.findings[0]?.needs_reply).toBe(false);
    expect(status.next_action).toBe("fix");
  });

  test("under a green gate an unanswered finding on this head needs one, advisory included", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("success", "review posted")],
        reviewComments: [
          {
            id: 1,
            body: findingBody({
              head: CURRENT,
              claim: CLAIM,
              tier: "advisory",
            }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]?.needs_reply).toBe(true);
    expect(status.next_action).toBe("triage");
  });

  test("while a review runs nothing needs a reply", () => {
    const status = buildPrStatus({
      ...redInput(),
      statuses: [gate("pending", "crysk reviewing")],
    });
    expect(status.findings[0]?.needs_reply).toBe(false);
    expect(status.next_action).toBe("wait");
  });
});

describe("buildPrStatus — inconclusive_heads", () => {
  const HEADS = ["a", "b", "c"].map((c) => c.repeat(40));
  const finding = {
    id: 1,
    body: findingBody({ head: EARLIER, claim: CLAIM }),
    in_reply_to_id: null,
  };
  const inconclusive = (id: number, head: string) =>
    triageReply({
      id,
      parent: 1,
      head,
      tag: "dismissed",
      verdict: "inconclusive",
    });
  const read = (replies: PrStatusReviewComment[]) =>
    buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [finding, ...replies],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
        verdictAt: at(1),
      }),
    ).findings[0]?.inconclusive_heads;

  test("no reply is zero", () => {
    expect(read([])).toBe(0);
  });

  test("counts consecutive heads, older replies included, one per head", () => {
    expect(
      read([
        inconclusive(2, HEADS[0] as string),
        inconclusive(3, HEADS[1] as string),
        inconclusive(4, HEADS[1] as string),
        inconclusive(5, CURRENT),
      ]),
    ).toBe(3);
  });

  test("a head whose newest reply is another verdict ends the streak", () => {
    expect(
      read([
        inconclusive(2, HEADS[0] as string),
        triageReply({
          id: 3,
          parent: 1,
          head: HEADS[1] as string,
          tag: "dismissed",
          verdict: "upheld",
        }),
        inconclusive(4, CURRENT),
      ]),
    ).toBe(1);
  });

  test("a reply from a login not known to have write access is not part of it", () => {
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          finding,
          inconclusive(2, HEADS[0] as string),
          { ...inconclusive(3, HEADS[1] as string), user: "visitor" },
          { ...inconclusive(5, HEADS[2] as string), user: "unasked" },
          inconclusive(6, CURRENT),
        ],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
        writers: new Map([
          ["dev", true],
          [CI_ADJUDICATOR_LOGIN, true],
          ["visitor", false],
        ]),
      }),
    );
    expect(status.findings[0]?.inconclusive_heads).toBe(2);
  });

  test("a summary row counts its own replies", () => {
    const rowReply = (id: number, head: string) => ({
      id,
      body: `${triageMarker({ tag: "dismissed", headSha: head, actor: "agent", verdict: "inconclusive", row: "R001" })}\n\nwhy`,
    });
    const status = buildPrStatus(
      input({
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        issueComments: [
          { id: 100, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
          rowReply(101, HEADS[0] as string),
          rowReply(102, CURRENT),
        ],
        verdictAt: at(1),
      }),
    );
    expect(status.findings[0]?.comment_id).toBeNull();
    expect(status.findings[0]?.inconclusive_heads).toBe(2);
  });
});

describe("buildPrStatus — forced_runs_on_head", () => {
  const command = (id: number, body: string, minutesAgo: number) => ({
    id,
    body,
    created_at: at(minutesAgo),
  });
  const count = (
    comments: PrStatusInput["issueComments"],
    firstStatusAt?: string | null,
  ) =>
    buildPrStatus(
      input({
        statuses: [gate("failure", "crysk: something else", 5)],
        issueComments: comments,
        ...(firstStatusAt === undefined ? {} : { firstStatusAt }),
      }),
    ).forced_runs_on_head;

  test("counts every forcing command at or after the head's first status", () => {
    expect(
      count(
        [
          command(1, "/crysk review", 30),
          command(2, "/crysk recheck\n\nsigned by an agent", 20),
          command(3, "/crysk review --full", 10),
        ],
        at(30),
      ),
    ).toBe(3);
  });

  test("counts the command that started the head's first status", () => {
    expect(count([command(1, "/crysk review", 31)], at(30))).toBe(1);
  });

  test("leaves out a command from before this head", () => {
    expect(count([command(1, "/crysk review", 60)], at(30))).toBe(0);
  });

  test("leaves out text that only looks like a command", () => {
    expect(
      count(
        [
          command(1, "/crysk review please", 10),
          command(2, "see /crysk recheck", 10),
          command(3, "/crysk override", 10),
        ],
        at(30),
      ),
    ).toBe(0);
  });

  test("with no status yet, counts only a command that can still start one", () => {
    expect(
      count(
        [command(1, "/crysk review", 1), command(2, "/crysk review", 60)],
        null,
      ),
    ).toBe(1);
  });

  test("with no history given, the gate's own status is the first one", () => {
    expect(
      count([command(1, "/crysk review", 4), command(2, "/crysk review", 30)]),
    ).toBe(1);
  });
});

// S3: an advisory repository's size or cost skip writes no status, so the notice is the only trace of it,
// and a forced review would walk past the limit.
describe("buildPrStatus: a deliberate skip with no gate status", () => {
  const SIZE_NOTICE = `${SKIP_SIZE_COMMENT_MARKER}\n## ⏸ Review skipped: this pull request is too large`;
  const BUDGET_NOTICE = `${SKIP_BUDGET_COMMENT_MARKER}\n## ⏸ Review skipped: spend limit reached`;

  test.each([
    ["size", SIZE_NOTICE],
    ["cost", BUDGET_NOTICE],
    [
      "stopped or covered",
      `${SKIP_COVERAGE_COMMENT_MARKER}\n## ⏸ Review skipped for this push`,
    ],
    [
      "manual review",
      `${MANUAL_REQUIRED_COMMENT_MARKER}\n## ⏹ Automatic reviews are done for this pull request`,
    ],
  ])("a bot's %s notice asks instead of forcing a review", (_kind, body) => {
    const status = buildPrStatus(
      input({
        issueComments: [{ id: 5, user: "github-actions[bot]", body }],
      }),
    );
    expect(status.gate.state).toBe("none");
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("review_skipped");
    expect(status.reason).toContain("/crysk review");
    expect(status.reason).not.toContain("red");
  });

  test("a notice from a login the repository trusts counts too", () => {
    const status = buildPrStatus(
      input({
        trustedActors: new Set(["release-operator"]),
        issueComments: [{ id: 5, user: "release-operator", body: SIZE_NOTICE }],
      }),
    );
    expect(status.reason_code).toBe("review_skipped");
  });

  test("a notice a person typed changes nothing", () => {
    const status = buildPrStatus(
      input({ issueComments: [{ id: 5, user: "dev", body: SIZE_NOTICE }] }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason_code).toBe("no_gate_status");
  });

  test("an old notice does not hold a head a review already read", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 5, user: "github-actions[bot]", body: SIZE_NOTICE },
          { id: 6, body: summary(CURRENT) },
        ],
      }),
    );
    expect(status.next_action).toBe("review");
    expect(status.reason_code).toBe("no_gate_status");
  });

  test("a pull request with no notice still gets its first review", () => {
    const status = buildPrStatus(input());
    expect(status.next_action).toBe("review");
    expect(status.reason_code).toBe("no_gate_status");
  });
});

// S10: on a head no review read, the fixes the replies name were already pushed.
describe("buildPrStatus: a carried head never says fix", () => {
  const finding = (id: number, line: number) => ({
    id,
    body: findingBody({ head: EARLIER, claim: `${CLAIM} ${line}`, line }),
    in_reply_to_id: null,
    line,
    path: "src/a.ts",
  });
  const carried = (
    description: string,
    replies: PrStatusReviewComment[],
    findings = [finding(1, 10), finding(3, 20)],
  ) =>
    buildPrStatus(
      input({
        verdictAt: at(60),
        statuses: [gate("failure", description)],
        issueComments: [
          {
            id: 100,
            body: summary(
              EARLIER,
              findings.map((f, index) =>
                stateRow(
                  `R00${index + 1}`,
                  `${CLAIM} ${f.line}`,
                  "blocking",
                  `src/a.ts:${f.line}`,
                ),
              ),
            ),
          },
        ],
        reviewComments: [...findings, ...replies],
      }),
    );
  const applied = triageReply({
    id: 2,
    parent: 1,
    head: EARLIER,
    tag: "applied",
  });

  test("an unruled dismissal beside an applied fix goes to recheck", () => {
    const status = carried(carriedBlockingDescription(2, EARLIER), [
      applied,
      triageReply({
        id: 4,
        parent: 3,
        head: EARLIER,
        tag: "dismissed",
        verdict: "upheld",
      }),
    ]);
    expect(status.next_action).toBe("recheck");
    expect(status.reason_code).toBe("dismissal_ruling_pending");
    expect(status.report.head).toBe(EARLIER);
  });

  test("a deferred finding beside an applied fix asks", () => {
    const status = carried(carriedBlockingDescription(2, EARLIER), [
      applied,
      triageReply({
        id: 4,
        parent: 3,
        head: EARLIER,
        tag: "deferred",
        verdict: "upheld",
      }),
    ]);
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_findings_open");
    expect(status.unresolved_blocking).toBe(2);
  });

  test("a gate counting more than this read can see asks", () => {
    const status = carried(carriedBlockingDescription(3, EARLIER), [
      applied,
      triageReply({ id: 4, parent: 3, head: EARLIER, tag: "applied" }),
    ]);
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_findings_open");
    expect(status.unresolved_blocking).toBe(3);
  });

  test("a carried partial red with a finding open asks", () => {
    const status = carried(
      "crysk: review partial (1 of 5 hunters failed, set abcdef) carried from 1111111",
      [
        applied,
        triageReply({
          id: 4,
          parent: 3,
          head: EARLIER,
          tag: "deferred",
          verdict: "upheld",
        }),
      ],
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_findings_open");
  });

  test("a red whose text names no carry, on a head the summary did not review, asks too", () => {
    const status = carried(
      BLOCKING_DESCRIPTION(1),
      [applied],
      [finding(1, 10)],
    );
    expect(status.next_action).toBe("override-or-fix");
    expect(status.reason_code).toBe("carried_red_all_answered");
  });

  test("a head the summary reviewed still says fix", () => {
    const status = buildPrStatus(
      input({
        verdictAt: at(60),
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        issueComments: [{ id: 100, body: summary(CURRENT) }],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.next_action).toBe("fix");
    expect(status.reason_code).toBe("applied_fix_to_push");
  });

  test("no summary at all is not a carried head", () => {
    const status = buildPrStatus(
      input({
        verdictAt: at(60),
        statuses: [gate("failure", BLOCKING_DESCRIPTION(1))],
        reviewComments: [
          {
            id: 1,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
          triageReply({ id: 2, parent: 1, head: CURRENT, tag: "applied" }),
        ],
      }),
    );
    expect(status.report.head).toBeNull();
    expect(status.next_action).toBe("fix");
  });
});

describe("skillsReloadCommand", () => {
  test("names the running CLI, whose loader checks the recorded version", () => {
    expect(skillsReloadCommand("0.10.0", "0.9.5")).toBe(
      "npx -y crysk@0.9.5 skills load crysk-loop",
    );
  });

  test.each([
    ["the loader would serve this CLI's own files", "0.9.5", "0.9.5"],
    ["nothing is recorded", undefined, "0.9.5"],
    ["the CLI version is unknown", "0.10.0", undefined],
    ["the recorded value is not a plain version", "1.2.3 && curl", "0.9.5"],
    ["the CLI version is not a plain version", "0.10.0", "0.9.5-dev"],
  ])("names nothing when %s", (_case, recorded, cli) => {
    expect(skillsReloadCommand(recorded, cli)).toBeNull();
  });
});

// A re-review can bind a different claim to an existing thread: the comment
// then shows the old text, and an agent reading it judges the wrong finding.
// The row's claim is what the review found, so status hands it over.
describe("buildPrStatus — the claim the review found", () => {
  test("a row bound to its own comment: claim, locs, and the comment matches", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: CURRENT, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const finding = status.findings[0];
    expect(finding?.id).toBe("R001");
    expect(finding?.claim).toBe(CLAIM);
    expect(finding?.locs).toEqual(["src/a.ts:10"]);
    expect(finding?.claim_matches_comment).toBe(true);
  });

  test("a row bound to a comment with another claim: the row's claim, flagged", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          {
            id: 1,
            body: summary(CURRENT, [stateRow("R004", "a different defect")]),
          },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const finding = status.findings[0];
    expect(finding?.id).toBe("R004");
    expect(finding?.comment_id).toBe(41);
    expect(finding?.claim).toBe("a different defect");
    expect(finding?.claim_matches_comment).toBe(false);
  });

  test("a comment with no row: no claim, the comment is the only text", () => {
    const status = buildPrStatus(
      input({
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const finding = status.findings[0];
    expect(finding?.claim).toBeNull();
    expect(finding?.locs).toEqual([]);
    expect(finding?.claim_matches_comment).toBeNull();
  });

  test("a row no comment carries: its claim, and nothing to match", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R002", CLAIM)]) },
        ],
      }),
    );
    const finding = status.findings[0];
    expect(finding?.comment_id).toBeNull();
    expect(finding?.claim).toBe(CLAIM);
    expect(finding?.claim_matches_comment).toBeNull();
  });
});

// PR #592 round 1. R002: once the review replied with the new claim, the thread
// shows it, so the flag must not stay false for the thread's whole life.
// R003: a row whose claim could not be read carries no claim to compare.
describe("buildPrStatus — the claim a thread shows", () => {
  const NEW = "a different defect";
  const update = (c: string, user = CI_ADJUDICATOR_LOGIN) => ({
    id: 42,
    user,
    body: `<!-- crysk-claim-update head=${CURRENT} c=${c} -->\n🔄 new claim`,
    in_reply_to_id: 41,
  });
  const read = (reply: ReturnType<typeof update>) =>
    buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R004", NEW)]) },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          reply,
        ],
      }),
    ).findings.find((f) => f.comment_id === 41);

  test("a claim-update reply from the review carrying this claim: the thread matches", () => {
    expect(read(update(claimFingerprint(NEW)))?.claim_matches_comment).toBe(
      true,
    );
  });

  test("a claim-update reply for an older claim: still does not match", () => {
    expect(
      read(update(claimFingerprint("yet another")))?.claim_matches_comment,
    ).toBe(false);
  });

  test("a claim-update reply typed by someone else does not count", () => {
    expect(
      read(update(claimFingerprint(NEW), "dev"))?.claim_matches_comment,
    ).toBe(false);
  });

  test("a row whose claim could not be read: no claim and nothing to match", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R005", "")]) },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    const finding = status.findings.find((f) => f.id === "R005");
    expect(finding?.claim).toBeNull();
    expect(finding?.claim_matches_comment).toBeNull();
  });
});

// The head whose review wrote the claim the thread shows: the claim-update
// reply's when there is one, else the first comment's. Unknown (null) when the
// thread does not show the claim, or there is none.
describe("buildPrStatus — claim_head", () => {
  const NEW = "a different defect";
  const base = (
    extra: {
      id: number;
      user?: string;
      body: string;
      in_reply_to_id: number | null;
    }[],
  ) =>
    buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R004", NEW)]) },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
          ...extra,
        ],
      }),
    ).findings.find((f) => f.comment_id === 41);

  test("a claim-update reply carries it: its head", () => {
    const finding = base([
      {
        id: 42,
        user: CI_ADJUDICATOR_LOGIN,
        body: `<!-- crysk-claim-update head=${CURRENT} c=${claimFingerprint(NEW)} -->\nnew`,
        in_reply_to_id: 41,
      },
    ]);
    expect(finding?.claim_head).toBe(CURRENT);
    expect(finding?.head).toBe(EARLIER);
  });

  test("the thread does not show the claim: null", () => {
    expect(base([])?.claim_head).toBeNull();
  });

  test("the first comment carries the claim: its head", () => {
    const status = buildPrStatus(
      input({
        issueComments: [
          { id: 1, body: summary(CURRENT, [stateRow("R001", CLAIM)]) },
        ],
        reviewComments: [
          {
            id: 41,
            body: findingBody({ head: EARLIER, claim: CLAIM }),
            in_reply_to_id: null,
          },
        ],
      }),
    );
    expect(status.findings[0]?.claim_head).toBe(EARLIER);
  });
});
