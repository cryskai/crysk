// Offline tests for pr/pr.ts's postInlineFindings/postInlineIfEligible
// orchestration and pr/inline.ts's postingExitCode/computeDroppedFindingIds
// (cli-decomp S2, Cluster C). Moved out of test/cli.test.ts, which tested
// this exact layer before it was extracted from cli.ts: PR2 verification
// (#3296) flagged the caller-wiring layer as load-bearing and missing --
// pr/pr.ts's primitives (postPrReview, postIssueComment, postPrComment) are
// individually correct and individually tested, but nothing proved the
// CALLER wires them the way design D6 requires -- ordering, the
// `sessionFailed` guard, and the exit-1 rule.
//
// Same fake-gh pattern as test/pr/pr.test.ts, extended to capture stdin
// (needed to tell a leftover W1 finding issue comment from the summary
// comment -- both hit the same `issues/<pr>/comments` endpoint). Duplicated
// rather than imported from test/pr/pr.test.ts or test/cli.test.ts: a TEST
// file's own fixtures are not a shared module, and importing them across
// suites is the kind of coupling that breaks one suite when the other's
// fixture shape changes for unrelated reasons (test/cli.test.ts's own
// header made the same call before this move).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RESOLVE_THREADS_FILE } from "#ci/outcome";
import { parseCiAdmissionBlock, stateReviewCount } from "#ci/review-admission";
import type { PrHeroFindingRef } from "#compare/compare";
import {
  computeDroppedFindingIds,
  type InlinePostOutcome,
  postingExitCode,
} from "#pr/inline";
import {
  POSTING_GH_TIMEOUT_MS,
  postInlineFindings,
  postInlineIfEligible,
} from "#pr/pr";
import { buildPrStatus } from "#pr/pr-status";
import {
  claimFingerprint,
  findingMarker,
  PR_FINDING_MARKER_PREFIX,
  PR_REREVIEW_CLOSED_MARKER_PREFIX,
} from "#pr/preflight";
import { classifyPrior } from "#rereview/classify";
import {
  priorsFromStateFindings,
  type RereviewProvenance,
} from "#rereview/prepare";
import {
  assembleLive,
  type LiveFinding,
  parseStateBlock,
  renderStateBlock,
  type StateFinding,
  stateFinding,
  unresolvedBlockingCount,
} from "#rereview/state";
import type { Finding, FindingsDocument, Telemetry } from "#review/findings";
import { CI_ADJUDICATOR_LOGIN } from "#triage/adjudication";
import { triageMarker } from "#triage/triage";
import { FIXTURE_MARKER_TRUST } from "../trust/fixtures";

// ---------------------------------------------------------------------------
// FakeGh: records every call's argv AND stdin (decoded), in order. Routes
// responses by argv predicate, same shape as test/pr/pr.test.ts's makeFakeGh —
// duplicated rather than imported: pr/pr.ts's test harness is a TEST file, and
// importing test fixtures across test files is the kind of coupling that
// breaks one suite when the other's fixture shape changes for unrelated
// reasons.

interface ScriptedResponse {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  // Streams and exit settle only when kill() fires — the shape of a `gh`
  // call GitHub accepted and never answered. Ported from
  // test/step-runner.test.ts's makeFakeSpawn, which is how that module's
  // watchdog is exercised without a real 30-minute wait; the collapse loop's
  // watchdog needs the same lever.
  hang?: boolean;
}

interface ScriptEntry {
  match: string[];
  response?: ScriptedResponse;
  // Sequential per-call responses for the SAME matched argv (call-counting):
  // consumed in order across repeated calls to the same endpoint, the last
  // entry repeating once exhausted. Needed to simulate a re-fetch of the
  // SAME endpoint returning a DIFFERENT answer than the first fetch did —
  // e.g. a concurrent process posting a comment between this run's plan
  // snapshot and its immediately-pre-post re-fetch. `response` and
  // `responses` are mutually exclusive; `response` is a plain single-value
  // shorthand kept for every pre-existing script.
  responses?: ScriptedResponse[];
}

interface RecordedCall {
  argv: string[];
  stdin: string | undefined;
  // The bound the call carries (Bun.spawn's `timeout`, set by gh()). Optional
  // so the hand-built records in older fixtures stay valid.
  timeout?: number;
}

function argvContains(argv: string[], tokens: string[]): boolean {
  const joined = argv.join(" ");
  return tokens.every((token) => joined.includes(token));
}

function makeFakeGh(script: ScriptEntry[]): {
  spawnFn: typeof Bun.spawn;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // gh api's create/update calls always print `{"id": N}`-shaped JSON; N
  // increments per call so two comments created in the same test never
  // collide on id.
  let nextId = 100;
  // Per-entry call counter, only consulted when an entry uses `responses`
  // (sequential) rather than `response` (single, repeats forever).
  const responseIndex = new Map<ScriptEntry, number>();
  const spawnFn = ((
    argv: string[],
    opts?: { stdin?: Uint8Array; timeout?: number },
  ) => {
    const stdin =
      opts?.stdin === undefined ? undefined : decoder.decode(opts.stdin);
    calls.push({ argv, stdin, timeout: opts?.timeout });
    const entry = script.find((s) => argvContains(argv, s.match));
    let scripted: ScriptedResponse | undefined;
    if (entry?.responses) {
      const i = responseIndex.get(entry) ?? 0;
      scripted = entry.responses[Math.min(i, entry.responses.length - 1)];
      responseIndex.set(entry, i + 1);
    } else {
      scripted = entry?.response;
    }
    if (scripted === undefined) {
      // Default: any unscripted --method POST/PATCH create succeeds with a
      // fresh id — covers the summary create/patch without a script entry
      // per call.
      //
      // GATED on --method since GitHub #39, and the gate is the point: an
      // unscripted READ used to get `{"id":N}` too, which was harmless only
      // as long as nothing read a scalar. `ghPrHeadSha` reads one (`gh pr
      // view --json headRefOid -q .headRefOid`), and a fabricated `{"id":102}`
      // is not the reviewed sha, so every unscripted post test started
      // reporting a moved head. An unscripted read now answers with NOTHING,
      // which ghPrHeadSha reads as "could not verify" and renders as silence
      // — the honest default for a question the script never answered. Tests
      // that need a definite answer script `headRefOid` explicitly.
      scripted = argv.includes("--method")
        ? { stdout: JSON.stringify({ id: nextId++ }), exitCode: 0 }
        : { stdout: "", exitCode: 0 };
    }
    const held: ReadableStreamDefaultController<Uint8Array>[] = [];
    let resolveExit: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (scripted?.hang) {
            held.push(controller);
            return;
          }
          if (text) controller.enqueue(encoder.encode(text));
          controller.close();
        },
      });
    const stdout = stream(scripted.stdout ?? "");
    const stderr = stream(scripted.stderr ?? "");
    if (!scripted.hang) resolveExit(scripted.exitCode ?? 0);
    return {
      stdout,
      stderr,
      exited,
      kill() {
        for (const controller of held) {
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
        resolveExit(143);
      },
    };
  }) as unknown as typeof Bun.spawn;
  return { spawnFn, calls };
}

function ndjson(rows: unknown[]): string {
  return `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

// Empty issue/review comment streams — the common "nothing posted yet"
// baseline every scripted PR extends.
//
// GitHub #39: the head re-read joins the baseline, answering with the head
// the caller says it reviewed, because "the PR did not move" is the ordinary
// state every one of these tests is about. Entry order matters — `script.find`
// takes the FIRST match, and `headRefOid` is specific enough that no other
// entry can swallow it, but a broad `["pr", "view"]` entry added later would,
// so this one goes first.
function headRefOidScript(headSha: string): ScriptEntry {
  return { match: ["headRefOid"], response: { stdout: `${headSha}\n` } };
}

function emptyCommentScript(headSha: string = HEAD): ScriptEntry[] {
  return [
    headRefOidScript(headSha),
    { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
    { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
  ];
}

const OPERATOR_ROOT = "/repo";
const HEAD = "b".repeat(40);
const OLD_HEAD = "a".repeat(40);

function diffAddingLines(path: string, count: number): string {
  const body = Array.from({ length: count }, (_, i) => `+line ${i + 1}`).join(
    "\n",
  );
  return (
    `diff --git a/${path} b/${path}\n` +
    `index 0000000..1111111 100644\n` +
    `--- a/${path}\n` +
    `+++ b/${path}\n` +
    `@@ -0,0 +1,${count} @@\n` +
    `${body}\n`
  );
}

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    category: 12,
    path: "src/app.ts",
    line: 10,
    severity: "BLOCKER",
    evidence_class: "deterministic",
    refuter_verdict: "corroborated",
    causal_disposition: "introduced",
    claim: "the value is stored in seconds and read as milliseconds",
    proof_refs: [],
    hunter: "reliability",
    tier: "blocking",
    hops_used: 2,
    hop_trail: [],
    dedupe_key: `${overrides.path ?? "src/app.ts"}::12`,
    ...overrides,
  };
}

const TELEMETRY: Telemetry = {
  index_ms: 0,
  index_mode: "sync",
  index_disk_mb: 0,
  wall_ms: 1000,
  tokens_in: 10,
  tokens_out: 10,
  tokens_total: 20,
};

function doc(overrides: Partial<FindingsDocument> = {}): FindingsDocument {
  const findings = overrides.findings ?? [];
  return {
    schema_version: "1.0.0",
    pr: 42,
    base_sha: OLD_HEAD,
    head_sha: HEAD,
    model: "sonnet",
    iteration: 0,
    parity_hunter_fired: false,
    run_status: "complete",
    telemetry: TELEMETRY,
    findings,
    debug: { refuted: [] },
    ...overrides,
  };
}

function findingIssueCommentPosts(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter(
    (c) =>
      c.argv.join(" ").includes("issues/42/comments") &&
      c.stdin?.startsWith(PR_FINDING_MARKER_PREFIX),
  );
}

function summaryStdins(calls: RecordedCall[]): string[] {
  return calls
    .filter((c) => c.stdin?.startsWith("<!-- crysk-report "))
    .map((c) => c.stdin ?? "");
}

describe("postInlineFindings — step-14 ordering", () => {
  // Design rework (Juanma's PR #2 feedback item 2): the summary is CREATED
  // FIRST — before any finding is posted — so its position in the
  // Conversation timeline is fixed early, then PATCHED again LAST with the
  // final delta and comment links. Creation is a POST to
  // `issues/<pr>/comments`; the closing PATCH targets
  // `issues/comments/<id>` — two distinct endpoints, so the test tells them
  // apart by argv shape, not just by stdin prefix (both carry the same
  // marker prefix).
  test("summary created first, then review, then the summary PATCHed last", async () => {
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 10 }), // anchorable
      finding({ id: "F002", path: "src/b.ts", line: 999 }), // un-anchorable
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.reviewFindingCount).toBe(1);
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);

    const createIndex = calls.findIndex(
      (c) =>
        c.argv.join(" ").includes("POST") &&
        c.argv.join(" ").includes("issues/42/comments") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    );
    const reviewIndex = calls.findIndex((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    const patchIndex = calls.findIndex(
      (c) =>
        c.argv.join(" ").includes("PATCH") &&
        c.argv.join(" ").includes("issues/comments/") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    );
    expect(createIndex).toBeGreaterThanOrEqual(0);
    // The summary create is the FIRST mutating (POST/PATCH) call this run
    // makes — every call before it is a read-only fetch (resolving the
    // plan), never another write.
    const firstMutatingIndex = calls.findIndex(
      (c) => c.argv.includes("POST") || c.argv.includes("PATCH"),
    );
    expect(createIndex).toBe(firstMutatingIndex);
    expect(reviewIndex).toBeGreaterThan(createIndex);
    expect(patchIndex).toBeGreaterThan(reviewIndex);
    // The summary PATCH is the very LAST call this run makes. No finding
    // issue-comment POSTs sit between review and PATCH (issues #16/#17).
    expect(patchIndex).toBe(calls.length - 1);
    const createBody = calls[createIndex]?.stdin ?? "";
    const patchBody = calls[patchIndex]?.stdin ?? "";
    expect(createBody).toContain("### Comments Outside Diff (1)");
    expect(createBody).toContain("src/b.ts");
    expect(patchBody).toContain("### Comments Outside Diff (1)");
    expect(patchBody).toContain("src/b.ts");
  });

  // GitHub #39, the sequence half. The pin (pr/pr.ts) makes the comments
  // correct; these pin the DISCLOSURE — that a head which moved under the
  // run is said out loud on the PR and handed back to the caller, instead of
  // the run publishing as though nothing happened.
  const MOVED_HEAD = "e".repeat(40);

  test("a moved head is disclosed in the closing summary and on the outcome", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(MOVED_HEAD),
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.movedHeadSha).toBe(MOVED_HEAD);
    // Posted, pinned, disclosed — never aborted and never filtered. What a
    // re-review should DO about findings computed on a stale head is ROADMAP
    // item 7's design work; dropping the post here would be the invisible
    // loss the direction-of-error rule ranks worst.
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.reviewFindingCount).toBe(1);
    const patch = calls
      .filter(
        (c) =>
          c.argv.join(" ").includes("PATCH") &&
          c.stdin?.startsWith("<!-- crysk-report "),
      )
      .at(-1);
    expect(patch?.stdin).toContain("⚠️ **The PR moved while this review ran.**");
    expect(patch?.stdin).toContain(`the PR head is now \`${MOVED_HEAD}\``);
    // The placeholder create predates the re-read on purpose (it is the
    // FIRST write of the run, and the check belongs next to the
    // anchor-bearing call); the closing PATCH is the authoritative body.
    const create = calls.find(
      (c) =>
        c.argv.join(" ").includes("POST") &&
        c.argv.join(" ").includes("issues/42/comments") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    );
    expect(create?.stdin).not.toContain("The PR moved");
  });

  test("the head is re-read BEFORE the review submission, not after it", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(MOVED_HEAD),
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const readIndex = calls.findIndex((c) => c.argv.includes("headRefOid"));
    const reviewIndex = calls.findIndex((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    expect(readIndex).toBeGreaterThanOrEqual(0);
    // The window is the whole point: a check run earlier answers a question
    // about a different moment.
    expect(readIndex).toBe(reviewIndex - 1);
  });

  // The reason the re-read lives in the sequence owner and not inside
  // postPrReview: postPrReview returns early on zero anchorable findings
  // without touching gh, and a run with nothing to anchor STILL publishes a
  // summary — the ✅ clean bill included.
  test("a run with nothing to anchor still re-reads the head and still discloses", async () => {
    const findings = [finding({ id: "F001", path: "src/never.ts", line: 1 })];
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(MOVED_HEAD),
      ...emptyCommentScript(),
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/other.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(calls.some((c) => c.argv.join(" ").includes("reviews"))).toBe(false);
    expect(calls.some((c) => c.argv.includes("headRefOid"))).toBe(true);
    expect(outcome.movedHeadSha).toBe(MOVED_HEAD);
    expect(summaryStdins(calls).at(-1)).toContain(
      "⚠️ **The PR moved while this review ran.**",
    );
  });

  test("an unmoved head says nothing, and the submission still pins the reviewed head", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.movedHeadSha).toBeUndefined();
    expect(summaryStdins(calls).every((b) => !b.includes("The PR moved"))).toBe(
      true,
    );
    const submission = calls.find((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    expect(JSON.parse(submission?.stdin ?? "{}").commit_id).toBe(HEAD);
  });

  // The pin is the correctness mechanism; the re-read is only the
  // disclosure. A disclosure that cannot be made must not cost the post the
  // pin already protects — so a failed re-read publishes exactly the
  // unmoved body, and the run neither throws nor invents a mismatch.
  test("a re-read that fails posts anyway, claiming nothing about the head", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["headRefOid"],
        response: { stderr: "gh: rate limited (HTTP 403)", exitCode: 1 },
      },
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.movedHeadSha).toBeUndefined();
    expect(outcome.reviewOutcome).toBe("posted");
    expect(summaryStdins(calls).every((b) => !b.includes("The PR moved"))).toBe(
      true,
    );
  });

  // Acceptance criterion 4, at the sequence level: pinning must not turn a
  // recoverable demotion into a hard failure. A force-push does BOTH — it
  // moves the head AND rewrites the reviewed commit out of the PR, so the
  // pinned submission 422s. The findings must still land, in the summary's
  // Outside Diff bucket, alongside the moved-head notice.
  test("a moved head plus a 422 still demotes into the Outside Diff bucket", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(MOVED_HEAD),
      ...emptyCommentScript(),
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(outcome.outsideDiffCount).toBe(1);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.movedHeadSha).toBe(MOVED_HEAD);
    const patch = summaryStdins(calls).at(-1) ?? "";
    expect(patch).toContain("### Comments Outside Diff (1)");
    expect(patch).toContain("⚠️ **The PR moved while this review ran.**");
  });

  test("zero anchorable findings never reaches the reviews endpoint at all", async () => {
    const findings = [finding({ id: "F001", path: "src/never.ts", line: 1 })];
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      // "src/never.ts" is not in the diff at all — un-anchorable.
      diffPatch: diffAddingLines("src/other.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.reviewFindingCount).toBe(0);
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(calls.some((c) => c.argv.join(" ").includes("reviews"))).toBe(false);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBeGreaterThan(0);
    expect(
      bodies.every((b) => b.includes("### Comments Outside Diff (1)")),
    ).toBe(true);
    expect(bodies.some((b) => b.includes("src/never.ts"))).toBe(true);
  });

  // W2 (issues #16/#17): un-anchorable findings pool into ONE summary
  // Comments Outside Diff section, never as standalone issue comments.
  // The prior suite pinned R4's "exactly one issue comment each"; that
  // channel is retired. Two un-anchorable findings, both in the summary
  // bucket, zero finding-marker POSTs, closes the new contract.
  test("two un-anchorable findings post in the summary Outside Diff section, never as issue comments", async () => {
    const findings = [
      finding({ id: "F001", path: "src/never-a.ts", line: 1 }),
      finding({ id: "F002", path: "src/never-b.ts", line: 1 }),
    ];
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      // Neither path is in the diff at all — both un-anchorable.
      diffPatch: diffAddingLines("src/other.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewFindingCount).toBe(0);
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(2);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBe(2); // create + PATCH
    for (const body of bodies) {
      expect(body).toContain("### Comments Outside Diff (2)");
      expect(body).toContain("src/never-a.ts");
      expect(body).toContain("src/never-b.ts");
      expect(body).toContain(
        "the value is stored in seconds and read as milliseconds",
      );
    }
  });

  test("an Outside Diff entry names the row its finding has in the summary's state block", async () => {
    const findings = [
      finding({ id: "F001", path: "src/never-a.ts", line: 1 }),
      finding({ id: "F002", path: "src/never-b.ts", line: 1 }),
    ];
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/other.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    const body = summaryStdins(calls).at(-1) ?? "";
    expect(body).toContain("<!-- crysk-state ");
    expect(body).toContain("`src/never-a.ts:1` (R001)");
    expect(body).toContain("`src/never-b.ts:1` (R002)");
  });

  test("an off-hunk finding re-anchors to a hunter-cited in-diff proof_ref instead of Outside Diff (Musive #1727)", async () => {
    const findings = [
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 544,
        proof_refs: ["src/a.ts:544", "src/a.ts:10 (the retry that causes it)"],
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.reviewFindingCount).toBe(1);
    expect(outcome.outsideDiffCount).toBe(0);
    expect(outcome.issueCommentIds).toEqual([]);
    const review = calls.find((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    const body = JSON.parse(review?.stdin ?? "null") as {
      comments: { line: number; body: string }[];
    };
    expect(body.comments[0]?.line).toBe(10);
    expect(body.comments[0]?.body).toContain("line=10");
    // The summary still names the finding's original location — the claim
    // is about 544; only the GitHub anchor moved.
    const summaries = summaryStdins(calls);
    expect(summaries.some((s) => s.includes("src/a.ts:544"))).toBe(true);
    expect(summaries.every((s) => !s.includes("Comments Outside Diff"))).toBe(
      true,
    );
  });
});

describe("postInlineFindings — post_min_severity", () => {
  // The floor is a posting filter: a finding below it gets no inline comment
  // and no Outside Diff entry, and the summary counts it in one line. Its
  // absence from droppedFindingIds is the point: it was held back, not lost.
  test("findings below the floor are never posted and are counted in the summary", async () => {
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 10 }),
      finding({
        id: "F002",
        path: "src/a.ts",
        line: 12,
        severity: "WARNING",
        tier: "advisory",
      }),
      finding({
        id: "F003",
        path: "src/never.ts",
        line: 1,
        severity: "SUGGESTION",
        tier: "advisory",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      postMinSeverity: "blocking",
    });
    expect(outcome.reviewFindingCount).toBe(1);
    expect(outcome.outsideDiffCount).toBe(0);
    expect(outcome.droppedFindingIds).toEqual([]);
    const review = calls.find((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    expect(review?.stdin).toContain("line=10 ");
    expect(review?.stdin).not.toContain("line=12 ");
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body).toContain(
        "2 advisory findings not posted (`post_min_severity: blocking`).",
      );
      expect(body).not.toContain("src/never.ts");
      expect(body).not.toContain("Comments Outside Diff");
      // Admission scores what was posted, so a hidden finding never spends a
      // re-review. The state block already holds posted rows only; the
      // admission block must agree with it.
      const admission = parseCiAdmissionBlock(body);
      expect(admission?.blocking).toBe(1);
      expect(admission?.advisory).toBe(0);
    }
  });

  test("a finding the check calls minor is listed in the summary, with no comment", async () => {
    const check = {
      holds: "yes",
      from_change: true,
      impact: "P3",
      reason: "nobody would notice",
    } as const;
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 10 }),
      finding({
        id: "F002",
        path: "src/a.ts",
        line: 12,
        severity: "WARNING",
        tier: "advisory",
        claim: "the label is misspelled",
        check,
      }),
      finding({
        id: "F003",
        path: "src/a.ts",
        line: 14,
        severity: "CRITICAL",
        tier: "advisory",
        check,
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewFindingCount).toBe(2);
    const review = calls.find((c) =>
      c.argv.join(" ").includes("pulls/42/reviews"),
    );
    expect(review?.stdin).not.toContain("line=12 ");
    expect(review?.stdin).toContain("line=14 ");
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body).toContain("1 minor or pre-existing finding<");
      expect(body).toContain("- `src/a.ts:12` the label is misspelled");
      expect(body).not.toContain("post_min_severity");
      expect(parseCiAdmissionBlock(body)?.advisory).toBe(1);
    }
  });

  test("below the floor a minor finding is only counted", async () => {
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 12,
            severity: "SUGGESTION",
            tier: "advisory",
            check: {
              holds: "yes",
              from_change: false,
              impact: "P2",
              reason: "it was there before",
            },
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      postMinSeverity: "warning",
    });
    for (const body of summaryStdins(calls)) {
      expect(body).toContain("1 lower-severity finding not posted");
      expect(body).not.toContain("pre-existing");
    }
  });

  test("without a floor every finding posts, as before", async () => {
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 10 }),
      finding({
        id: "F002",
        path: "src/a.ts",
        line: 12,
        severity: "SUGGESTION",
        tier: "advisory",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewFindingCount).toBe(2);
    expect(summaryStdins(calls).some((b) => b.includes("not posted"))).toBe(
      false,
    );
  });
});

describe("postInlineFindings — the 422 recovery never drops a finding", () => {
  // Mirrors verify-report-pr2 (#3296)'s CRIT-1 repro at THIS composition
  // layer: a prior comment already claimed by a PERSISTING finding must not
  // become available to swallow a DIFFERENT, genuinely fresh finding during
  // the 422 recovery: only the finding's own marker proves that it is posted.
  test("a claimed comment does not swallow a fresh finding on 422", async () => {
    const claimedMarker = findingMarker({
      path: "src/a.ts",
      line: 100,
      headSha: OLD_HEAD,
      claim: "F001's claim",
    });
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 100 }), // persists to P
      finding({ id: "F002", path: "src/a.ts", line: 103 }), // fresh, near P
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: { stdout: "" },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 7,
              user: "pr-hero",
              body: `${claimedMarker}\nclaim`,
              path: "src/a.ts",
              line: 100,
              original_line: 100,
              in_reply_to_id: null,
            },
          ]),
        },
      },
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
    });
    // F001 already had a home (comment 7); F002 must surface in the
    // summary Outside Diff bucket — never dropped, never an issue comment.
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);
    const patchBody =
      calls.find(
        (c) =>
          c.argv.join(" ").includes("PATCH") &&
          c.stdin?.startsWith("<!-- crysk-report "),
      )?.stdin ?? "";
    expect(patchBody).toContain("### Comments Outside Diff (1)");
    expect(patchBody).toContain("`src/a.ts:103`");
    expect(patchBody).toContain(
      "the value is stored in seconds and read as milliseconds",
    );
  });

  // CRIT-A (verify-report-pr3, #3305) — the verifier's exact tie-dissolution
  // repro, driven through the FULL composition (resolveInlinePostPlan →
  // postPrReview's 422 recovery), not just the pr/pr.ts unit. Prior comments R1
  // @ line 100 and R2 @ line 104 sit equidistant (2, 2) from F001 @ line
  // 102 — a genuine ambiguous tie the ORIGINAL plan resolves by posting F001
  // fresh, per spec "Ambiguous matches post as new, never a forced match".
  // F002 @ line 104 exactly claims R2 and persists. The failure this guards:
  // narrowing the 422 recovery's re-match to just the review submission's
  // own subset ([F001]) drops R2 from the candidate set (it is "claimed" by
  // F002), leaving R1 as F001's SOLE remaining candidate — dissolving the
  // tie and silently swallowing F001 into neither channel. Property under
  // test: no finding reaches neither channel, for this arrangement too, not
  // only the CRIT-1 arrangement above.
  test("a tie the plan resolved to post-fresh survives the 422 recovery, even though a sibling finding persists to the OTHER tied candidate (CRIT-A)", async () => {
    const r1 = findingMarker({
      path: "src/a.ts",
      line: 100,
      headSha: OLD_HEAD,
      claim: "prior claim one",
    });
    const r2 = findingMarker({
      path: "src/a.ts",
      line: 104,
      headSha: OLD_HEAD,
      claim: "prior claim two",
    });
    const findings = [
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 102,
        claim: "a genuinely new finding, tied between R1 and R2",
      }),
      finding({
        id: "F002",
        path: "src/a.ts",
        line: 104,
        claim: "exactly claims the prior comment at line 104",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: { stdout: "" },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 101,
              user: "pr-hero",
              body: `${r1}\nprior claim one`,
              path: "src/a.ts",
              line: 100,
              original_line: 100,
              in_reply_to_id: null,
            },
            {
              id: 102,
              user: "pr-hero",
              body: `${r2}\nprior claim two`,
              path: "src/a.ts",
              line: 104,
              original_line: 104,
              in_reply_to_id: null,
            },
          ]),
        },
      },
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
    });
    // F001 must still reach a channel — never dropped because R2 (F002's
    // match) briefly looked like its sole remaining tie candidate.
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);
    const patchBody =
      calls.find(
        (c) =>
          c.argv.join(" ").includes("PATCH") &&
          c.stdin?.startsWith("<!-- crysk-report "),
      )?.stdin ?? "";
    expect(patchBody).toContain("### Comments Outside Diff (1)");
    expect(patchBody).toContain("`src/a.ts:102`");
    expect(patchBody).toContain(
      "a genuinely new finding, tied between R1 and R2",
    );
  });
});

// The rematch-before-issue-comment-POST (live PR #4, comment 3767088276)
// existed only to prevent duplicate finding issue comments. W2 retires that
// POST, so the rematch is gone too — identity for the Outside Diff bucket
// is the next slice. These tests pin the retirement: zero finding issue
// comments, and a workless persist run still pays for no extra gh call.
describe("postInlineFindings — no finding issue-comment POST (issues #16/#17)", () => {
  test("a leftover concurrent issue comment does not recreate a finding issue comment; the finding reaches Outside Diff", async () => {
    const findings = [
      finding({
        id: "F001",
        path: "src/never.ts", // not in the diff — un-anchorable
        line: 1,
        claim: "an un-anchorable finding",
      }),
    ];
    // An existing SUMMARY comment is scripted so `postPrComment`'s own
    // internal existing-comment check doesn't add a THIRD indistinguishable
    // read. The concurrent leftover issue comment from another process is
    // NOT re-fetched this slice (rematch retired); the finding still lands
    // in the summary Outside Diff and is not dropped.
    const summaryMarker = `<!-- pr-hero-report head=${HEAD} -->`;
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        responses: [
          {
            stdout: ndjson([
              {
                id: 200,
                user: "pr-hero",
                body: `${summaryMarker}\nsummary body`,
              },
            ]),
          }, // 1st fetch (resolveInlinePostPlan's own existingSummaryId read)
          { stdout: "" }, // 2nd fetch (fetchPostedFindingComments, same plan snapshot)
        ],
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/other.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(findingIssueCommentPosts(calls)).toHaveLength(0);
    const issueGetCalls = calls.filter(
      (c) =>
        c.argv.join(" ").includes("issues/42/comments") &&
        c.argv.join(" ").includes("--paginate"),
    );
    expect(issueGetCalls.length).toBe(2);
    const patchBody =
      calls.find(
        (c) =>
          c.argv.join(" ").includes("PATCH") &&
          c.stdin?.startsWith("<!-- crysk-report "),
      )?.stdin ?? "";
    expect(patchBody).toContain("### Comments Outside Diff (1)");
    expect(patchBody).toContain("an un-anchorable finding");
  });

  test("nothing to post skips the re-fetch entirely — a workless run pays for no extra gh call", async () => {
    // Anchorable finding, already persisting from a prior run — the plan has
    // NOTHING to post in either channel. An existing summary comment is
    // scripted too, so `postPrComment`'s own internal existing-comment check
    // never fires either (it PATCHes the known summary id directly) — the
    // ONLY "issues/42/comments" reads in a fully-idempotent run are the two
    // the plan snapshot itself makes.
    const summaryMarker = `<!-- pr-hero-report head=${OLD_HEAD} -->`;
    const marker = findingMarker({
      path: "src/a.ts",
      line: 10,
      headSha: HEAD,
      claim: "unchanged claim",
    });
    const findings = [
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 10,
        claim: "unchanged claim",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 200,
              user: "pr-hero",
              body: `${summaryMarker}\nsummary body`,
            },
          ]),
        },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 9,
              user: "pr-hero",
              body: `${marker}\nunchanged claim`,
              path: "src/a.ts",
              line: 10,
              original_line: 10,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.issueCommentIds.length).toBe(0);
    expect(outcome.reviewFindingCount).toBe(0);
    expect(outcome.droppedFindingIds).toEqual([]);
    // Exactly TWO reads of the issue endpoint (existingSummaryId + the
    // plan's own posted-comments read) — no rematch re-fetch (retired with
    // the issue-comment POST).
    const issueGetCalls = calls.filter(
      (c) =>
        c.argv.join(" ").includes("issues/42/comments") &&
        c.argv.join(" ").includes("--paginate"),
    );
    expect(issueGetCalls.length).toBe(2);
    const reviewGetCalls = calls.filter(
      (c) =>
        c.argv.join(" ").includes("pulls/42/comments") &&
        c.argv.join(" ").includes("--paginate"),
    );
    expect(reviewGetCalls.length).toBe(1);
  });
});

describe("postInlineFindings — idempotency, same head, drifted live line", () => {
  // Spec "Idempotency across two runs on the same head" + PR1's verify-report
  // §9 note: exercise a same-head case where liveLine != marker.line. GitHub
  // re-anchors a review comment's live `line` whenever the diff changes
  // (e.g. the base moved), even with no new push to THIS head — the
  // same-head match must key on the MARKER's stored line, not the drifted
  // live one, or an unmoved finding reposts.
  test("same head, live line drifted from the marker's stored line: zero reposts", async () => {
    const marker = findingMarker({
      path: "src/a.ts",
      line: 100,
      headSha: HEAD, // SAME head as this run
      claim: "unchanged claim",
    });
    // F002 fix: the exact same-head branch now consults the claim
    // fingerprint too, so this genuinely idempotent case needs the
    // finding's claim to match what the marker was posted with — an
    // UNCHANGED claim, as the describe block's name promises.
    const findings = [
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 100,
        claim: "unchanged claim",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: { stdout: "" },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 7,
              user: "pr-hero",
              body: `${marker}\nunchanged claim`,
              path: "src/a.ts",
              // Drifted live line (base advanced, no new push) — 12 away
              // from the marker's stored 100, well outside the ±5 window.
              line: 112,
              original_line: 112,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewFindingCount).toBe(0); // matched, not fresh
    expect(outcome.issueCommentIds.length).toBe(0);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.delta).toEqual({ resolved: 0, new: 0, persist: 1 });
    // No POST to pulls/42/reviews and no per-finding issue comment — the
    // ONLY mutating call is the summary PATCH/POST.
    expect(calls.some((c) => c.argv.join(" ").includes("reviews"))).toBe(false);
    expect(
      calls.filter(
        (c) =>
          c.argv.join(" ").includes("issues/42/comments") &&
          c.stdin?.startsWith(PR_FINDING_MARKER_PREFIX),
      ).length,
    ).toBe(0);
  });
});

// Incremental re-review: a finding the PREVIOUS head already posted inline
// is carried into this run. Its line sits outside the push delta but inside
// the full PR diff, which is what posting now receives as diffPatch. It must
// match the existing thread, not be posted a second time.
describe("postInlineFindings — carried finding already posted inline (incremental)", () => {
  test("a carried finding in the full PR diff matches its existing thread: no second review comment", async () => {
    const marker = findingMarker({
      path: "src/a.ts",
      line: 100,
      headSha: OLD_HEAD, // posted by the previous review, before the push
      claim: "carried claim",
    });
    const findings = [
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 100,
        claim: "carried claim",
      }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: { stdout: "" },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 9,
              user: "pr-hero",
              body: `${marker}\ncarried claim`,
              path: "src/a.ts",
              line: 100,
              original_line: 100,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewFindingCount).toBe(0);
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(calls.some((c) => c.argv.join(" ").includes("reviews"))).toBe(false);
  });
});

// Juanma's PR #2 feedback: the summary's index links each line to its own
// comment. Three sources feed `buildCommentUrlMap` (cli.ts) and none are
// exercised by makeFakeGh's STATELESS script — a persisting match's url
// needs no extra fetch, but a FRESHLY posted review comment's url needs a
// re-fetch to see what THIS run just posted, which a stateless fixture
// cannot simulate. This test uses a bespoke, call-counting fake instead.
describe("postInlineFindings — comment url map reaches the summary's index", () => {
  test("persisting, freshly-issued, and freshly-reviewed findings all resolve to a comment url", async () => {
    const WEB_URL = "https://github.com/musivetech/musive";
    const priorMarker = findingMarker({
      path: "src/a.ts",
      line: 10,
      headSha: OLD_HEAD,
      claim: "unchanged claim",
    });
    const findings = [
      // Persists — matched to comment id 7 from a prior run.
      finding({
        id: "F001",
        path: "src/a.ts",
        line: 10,
        claim: "unchanged claim",
      }),
      // Fresh, anchorable — goes into the review submission.
      finding({
        id: "F002",
        path: "src/a.ts",
        line: 20,
        claim: "a fresh anchorable finding",
      }),
      // Fresh, un-anchorable — goes into the summary Outside Diff section.
      finding({
        id: "F003",
        path: "src/never.ts",
        line: 1,
        claim: "a fresh un-anchorable finding",
      }),
    ];
    let pullsCommentsCalls = 0;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const calls: RecordedCall[] = [];
    let nextId = 200;
    const respond = (stdout: string, exitCode = 0) => {
      const stream = (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(encoder.encode(text));
            controller.close();
          },
        });
      return {
        stdout: stream(stdout),
        stderr: stream(""),
        exited: Promise.resolve(exitCode),
        kill() {},
      };
    };
    const spawnFn = ((argv: string[], opts?: { stdin?: Uint8Array }) => {
      const stdin =
        opts?.stdin === undefined ? undefined : decoder.decode(opts.stdin);
      calls.push({ argv, stdin });
      const joined = argv.join(" ");
      if (
        joined.includes("issues/42/comments") &&
        joined.includes("--paginate")
      ) {
        return respond("");
      }
      if (
        joined.includes("pulls/42/comments") &&
        joined.includes("--paginate")
      ) {
        pullsCommentsCalls += 1;
        const rows: unknown[] = [
          {
            id: 7,
            user: "pr-hero",
            body: `${priorMarker}\nunchanged claim`,
            path: "src/a.ts",
            line: 10,
            original_line: 10,
            in_reply_to_id: null,
          },
        ];
        // Only the SECOND+ fetch (the re-fetch after the review posted)
        // sees F002's own comment — simulating "this run just created it".
        if (pullsCommentsCalls > 1) {
          const freshMarker = findingMarker({
            path: "src/a.ts",
            line: 20,
            headSha: HEAD,
            claim: "a fresh anchorable finding",
          });
          rows.push({
            id: 55,
            user: "pr-hero",
            body: `${freshMarker}\nfresh`,
            path: "src/a.ts",
            line: 20,
            original_line: 20,
            in_reply_to_id: null,
          });
        }
        return respond(ndjson(rows));
      }
      if (joined.includes("pulls/42/reviews")) {
        return respond("");
      }
      return respond(JSON.stringify({ id: nextId++ }));
    }) as unknown as typeof Bun.spawn;

    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 30),
      webUrl: WEB_URL,
      spawnFn,
    });

    expect(outcome.reviewFindingCount).toBe(1); // F002
    expect(outcome.issueCommentIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1); // F003
    expect(outcome.droppedFindingIds).toEqual([]);

    const patchCall = calls.find(
      (c) =>
        c.argv.join(" ").includes("PATCH") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    );
    // F001, persisting, linked from plan.persisting with no extra fetch.
    expect(patchCall?.stdin).toContain(`${WEB_URL}/pull/42#discussion_r7`);
    // F002, freshly posted to the review, linked via the post-posting
    // re-fetch + marker match.
    expect(patchCall?.stdin).toContain(`${WEB_URL}/pull/42#discussion_r55`);
    // F003 has no per-finding comment — unlinked in the index, full body
    // in the Outside Diff bucket, never an #issuecomment- permalink.
    expect(patchCall?.stdin).not.toContain("#issuecomment-");
    expect(patchCall?.stdin).toContain("### Comments Outside Diff (1)");
    expect(patchCall?.stdin).toContain("a fresh un-anchorable finding");
    expect(patchCall?.stdin).toContain("`src/never.ts:1`");
  });
});

// WARN-5 (verify-report-pr3, #3305): `previousHeadSha` and the finding
// `claim` feed are dead at the composition layer — pinned one layer down
// (review/report.ts/pr/inline.ts) but not proven to actually REACH those functions
// from here. Both closed below.
describe("postInlineFindings — previousHeadSha reaches the rendered summary", () => {
  test("a prior summary comment's head= is threaded through to the delta's 'since' clause", async () => {
    const priorSummary = `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`;
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
    // One un-anchorable finding, so the delta is not all zeros: the Review
    // details block (which carries the since clause) is omitted for an
    // all-zero delta.
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/never.ts", line: 1 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const summaryCall = calls.find((c) =>
      c.stdin?.startsWith("<!-- crysk-report "),
    );
    expect(summaryCall).toBeDefined();
    // "diff from `aaaaaaaa`" (base_sha) ALSO contains OLD_HEAD's 8-char
    // prefix unconditionally, so assert the SPECIFIC "since" clause, not
    // merely the substring's presence — the weaker assertion would pass
    // even with previousHeadSha wired to undefined.
    expect(summaryCall?.stdin).toContain(`Δ since \`${OLD_HEAD.slice(0, 8)}\``);
  });

  // PR #475 R001: a post with no re-review framing over another head's summary writes no state block.
  // A block holding only this run's findings would replace the marker recovery the next review relies
  // on, so still-open findings from older heads (blocking ones included) would stop being priors.
  test("no re-review framing over another head's summary: no state block, so markers stay the priors", async () => {
    const priorSummary = `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`;
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const bodies = calls
      .map((c) => c.stdin ?? "")
      .filter((b) => b.startsWith("<!-- crysk-report "));
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toContain("<!-- crysk-state ");
  });
});

describe("postInlineFindings — the record of findings across runs", () => {
  const gh = () =>
    makeFakeGh([
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);

  test("a first review records its findings under stable ids", async () => {
    const { spawnFn } = gh();
    const posted = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({ id: "F001", path: "src/a.ts", line: 3 }),
          finding({ id: "F002", path: "src/a.ts", line: 9 }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(posted.findingState?.fresh).toEqual({ F001: "R001", F002: "R002" });
    expect(posted.findingState?.open.map((row) => row.id)).toEqual([
      "R001",
      "R002",
    ]);
    expect(posted.findingState?.resolved).toEqual([]);
    expect(JSON.stringify(posted.findingState)).not.toContain("src/a.ts");
  });

  test("a post that writes no state block records nothing, so nothing is claimed", async () => {
    const priorSummary = `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`;
    const { spawnFn } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
    const posted = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(posted.findingState).toBeUndefined();
  });
});

// WARN-5's other half: the fingerprint tie-break (design D3) depends on the
// REAL claim text reaching the matcher through resolveInlinePostPlan's
// `findingRefs` — a claim silently replaced by "" would disable the
// tie-break for every real run.
describe("postInlineFindings — the claim feed reaches the fingerprint tie-break", () => {
  test("a tie resolved by a matching fingerprint persists, using the finding's REAL claim text", async () => {
    const priorClaim = "the exact claim text this run's finding repeats";
    const r1 = findingMarker({
      path: "src/a.ts",
      line: 100,
      headSha: OLD_HEAD,
      claim: "a different prior claim, at the same distance",
    });
    const r2 = findingMarker({
      path: "src/a.ts",
      line: 104,
      headSha: OLD_HEAD,
      claim: priorClaim,
    });
    // F001 sits equidistant (2) from both R1 (line 100) and R2 (line 104) —
    // an ambiguous tie UNLESS the fingerprint on its real claim breaks it
    // toward R2, whose stored fingerprint matches priorClaim.
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 102, claim: priorClaim }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: { stdout: "" },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 101,
              user: "pr-hero",
              body: `${r1}\na different prior claim, at the same distance`,
              path: "src/a.ts",
              line: 100,
              original_line: 100,
              in_reply_to_id: null,
            },
            {
              id: 102,
              user: "pr-hero",
              body: `${r2}\n${priorClaim}`,
              path: "src/a.ts",
              line: 104,
              original_line: 104,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
    });
    // The fingerprint tie-break resolved the ambiguity: F001 persists
    // (matched to R2), never posted fresh.
    expect(outcome.reviewFindingCount).toBe(0);
    expect(outcome.issueCommentIds.length).toBe(0);
    // R1 (unmatched this run) is the delta's "resolved" side; F001 is the
    // "persist" side (matched to R2 via the fingerprint tie-break).
    expect(outcome.delta).toEqual({ resolved: 1, new: 0, persist: 1 });
    expect(calls.some((c) => c.argv.join(" ").includes("reviews"))).toBe(false);
  });
});

// F004 (PR #330): the findings POST parked forever on an unanswered gh call,
// and the reads that run before and after the POST were unbounded too. Every
// call on this path must carry the posting bound, reads included, so a
// dropped argument on any one of them fails here instead of hanging in
// production.
describe("postInlineFindings — every gh call on the findings POST is bounded (F004)", () => {
  test("a first review: every gh call, reads and writes alike, carries the bound", async () => {
    const findings = [
      finding({ id: "F001", path: "src/a.ts", line: 10 }),
      finding({ id: "F002", path: "src/b.ts", line: 999 }),
    ];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(
      calls.some((c) => c.argv.join(" ").includes("pulls/42/reviews")),
    ).toBe(true);
    expect(calls.map((c) => c.timeout)).toEqual(
      calls.map(() => POSTING_GH_TIMEOUT_MS),
    );
  });

  test("a 422 recovery's re-reads carry the bound too", async () => {
    const findings = [finding({ id: "F001", path: "src/a.ts", line: 10 })];
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(calls.some((c) => c.argv.includes("--paginate"))).toBe(true);
    expect(calls.map((c) => c.timeout)).toEqual(
      calls.map(() => POSTING_GH_TIMEOUT_MS),
    );
  });
});

describe("postInlineIfEligible — sessionFailed suppresses all posting", () => {
  test("sessionFailed true: zero HTTP calls, returns null", async () => {
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineIfEligible({
      trust: FIXTURE_MARKER_TRUST,
      sessionFailed: true,
      skippedReason: "post skipped: every hunter failed",
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [finding({ id: "F001" })] }),
      diffPatch: diffAddingLines("src/app.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome).toBeNull();
    expect(calls.length).toBe(0);
  });

  test("sessionFailed false: posts normally and returns the outcome", async () => {
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineIfEligible({
      trust: FIXTURE_MARKER_TRUST,
      sessionFailed: false,
      skippedReason: "unreachable",
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/app.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome).not.toBeNull();
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("postingExitCode — design D6's exit-1 rule", () => {
  function outcome(overrides: Partial<InlinePostOutcome>): InlinePostOutcome {
    return {
      reviewOutcome: "posted",
      reviewFindingCount: 0,
      issueCommentIds: [],
      outsideDiffCount: 0,
      summary: { action: "created", commentId: 1 },
      delta: { resolved: 0, new: 0, persist: 0 },
      droppedFindingIds: [],
      commentUrls: new Map(),
      movedHeadSha: undefined,
      ...overrides,
    };
  }

  test("exit 0 when every finding reached a channel", () => {
    expect(postingExitCode(outcome({ droppedFindingIds: [] }))).toBe(0);
  });

  test("exit 1 when any finding reached neither channel", () => {
    expect(postingExitCode(outcome({ droppedFindingIds: ["F002"] }))).toBe(1);
  });

  test("a null outcome (sessionFailed, or --post not given) is not itself a posting failure", () => {
    expect(postingExitCode(null)).toBe(0);
  });
});

describe("computeDroppedFindingIds — design D6's oracle", () => {
  // WARN-1 (verify-report-pr3, #3305): under the CRIT-A fix, a genuine drop
  // is no longer reachable through normal postInlineFindings execution — the
  // formula itself still needs its own pin, hand-built, the same way
  // postingExitCode is tested against a literal rather than a live outcome.
  function ref(id: string): PrHeroFindingRef {
    return { id, path: "src/a.ts", line: 1, claim: "x", tier: "blocking" };
  }

  test("every expected id reached: nothing dropped", () => {
    expect(
      computeDroppedFindingIds(
        [ref("F001"), ref("F002")],
        new Set(["F001", "F002"]),
      ),
    ).toEqual([]);
  });

  test("an expected id absent from reached: dropped", () => {
    expect(
      computeDroppedFindingIds([ref("F001"), ref("F002")], new Set(["F001"])),
    ).toEqual(["F002"]);
  });

  test("reached carrying an id NOT in expected does not manufacture a drop", () => {
    expect(
      computeDroppedFindingIds([ref("F001")], new Set(["F001", "F999"])),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The vanished prior summary on the path that has ALREADY PAID: `--pr --post`.
//
// Every guard test in the F008 suite above drives `runPostCommand`, and that
// is exactly how the vanished-summary guard stayed structurally dead on the
// primary path for a whole slice: it hung off `requireRereviewOnPriorSummary`,
// a flag only `post --from` sets. These drive `postInlineIfEligible` — what
// reviewPr's step 14 actually calls — because a defect on one path is
// invisible to every test of the other.
//
// The window is real: the PR's comments are read in phase B, the pipeline then
// runs 8-25 minutes, and the summary this re-review was computed against can
// be deleted inside it. The two callers meet that state having paid very
// different prices, so the answers differ on purpose: `post --from` refuses
// (free to re-run), `--pr --post` publishes the findings with the re-review
// framing dropped and says so in the log.
// ---------------------------------------------------------------------------

describe("postInlineIfEligible — a vanished prior summary degrades, never refuses", () => {
  const PRIOR_CLAIM = "the prior finding, still live and still unfixed";

  function liveRereview(
    over: Partial<RereviewProvenance> = {},
  ): RereviewProvenance {
    return {
      case: "C",
      last_reviewed_head: OLD_HEAD,
      last_head_source: "summary_marker",
      discovery_range: `${OLD_HEAD}..${HEAD}`,
      discovery_restricted: true,
      discovery_skipped_empty_delta: false,
      prior_findings: 1,
      settled_deterministically: 0,
      verified: 0,
      verification_capped: 0,
      verification_triggers: {
        applied: 0,
        touched: 0,
        overlap: 0,
        verify_all: 0,
      },
      // Non-empty on purpose: an empty `live[]` renders no `Still live:`
      // section even when the framing survives, so the absence assertion
      // below would pass against the defect and prove nothing.
      live: [
        {
          id: "R001",
          sev: "CRITICAL",
          tier: "blocking",
          channel: "inline",
          status: "carried",
          locs: ["src/a.ts:10"],
          c: claimFingerprint(PRIOR_CLAIM),
          claim: PRIOR_CLAIM,
        },
      ],
      resolved_verified: 0,
      resolved_ids: [],
      returned: 0,
      re_tiered: 0,
      ...over,
    };
  }

  function prPostInput(spawnFn: typeof Bun.spawn) {
    return {
      sessionFailed: false,
      skippedReason: "unreachable",
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      trust: FIXTURE_MARKER_TRUST,
      spawnFn,
      rereview: liveRereview(),
      rereviewPriors: [],
    };
  }

  // Same stderr capture the F005 collapse suite uses: `log` writes there, and
  // the disclosure is half of what this fix is — a silent downgrade would be
  // the same class of defect as the dead guard it replaces.
  async function capturingLog<T>(
    fn: () => Promise<T>,
  ): Promise<{ result: T; logged: string }> {
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      return { result: await fn(), logged: chunks.join("") };
    } finally {
      process.stderr.write = origWrite;
    }
  }

  function lastSummaryBody(calls: RecordedCall[]): string {
    const bodies = summaryStdins(calls);
    return bodies[bodies.length - 1] ?? "";
  }

  test("the summary vanished mid-run: the findings post, the framing does not", async () => {
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript(HEAD));
    const { result: outcome, logged } = await capturingLog(() =>
      postInlineIfEligible(prPostInput(spawnFn)),
    );

    // The whole point of the asymmetry: a review that cost $2.49-$6.34 is
    // published, not thrown away over a framing that went stale.
    expect(outcome).not.toBeNull();
    expect(outcome?.reviewFindingCount).toBe(1);
    expect(outcome?.droppedFindingIds).toEqual([]);

    const body = lastSummaryBody(calls);
    // All three re-review surfaces, gone. NOT asserted via "Δ since": with
    // no summary on the PR `previousHeadSha` is undefined either way, so the
    // delta line reads a bare "Δ:" even on the defect — an assertion that
    // would pass against the bug and prove nothing.
    expect(body).not.toContain("Still live:");
    expect(body).not.toContain("<!-- crysk-state ");
    expect(body).not.toContain("unconfirmed");
    expect(body).not.toContain("carried");
    expect(body).not.toContain("R001");
    // And what it renders instead is exactly the first-review shape, which is
    // what this run now IS: the review it was a re-review OF is not there.
    expect(body).toContain("Δ: 0 resolved · 1 new · 0 persist");
    // post.json must describe the comment that was published, not the one the
    // stale block said it would be.
    expect(outcome?.delta).toEqual({ resolved: 0, new: 1, persist: 0 });

    // Loud. An operator who expected a delta must be able to read WHY off the
    // log rather than suspect the re-review silently broke.
    expect(logged).toContain(
      "the Crysk summary comment this re-review was computed against is gone",
    );
    expect(logged).toContain("drops the re-review framing");
    expect(logged).toContain("review --pr 42 --post");
  });

  test("`post --from` meets the same state and still refuses — the asymmetry is deliberate", async () => {
    // The regression guard on the split. `runPostCommand`'s own coverage sits
    // in the F008 suite above (live and --dry-run); this pins it at the seam,
    // one flag away from the degrade path, so the two answers stay visibly
    // different rather than drifting into one.
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript(HEAD));
    const { sessionFailed, skippedReason, ...postInput } = prPostInput(spawnFn);
    expect(sessionFailed).toBe(false);
    expect(skippedReason).toBe("unreachable");
    await expect(
      postInlineFindings({
        ...postInput,
        refuseOnVanishedPriorSummary: true,
      }),
    ).rejects.toThrow(/no longer carries a Crysk summary comment/);
    // Refused before any write, exactly as `post --from` always has.
    expect(calls.filter((c) => c.argv.includes("--method"))).toHaveLength(0);
  });

  test("the summary is still there: delta, live list and state block untouched", async () => {
    // The control. The degrade must fire on a VANISHED summary and nothing
    // else — a fix that drops the framing whenever a `rereview` block is
    // present would pass the first test and destroy the feature.
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 200,
              user: "pr-hero",
              body: `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`,
              updated_at: "2026-08-20T00:00:00Z",
            },
          ]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
    const { result: outcome, logged } = await capturingLog(() =>
      postInlineIfEligible(prPostInput(spawnFn)),
    );
    expect(outcome).not.toBeNull();
    const body = lastSummaryBody(calls);
    expect(body).toContain(`Δ since \`${OLD_HEAD.slice(0, 8)}\``);
    expect(body).toContain("0 unconfirmed · 1 carried · 0 deferred · 1 new");
    expect(body).toContain("| carried |");
    expect(body).toContain(PRIOR_CLAIM);
    expect(body).toContain(`<!-- crysk-state v=1 head=${HEAD} -->`);
    expect(logged).not.toContain("drops the re-review framing");
  });
});

// ---------------------------------------------------------------------------
// F005 — the verified-gone collapse loop's two gh calls are bounded.
//
// Every LLM step in the pipeline is bounded by `stepTimeoutMs`; these two were
// the only awaits on the `--post` path with no bound at all, so an
// accepted-but-unanswered GitHub request hung `review --pr --post` forever —
// including an unattended `--yes` run from the watcher, where nothing is
// present to notice it. The bound has to degrade to "thread left open": a
// resolve on a thread whose ✅ reply never landed is a silent close, the same
// false `resolved` item 7 exists to never produce.
// ---------------------------------------------------------------------------

describe("postInlineFindings — the collapse loop cannot hang (F005)", () => {
  const PRIOR_CLAIM = "the prior finding, checked and gone at this head";
  const PRIOR_MARKER = findingMarker({
    path: "src/a.ts",
    line: 10,
    headSha: OLD_HEAD,
    claim: PRIOR_CLAIM,
  });

  function rereview(): RereviewProvenance {
    return {
      case: "C",
      last_reviewed_head: OLD_HEAD,
      last_head_source: "summary_marker",
      discovery_range: `${OLD_HEAD}..${HEAD}`,
      discovery_restricted: true,
      discovery_skipped_empty_delta: false,
      prior_findings: 1,
      settled_deterministically: 0,
      verified: 1,
      verification_capped: 0,
      verification_triggers: {
        applied: 0,
        touched: 1,
        overlap: 0,
        verify_all: 0,
      },
      live: [],
      resolved_verified: 1,
      resolved_ids: ["R001"],
      returned: 0,
      re_tiered: 0,
    };
  }

  function priorCommentScript(hangOn: string): ScriptEntry[] {
    return [
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 501,
              user: "pr-hero",
              body: `${PRIOR_MARKER}\n${PRIOR_CLAIM}`,
              path: "src/a.ts",
              line: 10,
              original_line: 10,
              in_reply_to_id: null,
            },
          ]),
        },
      },
      // Ahead of the successful entries so a `hangOn` naming any of them
      // wins the `script.find` — including `owner,name`, the repo lookup
      // resolveReviewThreadForComment makes BEFORE either graphql call. A
      // bound on two of three gh calls still hangs on the third.
      { match: [hangOn], response: { hang: true } },
      {
        match: ["repo", "view", "--json", "owner,name"],
        response: {
          stdout: JSON.stringify({
            owner: { login: "juanmaagd" },
            name: "pr-hero",
          }),
        },
      },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ];
  }

  async function collapseWith(hangOn: string): Promise<{
    logged: string;
    calls: RecordedCall[];
  }> {
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      const { spawnFn, calls } = makeFakeGh(priorCommentScript(hangOn));
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
        rereview: rereview(),
        rereviewPriors: [
          { id: "R001", claim: PRIOR_CLAIM, locs: ["src/a.ts:10"] },
        ],
        ghTimeoutMs: 30,
      });
      return { logged: chunks.join(""), calls };
    } finally {
      process.stderr.write = origWrite;
    }
  }

  test("a hung reply post leaves the thread open and never resolves it", async () => {
    // Without the bound this test does not fail — it never returns.
    const { logged, calls } = await collapseWith("in_reply_to=501");
    expect(logged).toContain("collapse skipped for R001");
    expect(logged).toContain("thread left open");
    expect(logged).toContain("timed out after 30 ms");
    // The resolve must NOT run: closing a thread whose ✅ reply never posted
    // is the false `resolved` the whole verified-gone path forbids.
    expect(
      calls.filter((c) => c.argv.join(" ").includes("reviewThreads")),
    ).toHaveLength(0);
    expect(logged).not.toContain("resolved: review thread for R001");
  });

  test("a hung thread-resolve is reported, not awaited forever", async () => {
    const { logged, calls } = await collapseWith("reviewThreads");
    expect(
      calls.filter((c) => c.argv.join(" ").includes("in_reply_to=501")),
    ).toHaveLength(1);
    expect(logged).toContain("resolve failed for R001");
    expect(logged).toContain("timed out after 30 ms");
    expect(logged).not.toContain("resolved: review thread for R001");
  });

  test("the resolve's inner repo lookup is bounded too", async () => {
    // `resolveReviewThreadForComment` makes THREE gh calls; `ghRepoOwnerName`
    // is the first and used to be the one nobody thought to bound.
    const { logged } = await collapseWith("owner,name");
    expect(logged).toContain("resolve failed for R001");
    expect(logged).toContain("timed out after 30 ms");
    expect(logged).not.toContain("resolved: review thread for R001");
  });

  // Two verified-gone priors, so the run-level notice is observably ONE line
  // where a per-prior line would print twice.
  const PRIOR_CLAIM_2 =
    "the second prior finding, checked and gone at this head";
  const PRIOR_MARKER_2 = findingMarker({
    path: "src/a.ts",
    line: 11,
    headSha: OLD_HEAD,
    claim: PRIOR_CLAIM_2,
  });

  async function collapseTwoWithLookupFailure(failure: string): Promise<{
    logged: string;
    calls: RecordedCall[];
  }> {
    const script: ScriptEntry[] = [
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 501,
              user: "pr-hero",
              body: `${PRIOR_MARKER}\n${PRIOR_CLAIM}`,
              path: "src/a.ts",
              line: 10,
              original_line: 10,
              in_reply_to_id: null,
            },
            {
              id: 502,
              user: "pr-hero",
              body: `${PRIOR_MARKER_2}\n${PRIOR_CLAIM_2}`,
              path: "src/a.ts",
              line: 11,
              original_line: 11,
              in_reply_to_id: null,
            },
          ]),
        },
      },
      { match: ["reviewThreads"], response: { stderr: failure, exitCode: 1 } },
      {
        match: ["repo", "view", "--json", "owner,name"],
        response: {
          stdout: JSON.stringify({
            owner: { login: "juanmaagd" },
            name: "pr-hero",
          }),
        },
      },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ];
    const rereviewTwo: RereviewProvenance = {
      ...rereview(),
      prior_findings: 2,
      verified: 2,
      resolved_verified: 2,
      resolved_ids: ["R001", "R002"],
    };
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      const { spawnFn, calls } = makeFakeGh(script);
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
        rereview: rereviewTwo,
        rereviewPriors: [
          { id: "R001", claim: PRIOR_CLAIM, locs: ["src/a.ts:10"] },
          { id: "R002", claim: PRIOR_CLAIM_2, locs: ["src/a.ts:11"] },
        ],
        ghTimeoutMs: 30,
      });
      return { logged: chunks.join(""), calls };
    } finally {
      process.stderr.write = origWrite;
    }
  }

  test("a token that cannot resolve threads gets one run-level notice, not a line per prior", async () => {
    const { logged, calls } = await collapseTwoWithLookupFailure(
      "gh: Resource not accessible by integration (HTTP 403)",
    );
    const notice =
      "resolve skipped: the workflow token cannot resolve review threads " +
      "(Resource not accessible by integration); the verified-gone replies are posted";
    expect(logged.split(notice)).toHaveLength(2);
    expect(logged).not.toContain("resolve failed for R001");
    expect(logged).not.toContain("resolve failed for R002");
    // The replies still post: the gate and the reply are unaffected.
    expect(
      calls.filter((c) => c.argv.join(" ").includes("in_reply_to=501")),
    ).toHaveLength(1);
    expect(
      calls.filter((c) => c.argv.join(" ").includes("in_reply_to=502")),
    ).toHaveLength(1);
  });

  test("any other resolve failure keeps the per-prior line", async () => {
    const { logged } = await collapseTwoWithLookupFailure(
      "gh: Could not resolve to a PullRequest (HTTP 404)",
    );
    expect(logged).toContain("resolve failed for R001");
    expect(logged).toContain("resolve failed for R002");
    expect(logged).not.toContain("the workflow token cannot resolve");
  });
});

// #562: a resolve the workflow token was refused is recorded for the platform, which
// resolves the thread with the App's installation. Only the refused ids are recorded, and
// only for findings whose verified-gone reply posted.
describe("postInlineFindings — refused thread resolves are recorded (#562)", () => {
  const REFUSED = "gh: Resource not accessible by integration (HTTP 403)";
  const priors = [501, 502, 503].map((id, i) => {
    const claim = `prior finding ${i + 1}, checked and gone at this head`;
    return {
      id,
      priorId: `R00${i + 1}`,
      claim,
      line: 10 + i,
      marker: findingMarker({
        path: "src/a.ts",
        line: 10 + i,
        headSha: OLD_HEAD,
        claim,
      }),
    };
  });

  let root: string;
  let outcomeDir: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "crysk-resolve-threads-"));
    outcomeDir = path.join(root, "outcome");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function threadList(resolved: readonly number[] = []): ScriptEntry {
    return {
      match: ["reviewThreads"],
      response: {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: priors.map((p) => ({
                    id: `T${p.id}`,
                    isResolved: resolved.includes(p.id),
                    comments: { nodes: [{ fullDatabaseId: p.id }] },
                  })),
                },
              },
            },
          },
        }),
      },
    };
  }

  async function collapseThree(threadScript: ScriptEntry[]): Promise<{
    logged: string;
    recorded: unknown;
  }> {
    const script: ScriptEntry[] = [
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson(
            priors.map((p) => ({
              id: p.id,
              user: "pr-hero",
              body: `${p.marker}\n${p.claim}`,
              path: "src/a.ts",
              line: p.line,
              original_line: p.line,
              in_reply_to_id: null,
            })),
          ),
        },
      },
      ...threadScript,
      {
        match: ["repo", "view", "--json", "owner,name"],
        response: {
          stdout: JSON.stringify({
            owner: { login: "juanmaagd" },
            name: "pr-hero",
          }),
        },
      },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ];
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stderr.write;
    try {
      const { spawnFn } = makeFakeGh(script);
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
        rereview: {
          case: "C",
          last_reviewed_head: OLD_HEAD,
          last_head_source: "summary_marker",
          discovery_range: `${OLD_HEAD}..${HEAD}`,
          discovery_restricted: true,
          discovery_skipped_empty_delta: false,
          prior_findings: 3,
          settled_deterministically: 0,
          verified: 3,
          verification_capped: 0,
          verification_triggers: {
            applied: 0,
            touched: 3,
            overlap: 0,
            verify_all: 0,
          },
          live: [],
          resolved_verified: 3,
          resolved_ids: priors.map((p) => p.priorId),
          returned: 0,
          re_tiered: 0,
        },
        rereviewPriors: priors.map((p) => ({
          id: p.priorId,
          claim: p.claim,
          locs: [`src/a.ts:${p.line}`],
        })),
        ghTimeoutMs: 1000,
        env: { CRYSK_OUTCOME_DIR: outcomeDir },
      });
    } finally {
      process.stderr.write = origWrite;
    }
    const file = path.join(outcomeDir, RESOLVE_THREADS_FILE);
    return {
      logged: chunks.join(""),
      recorded: existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : undefined,
    };
  }

  test("every refused resolve is recorded, and the run-level notice is unchanged", async () => {
    const { logged, recorded } = await collapseThree([
      { match: ["reviewThreads"], response: { stderr: REFUSED, exitCode: 1 } },
    ]);
    expect(recorded).toEqual([501, 502, 503]);
    const notice =
      "resolve skipped: the workflow token cannot resolve review threads " +
      "(Resource not accessible by integration); the verified-gone replies are posted";
    expect(logged.split(notice)).toHaveLength(2);
  });

  test("a finding whose verified-gone reply did not post is not recorded", async () => {
    const { recorded } = await collapseThree([
      {
        match: ["in_reply_to=502"],
        response: { stderr: "gh: Server Error (HTTP 500)", exitCode: 1 },
      },
      { match: ["reviewThreads"], response: { stderr: REFUSED, exitCode: 1 } },
    ]);
    expect(recorded).toEqual([501, 503]);
  });

  test("only the refused mutation is recorded: resolved and already-resolved threads are not", async () => {
    const { recorded } = await collapseThree([
      {
        match: ["resolveReviewThread", "id=T501"],
        response: { stderr: REFUSED, exitCode: 1 },
      },
      threadList([503]),
    ]);
    expect(recorded).toEqual([501]);
  });

  test("nothing is recorded when every thread resolved", async () => {
    const { recorded } = await collapseThree([threadList()]);
    expect(recorded).toBeUndefined();
  });

  test("any other resolve failure is not recorded", async () => {
    const { recorded } = await collapseThree([
      {
        match: ["reviewThreads"],
        response: {
          stderr: "gh: Could not resolve to a PullRequest (HTTP 404)",
          exitCode: 1,
        },
      },
    ]);
    expect(recorded).toBeUndefined();
  });
});

// A re-review PATCHes the summary in place, and GitHub neither notifies on an
// edit nor moves the comment down the timeline. A clean re-review used to
// leave the PR looking untouched, so a reader could not tell "ran and found
// nothing" from "never ran". The closing comment is the visible receipt.
describe("postInlineFindings — re-review closing comment", () => {
  const priorSummary = `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`;

  function closingPosts(calls: RecordedCall[]): RecordedCall[] {
    return calls.filter(
      (c) =>
        c.argv.join(" ").includes("issues/42/comments") &&
        c.argv.includes("POST") &&
        c.stdin?.startsWith(PR_REREVIEW_CLOSED_MARKER_PREFIX),
    );
  }

  function rereviewScript(
    extra: ScriptEntry[] = [],
  ): ReturnType<typeof makeFakeGh> {
    return makeFakeGh([
      ...extra,
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);
  }

  test("a re-review whose only finding is below post_min_severity does not claim kept findings", async () => {
    const { spawnFn, calls } = rereviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 10,
            severity: "SUGGESTION",
            tier: "advisory",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      postMinSeverity: "warning",
    });
    const body = closingPosts(calls)[0]?.stdin ?? "";
    expect(body).not.toContain("findings already on the PR were kept");
    expect(body).toContain("1 finding below `post_min_severity`");
  });

  test("a clean re-review posts one closing comment after the summary PATCH", async () => {
    const { spawnFn, calls } = rereviewScript();
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: "https://github.com/o/r",
      spawnFn,
    });
    const closing = closingPosts(calls);
    expect(closing.length).toBe(1);
    const body = closing[0]?.stdin ?? "";
    expect(body.startsWith(`<!-- crysk-rereview-closed head=${HEAD} -->`)).toBe(
      true,
    );
    expect(body).toContain("Crysk re-review complete");
    expect(body).toContain(`\`${HEAD.slice(0, 8)}\``);
    expect(body).toContain("No findings in this pass.");
    expect(body).toContain(`Δ since \`${OLD_HEAD.slice(0, 8)}\``);
    expect(body).toContain(
      "[view summary](https://github.com/o/r/pull/42#issuecomment-1)\n",
    );
    // Posted LAST: after the summary PATCH, so it closes the run.
    const patchIndex = calls.findIndex(
      (c) =>
        c.argv.includes("PATCH") && c.stdin?.startsWith("<!-- crysk-report "),
    );
    const closingIndex = calls.indexOf(closing[0] as RecordedCall);
    expect(patchIndex).toBeGreaterThanOrEqual(0);
    expect(closingIndex).toBeGreaterThan(patchIndex);
    expect(outcome.closingCommentId).toBeGreaterThan(0);
    expect(outcome.summary.action).toBe("updated");
  });

  // A finding in a file the PR does not touch only lands in the summary, and
  // an edit notifies nobody, so the closing comment still has to announce it.
  test("a re-review whose new findings only reach the summary names how many were posted", async () => {
    const { spawnFn, calls } = rereviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/b.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const body = closingPosts(calls)[0]?.stdin ?? "";
    expect(body).toContain("1 new finding(s) posted in this pass.");
    expect(body).toContain("The summary comment above was updated.");
  });

  // The review comments this pass posted already notify, so a closing comment
  // on top of them is noise.
  test("a re-review that posts a review comment posts no closing comment", async () => {
    const { spawnFn, calls } = rereviewScript();
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(closingPosts(calls)).toHaveLength(0);
    expect(outcome.closingCommentId).toBeUndefined();
  });

  test("a partial re-review keeps its closing comment even when it posted a review comment", async () => {
    const { spawnFn, calls } = rereviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
        run_status: "partial",
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(closingPosts(calls)).toHaveLength(1);
  });

  // Only one closing comment stays visible: each new one hides the previous.
  describe("the previous closing comment", () => {
    const PRIOR_CLOSING = `<!-- crysk-rereview-closed head=${OLD_HEAD} -->\n### ✅ Crysk re-review complete`;
    const script = (extra: ScriptEntry[] = []) =>
      makeFakeGh([
        ...extra,
        { match: ["issues/comments/7"], response: { stdout: "IC_node7\n" } },
        {
          match: ["graphql", "minimizeComment"],
          response: { stdout: "{}" },
        },
        headRefOidScript(HEAD),
        {
          match: ["issues/42/comments", "--paginate"],
          response: {
            stdout: ndjson([
              { id: 1, user: "pr-hero", body: priorSummary },
              { id: 7, user: "pr-hero", body: PRIOR_CLOSING },
            ]),
          },
        },
        {
          match: ["pulls/42/comments", "--paginate"],
          response: { stdout: "" },
        },
      ]);
    const minimizes = (calls: RecordedCall[]) =>
      calls.filter((c) => c.argv.join(" ").includes("minimizeComment"));

    test("is hidden as outdated after the new one posts", async () => {
      const { spawnFn, calls } = script();
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
      });
      const hidden = minimizes(calls);
      expect(hidden).toHaveLength(1);
      const argv = hidden[0]?.argv.join(" ") ?? "";
      expect(argv).toContain("id=IC_node7");
      expect(argv).toContain("OUTDATED");
      const closing = closingPosts(calls)[0] as RecordedCall;
      expect(calls.indexOf(hidden[0] as RecordedCall)).toBeGreaterThan(
        calls.indexOf(closing),
      );
    });

    test("is hidden when this pass posts review comments instead of a closing comment", async () => {
      const { spawnFn, calls } = script();
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({
          findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
        }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
      });
      expect(closingPosts(calls)).toHaveLength(0);
      expect(minimizes(calls)).toHaveLength(1);
    });

    // PR #591 R002: hiding the old receipt when the new one did not post
    // would leave the PR with no sign the re-review ran.
    test("is left visible when the new closing comment fails to post", async () => {
      const { spawnFn, calls } = script([
        {
          match: ["--method", "POST", "issues/42/comments"],
          response: { stderr: "HTTP 502", exitCode: 1 },
        },
      ]);
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
      });
      expect(closingPosts(calls)).toHaveLength(1);
      expect(minimizes(calls)).toHaveLength(0);
    });

    test("a failed hide degrades to a log line and keeps the new closing comment", async () => {
      const { spawnFn, calls } = script([
        {
          match: ["graphql", "minimizeComment"],
          response: { stderr: "HTTP 502", exitCode: 1 },
        },
      ]);
      const outcome = await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
      });
      expect(minimizes(calls)).toHaveLength(1);
      expect(outcome.closingCommentId).toBeGreaterThan(0);
      expect(outcome.summary.action).toBe("updated");
    });
  });

  test("a partial re-review says so in the closing comment", async () => {
    const { spawnFn, calls } = rereviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [], run_status: "partial" }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const body = closingPosts(calls)[0]?.stdin ?? "";
    expect(body).toContain("Partial coverage");
    // The heading is what the notification and timeline preview show: a
    // partial pass must never read as a green "complete".
    const heading = body.split("\n")[1] ?? "";
    expect(heading).toContain(
      "### ⚠️ Crysk re-review finished with partial coverage",
    );
    expect(heading).not.toContain("✅");
    expect(body).not.toContain("No findings in this pass.");
  });

  test("a finding that persists on an existing comment is not reported as 'no findings'", async () => {
    const marker = findingMarker({
      path: "src/a.ts",
      line: 10,
      headSha: HEAD,
      claim: "unchanged claim",
    });
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 9,
              user: "pr-hero",
              body: `${marker}\nunchanged claim`,
              path: "src/a.ts",
              line: 10,
              original_line: 10,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 10,
            claim: "unchanged claim",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    const body = closingPosts(calls)[0]?.stdin ?? "";
    expect(body).not.toContain("No findings in this pass.");
    expect(body).toContain(
      "Nothing new was posted in this pass; findings already on the PR were kept.",
    );
  });

  test("a closing POST that never answers is bounded and the run still returns", async () => {
    const { spawnFn } = rereviewScript([
      {
        match: ["--method", "POST", "issues/42/comments"],
        response: { hang: true },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      ghTimeoutMs: 50,
    });
    expect(outcome.closingCommentId).toBeUndefined();
    expect(outcome.summary.action).toBe("updated");
  });

  test("a first review posts no closing comment — the new summary is already visible", async () => {
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(closingPosts(calls).length).toBe(0);
    expect(outcome.closingCommentId).toBeUndefined();
  });

  test("a failed closing POST degrades to a log line, never fails the paid run", async () => {
    const { spawnFn, calls } = rereviewScript([
      {
        match: ["--method", "POST", "issues/42/comments"],
        response: { stderr: "HTTP 502", exitCode: 1 },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(closingPosts(calls).length).toBe(1);
    expect(outcome.closingCommentId).toBeUndefined();
    expect(outcome.summary.action).toBe("updated");
  });
});

// S1, S3, S7 at the post seam. The state block is the only memory the next
// run has, so these read what the summary PATCH actually carries.
describe("postInlineFindings — the state block carries a re-review's fresh findings", () => {
  const PRIOR_SUMMARY = `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`;

  function reviewScript(): ReturnType<typeof makeFakeGh> {
    return makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: PRIOR_SUMMARY }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
  }

  function reviewProvenance(
    live: LiveFinding[],
    over: Partial<RereviewProvenance> = {},
  ): RereviewProvenance {
    return {
      case: "C",
      last_reviewed_head: OLD_HEAD,
      last_head_source: "summary_marker",
      discovery_range: `${OLD_HEAD}..${HEAD}`,
      discovery_restricted: true,
      discovery_skipped_empty_delta: false,
      prior_findings: live.length,
      settled_deterministically: 0,
      verified: 0,
      verification_capped: 0,
      verification_triggers: {
        applied: 0,
        touched: 0,
        overlap: 0,
        verify_all: 0,
      },
      live,
      resolved_verified: 0,
      resolved_ids: [],
      returned: 0,
      re_tiered: 0,
      ...over,
    } as RereviewProvenance;
  }

  function summaryState(calls: RecordedCall[]) {
    const bodies = summaryStdins(calls);
    return parseStateBlock(bodies[bodies.length - 1] ?? "");
  }

  test("a re-review's Δ new count leaves out findings below post_min_severity", async () => {
    const { spawnFn, calls } = reviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({ id: "F001", path: "src/a.ts", line: 10 }),
          finding({
            id: "F002",
            path: "src/a.ts",
            line: 12,
            severity: "SUGGESTION",
            tier: "advisory",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([]),
      rereviewPriors: [],
      postMinSeverity: "warning",
    });
    const bodies = summaryStdins(calls);
    const last = bodies[bodies.length - 1] ?? "";
    expect(last).toContain("· 1 new");
    expect(last).not.toContain("· 2 new");
  });

  test("S1 — review 2's fresh blocking finding is in the state, and review 3 still counts it", async () => {
    const { spawnFn, calls } = reviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 10,
            tier: "blocking",
            severity: "BLOCKER",
            claim: "fresh blocker",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([]),
      rereviewPriors: [],
    });
    const state = summaryState(calls);
    expect(state?.findings.map((f) => [f.tier, f.claim])).toEqual([
      ["blocking", "fresh blocker"],
    ]);

    // Review 3: a same-head forced re-review with no survivors.
    const priors = priorsFromStateFindings(state?.findings ?? []);
    const ctx = {
      case: "C" as const,
      deletedFiles: new Set<string>(),
      renameMap: new Map<string, string>(),
      touched: () => false,
      summaryUpdatedAt: null,
    };
    const assembled = assembleLive({
      settled: priors.map((p) => classifyPrior(p, ctx)),
      priors,
      verifyVerdicts: new Map(),
    });
    expect(unresolvedBlockingCount([], assembled.gateRows)).toBe(1);
  });

  test("S1 — a prior row survives next to a fresh finding, with the prior id kept", async () => {
    const prior = stateFinding({
      id: "R001",
      sev: "CRITICAL",
      tier: "blocking",
      channel: "inline",
      locs: ["src/a.ts:300"],
      claim: "prior still live",
    });
    const { spawnFn, calls } = reviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 10,
            tier: "blocking",
            severity: "BLOCKER",
            claim: "fresh blocker",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([{ ...prior, status: "carried" }]),
      rereviewPriors: [],
    });
    const state = summaryState(calls);
    expect(state?.findings.map((f) => [f.id, f.claim])).toEqual([
      ["R001", "prior still live"],
      ["R002", "fresh blocker"],
    ]);
  });

  // B1 from the verifier: with post_min_severity "blocking" the demoted finding
  // is hidden, so the merge never sees it. The released id must still re-tier.
  for (const [label, postMinSeverity, claim] of [
    ["no posting floor", undefined, "demoted now"],
    [
      "post_min_severity blocking hides it",
      "blocking",
      "blocking on the earlier head",
    ],
  ] as const) {
    test(`a released blocking prior turns advisory in the state, and review 3 no longer counts it (${label})`, async () => {
      const prior = stateFinding({
        id: "R001",
        sev: "CRITICAL",
        tier: "blocking",
        channel: "inline",
        locs: ["src/a.ts:10"],
        claim: "blocking on the earlier head",
      });
      const { spawnFn, calls } = reviewScript();
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({
          findings: [
            finding({
              id: "F001",
              path: "src/a.ts",
              line: 10,
              tier: "advisory",
              severity: "CRITICAL",
              claim: "demoted now",
              materiality: {
                label: "immaterial",
                reason: "needs a pathological input",
              },
            }),
          ],
        }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
        rereview: reviewProvenance([{ ...prior, status: "carried" }], {
          materiality_released_ids: ["R001"],
        }),
        rereviewPriors: [],
        ...(postMinSeverity === undefined ? {} : { postMinSeverity }),
      });
      const state = summaryState(calls);
      expect(state?.findings.map((f) => [f.id, f.tier, f.claim])).toEqual([
        ["R001", "advisory", claim],
      ]);
      expect(state?.hw).toBe(1);

      // Review 3: a same-head forced re-review with no survivors.
      const priors = priorsFromStateFindings(state?.findings ?? []);
      const ctx = {
        case: "C" as const,
        deletedFiles: new Set<string>(),
        renameMap: new Map<string, string>(),
        touched: () => false,
        summaryUpdatedAt: null,
      };
      const assembled = assembleLive({
        settled: priors.map((p) => classifyPrior(p, ctx)),
        priors,
        verifyVerdicts: new Map(),
      });
      expect(unresolvedBlockingCount([], assembled.gateRows)).toBe(0);
    });
  }

  test("S3 — a fresh row's locs use the line the comment was posted at, not findings.json's", async () => {
    const { spawnFn, calls } = reviewScript();
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 500,
            proof_refs: ["src/a.ts:12"],
            tier: "blocking",
            severity: "BLOCKER",
            claim: "moved",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([]),
      rereviewPriors: [],
    });
    expect(summaryState(calls)?.findings[0]?.locs).toEqual(["src/a.ts:12"]);
  });

  test("S7 — the create-first POST and the closing PATCH carry the same state block", async () => {
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 10,
            tier: "blocking",
            severity: "BLOCKER",
            claim: "fresh blocker",
          }),
          finding({
            id: "F002",
            path: "src/a.ts",
            line: 11,
            tier: "advisory",
            severity: "SUGGESTION",
            claim: "advisory near it",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: "https://github.com/o/r",
      spawnFn,
      rereview: reviewProvenance([], { last_head_source: "finding_markers" }),
      rereviewPriors: [],
    });
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBe(2);
    const stateOf = (body: string) =>
      body.slice(body.indexOf("<!-- crysk-state "));
    expect(stateOf(bodies[0] ?? "")).toBe(stateOf(bodies[1] ?? ""));
    expect(stateOf(bodies[1] ?? "")).toContain("fresh blocker");
  });

  // S1 wiring, through the public post path. Each blocking claim renders in
  // the headline, the state block, and the demoted Outside Diff prompt, so six
  // 3000-char claims put the base PATCH near 72k. The limit is GitHub's.
  test("S1 — a 422 demotion whose Outside Diff bodies overflow the limit keeps the PATCH within it and every blocking state row", async () => {
    const GITHUB_LIMIT = 65536;
    const findings = Array.from({ length: 6 }, (_, i) =>
      finding({
        id: `F00${i + 1}`,
        path: "src/a.ts",
        line: 10 + i,
        tier: "blocking",
        severity: "BLOCKER",
        claim: `claim ${i} ${"z".repeat(4500)}`,
      }),
    );
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: PRIOR_SUMMARY }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([]),
      rereviewPriors: [],
    });
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(outcome.outsideDiffCount).toBe(6);
    const patch = summaryStdins(calls).at(-1) ?? "";
    expect(patch.length).toBeLessThanOrEqual(GITHUB_LIMIT);
    const state = parseStateBlock(patch);
    expect(state?.findings).toHaveLength(6);
    expect(state?.findings.every((f) => f.tier === "blocking")).toBe(true);
  });
  // S1 — a demotion that compaction alone can fit must not evict the advisory
  // priors the POST state held. The eight blocking claims put the Outside
  // Diff bodies (and the state rows they also fill, protected) past the cap,
  // so a re-merge sized from the uncompacted PATCH would leave no budget.
  test("S1 — a demotion that compaction alone fits keeps every advisory prior row the POST state held", async () => {
    const GITHUB_LIMIT = 65536;
    const findings = Array.from({ length: 8 }, (_, i) =>
      finding({
        id: `F00${i + 1}`,
        path: "src/a.ts",
        line: 10 + i,
        tier: "blocking",
        severity: "BLOCKER",
        claim: `claim ${i} ${"z".repeat(4000)}`,
      }),
    );
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: PRIOR_SUMMARY }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/reviews"],
        response: {
          stderr: "gh: Unprocessable Entity (HTTP 422)",
          exitCode: 1,
        },
      },
    ]);
    const advisoryPrior = stateFinding({
      id: "R001",
      sev: "WARNING",
      tier: "advisory",
      channel: "inline",
      locs: ["src/b.ts:5"],
      claim: "advisory prior kept",
    });
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenance([{ ...advisoryPrior, status: "carried" }]),
      rereviewPriors: [],
    });
    expect(outcome.reviewOutcome).toBe("demoted");
    const patch = summaryStdins(calls).at(-1) ?? "";
    expect(patch.length).toBeLessThanOrEqual(GITHUB_LIMIT);
    const state = parseStateBlock(patch);
    expect(state?.findings.find((f) => f.id === "R001")?.claim).toBe(
      "advisory prior kept",
    );
    expect(state?.findings.filter((f) => f.tier === "blocking")).toHaveLength(
      8,
    );
  });

  // This run's own findings are never dropped from the state block, so a review with many inline
  // findings passed the limit with nothing left to drop, and GitHub refuses such a summary.
  test("a review with many inline findings fits: advisory claims shorten, every row and every blocking claim stays", async () => {
    const findings = Array.from({ length: 90 }, (_, i) =>
      finding({
        id: `F${String(i + 1).padStart(3, "0")}`,
        path: "src/a.ts",
        line: i + 1,
        tier: i < 10 ? "blocking" : "advisory",
        severity: i < 10 ? "BLOCKER" : "WARNING",
        claim: `claim ${i} ${"z".repeat(670)}`,
      }),
    );
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 100),
      webUrl: undefined,
      spawnFn,
      sleepFn: async () => {},
    });
    const bodies = summaryStdins(calls);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.length).toBeLessThanOrEqual(65536);
      const rows = parseStateBlock(body)?.findings ?? [];
      expect(rows.map((r) => r.c)).toEqual(
        findings.map((f) => claimFingerprint(f.claim)),
      );
      expect(rows.slice(0, 10).map((r) => r.claim)).toEqual(
        findings.slice(0, 10).map((f) => f.claim),
      );
      expect(rows[10]?.claim).toHaveLength(160);
    }
  });

  // The next review reads the block back as its priors. A shortened claim no longer hashes to the
  // fingerprint of its comment, so the stored `c` has to carry the binding through that round trip.
  test("the next review reads the shortened rows back with their ids, fingerprints and comments", async () => {
    const findings = Array.from({ length: 90 }, (_, i) =>
      finding({
        id: `F${String(i + 1).padStart(3, "0")}`,
        path: "src/a.ts",
        // Far enough apart that no finding can take a neighbour's row.
        line: i * 20 + 1,
        tier: "advisory",
        severity: "WARNING",
        claim: `claim ${i} ${"z".repeat(670)}`,
      }),
    );
    const post = async (
      headSha: string,
      live: Finding[],
      script: ScriptEntry[],
      rereview?: RereviewProvenance,
    ) => {
      const { spawnFn, calls } = makeFakeGh(script);
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha,
        doc: { ...doc({ findings: live }), head_sha: headSha },
        diffPatch: diffAddingLines("src/a.ts", 1800),
        webUrl: undefined,
        spawnFn,
        sleepFn: async () => {},
        ...(rereview === undefined ? {} : { rereview, rereviewPriors: [] }),
      });
      return { body: summaryStdins(calls).at(-1) ?? "", calls };
    };
    const first = await post(OLD_HEAD, findings, emptyCommentScript(OLD_HEAD));
    const before = parseStateBlock(first.body)?.findings ?? [];
    expect(before).toHaveLength(90);
    expect(before.every((row) => row.claim.length === 160)).toBe(true);

    const priors = priorsFromStateFindings(before);
    const { live } = assembleLive({
      priors,
      settled: priors.map((prior) => ({
        id: prior.id,
        status: "carried" as const,
        locs: [...prior.locs],
        renamed: false,
      })),
      verifyVerdicts: new Map(),
    });
    const threads = findings.map((f, i) => ({
      id: 700 + i,
      user: "pr-hero",
      body: `${findingMarker({ path: f.path, line: f.line, headSha: OLD_HEAD, claim: f.claim })}\n${f.claim}`,
      path: f.path,
      line: f.line,
      original_line: f.line,
      in_reply_to_id: null,
    }));
    // The second review finds one of them again, word for word.
    const second = await post(
      HEAD,
      findings.slice(40, 41),
      [
        headRefOidScript(HEAD),
        {
          match: ["issues/42/comments", "--paginate"],
          response: {
            stdout: ndjson([{ id: 1, user: "pr-hero", body: first.body }]),
          },
        },
        {
          match: ["pulls/42/comments", "--paginate"],
          response: { stdout: ndjson(threads) },
        },
      ],
      reviewProvenance(live),
    );
    const after = parseStateBlock(second.body)?.findings ?? [];
    expect(after.map((row) => [row.id, row.c])).toEqual(
      before.map((row) => [row.id, row.c]),
    );
    expect(after.filter((_, i) => i !== 40).map((row) => row.claim)).toEqual(
      before.filter((_, i) => i !== 40).map((row) => row.claim),
    );
    // Nothing is posted again, and no thread gets a claim-update reply.
    expect(
      second.calls.filter(
        (call) =>
          /pulls\/42\/(reviews|comments)/.test(call.argv.join(" ")) &&
          !call.argv.includes("--paginate"),
      ),
    ).toEqual([]);
  });

  // GitHub takes the first batch and rejects the rest, so most findings have no comment. Their rows
  // must say so, and keep their text while shortening the others makes the summary fit.
  test.each([
    { total: 70, taken: 60, keptFull: true },
    { total: 90, taken: 0, keptFull: false },
  ])(
    "of $total findings GitHub takes $taken: the rest are outside rows, full text kept: $keptFull",
    async ({ total, taken, keptFull }) => {
      const findings = Array.from({ length: total }, (_, i) =>
        finding({
          id: `F${String(i + 1).padStart(3, "0")}`,
          path: "src/a.ts",
          line: i + 1,
          tier: "advisory",
          severity: "WARNING",
          claim: `claim ${i} ${"z".repeat(670)}`,
        }),
      );
      const rejected = {
        stderr: "gh: Unprocessable Entity (HTTP 422)",
        exitCode: 1,
      };
      const { spawnFn, calls } = makeFakeGh([
        {
          match: ["pulls/42/reviews"],
          responses: [
            ...Array.from({ length: taken / 20 }, () => ({ stdout: "{}" })),
            rejected,
          ],
        },
        ...emptyCommentScript(),
      ]);
      await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings }),
        diffPatch: diffAddingLines("src/a.ts", 100),
        webUrl: undefined,
        spawnFn,
        sleepFn: async () => {},
      });
      const patch = summaryStdins(calls).at(-1) ?? "";
      expect(patch.length).toBeLessThanOrEqual(65536);
      const rows = parseStateBlock(patch)?.findings ?? [];
      expect(rows.map((r) => r.channel)).toEqual(
        findings.map((_, i) => (i < taken ? "inline" : "outside")),
      );
      expect(
        rows.slice(taken).every((r, i) => {
          const full = findings[taken + i]?.claim;
          return (r.claim === full) === keptFull;
        }),
      ).toBe(true);
    },
  );

  // Every finding is inline, so there is nothing to compact: the links of the PATCH take the body over
  // the limit. Advisory claims shorten first, and only when that is not enough are advisory priors
  // dropped. The finding state handed to the caller must be the one that was written.
  test.each([
    { priors: 150, claim: 100, dropped: true },
    { priors: 50, claim: 410, dropped: false },
  ])(
    "links take the PATCH over the limit: $priors priors with $claim-character claims, rows dropped: $dropped",
    async ({ priors, claim: claimLength, dropped }) => {
      const findings = Array.from({ length: 70 }, (_, i) =>
        finding({
          id: `F${String(i + 1).padStart(3, "0")}`,
          path: "src/a.ts",
          line: i + 1,
          tier: "advisory",
          severity: "WARNING",
          claim: `claim ${i} ${"z".repeat(100)}`,
        }),
      );
      const live = Array.from({ length: priors }, (_, i) => ({
        ...stateFinding({
          id: `R${String(i + 1).padStart(3, "0")}`,
          sev: "WARNING",
          tier: "advisory",
          channel: "inline",
          locs: [`src/b.ts:${(i + 1) * 20}`],
          claim: `prior ${i} ${"y".repeat(claimLength)}`,
        }),
        status: "carried" as const,
      }));
      const rows = findings.map((f, i) => ({
        id: 700 + i,
        user: "pr-hero",
        body: `${findingMarker({ path: f.path, line: f.line, headSha: HEAD, claim: f.claim })}\n${f.claim}`,
        path: f.path,
        line: f.line,
        original_line: f.line,
        in_reply_to_id: null,
      }));
      const { spawnFn, calls } = makeFakeGh([
        headRefOidScript(HEAD),
        {
          match: ["issues/42/comments", "--paginate"],
          response: {
            stdout: ndjson([
              {
                id: 1,
                user: "pr-hero",
                body: `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`,
              },
            ]),
          },
        },
        {
          match: ["pulls/42/comments", "--paginate"],
          responses: [{ stdout: "" }, { stdout: ndjson(rows) }],
        },
      ]);
      const outcome = await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings }),
        diffPatch: diffAddingLines("src/a.ts", 100),
        webUrl: "https://github.com/an-organization/a-repository",
        spawnFn,
        sleepFn: async () => {},
        rereview: reviewProvenance(live),
        rereviewPriors: [],
      });
      expect(outcome.outsideDiffCount).toBe(0);
      const patch = summaryStdins(calls).at(-1) ?? "";
      expect(patch).toContain("#discussion_r769");
      expect(patch.length).toBeLessThanOrEqual(65536);
      const written = parseStateBlock(patch)?.findings.map((f) => f.id) ?? [];
      expect(written.length < findings.length + live.length).toBe(dropped);
      expect(outcome.findingState?.open.map((row) => row.id)).toEqual(written);
    },
  );
});

// The summary's own counter, end to end: postInlineFindings writes it into the
// summary body, and a later run reads it back. A comment-triggered (forced)
// post must leave it where it was; an automatic post must still add one.
// The agent's skill loads the playbook of the engine that wrote the summary
// (`crysk status` reads this version), so every posted summary carries it.
describe("postInlineFindings — the engine version in the summary", () => {
  async function postedAdmission(
    engine: FindingsDocument["engine"],
    env?: Readonly<Record<string, string | undefined>>,
  ) {
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
        ...(engine === undefined ? {} : { engine }),
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      ...(env === undefined ? {} : { env }),
    });
    const bodies = summaryStdins(calls);
    expect(bodies.length).toBeGreaterThan(0);
    return bodies.map((body) => parseCiAdmissionBlock(body));
  }

  test("stamps the engine version on every summary body", async () => {
    const blocks = await postedAdmission({ name: "crysk", version: "0.10.0" });
    for (const block of blocks) expect(block?.engine).toBe("0.10.0");
  });

  test("writes no version when the document names no engine", async () => {
    const blocks = await postedAdmission(undefined);
    for (const block of blocks) {
      expect(block).not.toBeNull();
      expect(block?.engine).toBeUndefined();
    }
  });

  test("stamps the platform's loop policy on every summary body", async () => {
    const blocks = await postedAdmission(undefined, {
      CRYSK_PLATFORM_LOOP_POLICY:
        '{"override_allowed":true,"agent_override":"auto","agent_force_review":"auto","forced_review_limit":3}',
    });
    for (const block of blocks) {
      expect(block?.policy).toEqual({
        overrideAllowed: true,
        agentOverride: "auto",
        agentForceReview: "auto",
        forcedReviewLimit: 3,
      });
    }
  });

  test("stamps no policy without one", async () => {
    const blocks = await postedAdmission(undefined, {});
    for (const block of blocks) {
      expect(block).not.toBeNull();
      expect(block?.policy).toBeUndefined();
    }
  });
});

describe("postInlineFindings — the summary counter and a forced run", () => {
  async function postFirstReview(force: boolean | undefined) {
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      ...(force === undefined ? {} : { force }),
    });
    const bodies = summaryStdins(calls);
    return parseCiAdmissionBlock(bodies[bodies.length - 1] ?? "")?.reviews;
  }

  test("an automatic first review writes one review, as before", async () => {
    expect(await postFirstReview(undefined)).toBe(1);
    expect(await postFirstReview(false)).toBe(1);
  });

  test("a forced first review writes zero automatic reviews", async () => {
    expect(await postFirstReview(true)).toBe(0);
  });
});

// Blocker: a forced run's count of 0 must survive the MERGED render path (a
// re-review, which writes the state block). The state block omits 0, so the
// admission block has to carry it, or the next read counts the summary as one.
describe("postInlineFindings — a forced zero survives a merged re-review render", () => {
  const FIRST_HEAD = OLD_HEAD;

  function reviewProvenanceFor(): RereviewProvenance {
    return {
      case: "C",
      last_reviewed_head: FIRST_HEAD,
      last_head_source: "summary_marker",
      discovery_range: `${FIRST_HEAD}..${HEAD}`,
      discovery_restricted: true,
      discovery_skipped_empty_delta: false,
      prior_findings: 0,
      settled_deterministically: 0,
      verified: 0,
      verification_capped: 0,
      verification_triggers: {
        applied: 0,
        touched: 0,
        overlap: 0,
        verify_all: 0,
      },
      live: [],
      resolved_verified: 0,
      resolved_ids: [],
      returned: 0,
      re_tiered: 0,
    } as RereviewProvenance;
  }

  // Posts one review on HEAD (the second head) over a prior summary body, and
  // returns the body that run wrote.
  async function reReview(
    priorSummary: string,
    force: boolean,
  ): Promise<string> {
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: priorSummary }]),
        },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      rereview: reviewProvenanceFor(),
      rereviewPriors: [],
      force,
    });
    const bodies = summaryStdins(calls);
    return bodies[bodies.length - 1] ?? "";
  }

  async function firstReviewBody(force: boolean): Promise<string> {
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(FIRST_HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: FIRST_HEAD,
      doc: doc({
        head_sha: FIRST_HEAD,
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10 })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      force,
    });
    const bodies = summaryStdins(calls);
    return bodies[bodies.length - 1] ?? "";
  }

  function countAfter(body: string): number {
    return stateReviewCount(
      parseStateBlock(body),
      true,
      parseCiAdmissionBlock(body),
    );
  }

  test("forced first review (0) then forced re-review through the merged path: still 0", async () => {
    const first = await firstReviewBody(true);
    expect(countAfter(first)).toBe(0);
    const second = await reReview(first, true);
    // The merged path really ran: it wrote a state block.
    expect(second).toContain("<!-- crysk-state ");
    expect(countAfter(second)).toBe(0);
  });

  test("automatic re-review after a forced zero: counts 1", async () => {
    const first = await firstReviewBody(true);
    const second = await reReview(first, false);
    expect(second).toContain("<!-- crysk-state ");
    expect(countAfter(second)).toBe(1);
  });
});

describe("postInlineFindings — a finding outside the diff lines but in a diff file posts file-level", () => {
  const WEB = "https://github.com/acme/app";
  const fileLevelPosts = (calls: RecordedCall[]) =>
    calls.filter((c) => c.argv.join(" ").includes("subject_type=file"));
  const summaryPatch = (calls: RecordedCall[]) =>
    calls.findLast(
      (c) =>
        c.argv.join(" ").includes("PATCH") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    )?.stdin ?? "";
  const script = (extra: ScriptEntry[] = []) =>
    makeFakeGh([
      ...extra,
      {
        match: ["issues/42/comments", "--paginate"],
        // No summary yet: a first review, which writes the state block.
        response: { stdout: "" },
      },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
    ]);

  test("its file is in the diff: one file-level review comment, pinned to the head, and no Outside Diff entry", async () => {
    const { spawnFn, calls } = script();
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 50,
            claim: "a line the diff does not show",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: WEB,
      spawnFn,
    });
    const posts = fileLevelPosts(calls);
    expect(posts).toHaveLength(1);
    const argv = posts[0]?.argv.join(" ") ?? "";
    expect(argv).toContain("pulls/42/comments");
    expect(argv).toContain(`commit_id=${HEAD}`);
    expect(argv).toContain("path=src/a.ts");
    expect(posts[0]?.stdin).toStartWith("<!-- crysk-finding ");
    expect(posts[0]?.stdin).toContain("line=50");
    expect(posts[0]?.stdin).toContain("a line the diff does not show");
    expect(outcome.outsideDiffCount).toBe(0);
    expect(outcome.droppedFindingIds).toEqual([]);
    const body = summaryPatch(calls);
    expect(body).not.toContain("### Comments Outside Diff");
    expect(body).toMatch(
      /\]\(https:\/\/github\.com\/acme\/app\/pull\/42#discussion_r\d+\)/,
    );
    expect(body).toContain('"channel":"inline"');
    expect(body).not.toContain('"channel":"outside"');
  });

  test("a failed file-level POST demotes the finding to the summary, never drops it", async () => {
    const { spawnFn, calls } = script([
      {
        match: ["subject_type=file"],
        response: { exitCode: 1, stderr: "HTTP 422" },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/a.ts",
            line: 50,
            claim: "a line the diff does not show",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: WEB,
      spawnFn,
    });
    expect(fileLevelPosts(calls)).toHaveLength(1);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(outcome.droppedFindingIds).toEqual([]);
    const body = summaryPatch(calls);
    expect(body).toContain("### Comments Outside Diff (1)");
    expect(body).toContain("a line the diff does not show");
  });

  test("its file is not in the diff: no file-level POST, the finding stays in the summary", async () => {
    const { spawnFn, calls } = script();
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [
          finding({
            id: "F001",
            path: "src/never.ts",
            line: 3,
            claim: "a file the PR never touched",
          }),
        ],
      }),
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: WEB,
      spawnFn,
    });
    expect(fileLevelPosts(calls)).toHaveLength(0);
    expect(outcome.outsideDiffCount).toBe(1);
    const body = summaryPatch(calls);
    expect(body).toContain("### Comments Outside Diff (1)");
    expect(body).toContain('"channel":"outside"');
  });
});

// S2 (odd/tasks/marker-trust.md): the summary links a fresh finding only to a trusted author's comment.
describe("postInlineFindings — the summary's links skip a comment someone else posted", () => {
  test("a forged comment with the fresh finding's marker is not linked", async () => {
    const WEB = "https://github.com/acme/app";
    const F = finding({ id: "F001", path: "src/a.ts", line: 10 });
    const marker = findingMarker({
      path: F.path,
      line: F.line,
      headSha: HEAD,
      claim: F.claim,
    });
    const row = (id: number, user: string) => ({
      id,
      user,
      body: `${marker}\nclaim`,
      path: "src/a.ts",
      line: 10,
      original_line: 10,
      in_reply_to_id: null,
    });
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        // The plan's read sees nothing; the read after the review posted lists the forged
        // comment first, where an unfiltered first match would take it.
        responses: [
          { stdout: "" },
          { stdout: ndjson([row(66, "mallory"), row(55, "pr-hero")]) },
        ],
      },
      { match: ["pulls/42/reviews"], response: { stdout: "" } },
    ]);
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [F] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: WEB,
      spawnFn,
    });
    const patch = calls.findLast(
      (c) =>
        c.argv.join(" ").includes("PATCH") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    );
    expect(patch?.stdin).toContain(`${WEB}/pull/42#discussion_r55`);
    expect(patch?.stdin).not.toContain("discussion_r66");
  });
});

describe("postInlineFindings — a failed file-level POST is re-read before it is demoted", () => {
  const WEB = "https://github.com/acme/app";
  const F = finding({
    id: "F001",
    path: "src/a.ts",
    line: 50,
    claim: "a line the diff does not show",
  });
  const summaryPatch = (calls: RecordedCall[]) =>
    calls.findLast(
      (c) =>
        c.argv.join(" ").includes("PATCH") &&
        c.stdin?.startsWith("<!-- crysk-report "),
    )?.stdin ?? "";
  const run = (landed: unknown[]) =>
    makeFakeGh([
      {
        match: ["subject_type=file"],
        response: { exitCode: 1, stderr: "HTTP 504: gateway timeout" },
      },
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        // The plan's read sees nothing; the re-read after the failed POST sees
        // whatever landed.
        responses: [{ stdout: "" }, { stdout: ndjson(landed) }],
      },
    ]);

  test("the comment landed despite the error: no summary entry, the table links to it", async () => {
    const marker = findingMarker({
      path: F.path,
      line: F.line,
      headSha: HEAD,
      claim: F.claim,
    });
    const { spawnFn, calls } = run([
      {
        id: 777,
        user: "pr-hero",
        body: `${marker}\nclaim`,
        path: "src/a.ts",
        line: null,
        original_line: null,
        in_reply_to_id: null,
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [F] }),
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: WEB,
      spawnFn,
    });
    expect(outcome.outsideDiffCount).toBe(0);
    const body = summaryPatch(calls);
    expect(body).not.toContain("### Comments Outside Diff");
    expect(body).toContain(`${WEB}/pull/42#discussion_r777`);
  });

  // S2 (odd/tasks/marker-trust.md): the re-read binds only a trusted author's comment.
  test("a comment someone else posted with the same marker is not taken for the landed one", async () => {
    const marker = findingMarker({
      path: F.path,
      line: F.line,
      headSha: HEAD,
      claim: F.claim,
    });
    const { spawnFn, calls } = run([
      {
        id: 666,
        user: "mallory",
        body: `${marker}\nclaim`,
        path: "src/a.ts",
        line: null,
        original_line: null,
        in_reply_to_id: null,
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [F] }),
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: WEB,
      spawnFn,
    });
    expect(outcome.outsideDiffCount).toBe(1);
    expect(summaryPatch(calls)).not.toContain("discussion_r666");
  });

  test("the comment did not land: the summary lists it and the log says why", async () => {
    const { spawnFn, calls } = run([]);
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stderr.write;
    let outcome: Awaited<ReturnType<typeof postInlineFindings>>;
    try {
      outcome = await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [F] }),
        diffPatch: diffAddingLines("src/a.ts", 5),
        webUrl: WEB,
        spawnFn,
      });
    } finally {
      process.stderr.write = origWrite;
    }
    expect(outcome.outsideDiffCount).toBe(1);
    expect(summaryPatch(calls)).toContain("### Comments Outside Diff (1)");
    expect(chunks.join("")).toContain(
      "file-level comment for src/a.ts:50 did not post (HTTP 504: gateway timeout) — listed in the summary instead",
    );
  });
});

// GitHub gives a file-level comment no line (line and original_line both
// null), so a later head that moves the finding must not repost it (#590 R001).
describe("postInlineFindings — a file-level comment survives line drift", () => {
  const CLAIM = "a line the diff does not show";
  const fileLevelPosts = (calls: RecordedCall[]) =>
    calls.filter((c) => c.argv.join(" ").includes("subject_type=file"));
  const run = (prior: { line: number | null; original_line: number | null }) =>
    makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 1,
              user: "pr-hero",
              body: `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`,
            },
          ]),
        },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 900,
              user: "pr-hero",
              body: `${findingMarker({ path: "src/a.ts", line: 10, headSha: OLD_HEAD, claim: CLAIM })}\nclaim`,
              path: "src/a.ts",
              ...prior,
              in_reply_to_id: null,
            },
          ]),
        },
      },
    ]);
  const drifted = doc({
    findings: [
      finding({ id: "F001", path: "src/a.ts", line: 50, claim: CLAIM }),
    ],
  });

  test("the same claim 40 lines away keeps its file-level comment", async () => {
    const { spawnFn, calls } = run({ line: null, original_line: null });
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: drifted,
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(fileLevelPosts(calls)).toHaveLength(0);
  });

  test("an outdated inline comment (it keeps original_line) is not treated as file-level", async () => {
    const { spawnFn, calls } = run({ line: null, original_line: 10 });
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: drifted,
      diffPatch: diffAddingLines("src/a.ts", 5),
      webUrl: undefined,
      spawnFn,
    });
    expect(fileLevelPosts(calls)).toHaveLength(1);
  });
});

// A re-review can keep an existing thread for a finding whose claim changed:
// the comment then shows the earlier text. A reply in the thread carries the
// new claim, so a reader (or an agent) sees what this review actually found.
describe("postInlineFindings — a kept thread whose claim changed gets the new claim", () => {
  const OLD_CLAIM = "the value is stored in seconds";
  const NEW_CLAIM = "a different defect on the same line";
  const claimReplies = (calls: RecordedCall[]) =>
    calls.filter(
      (c) =>
        c.argv.includes("in_reply_to=900") &&
        c.stdin?.startsWith("<!-- crysk-claim-update "),
    );
  const run = (extraReplies: unknown[] = [], first: ScriptEntry[] = []) =>
    makeFakeGh([
      ...first,
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 1,
              user: "pr-hero",
              body: `<!-- pr-hero-report head=${OLD_HEAD} -->\n## pr-hero review`,
            },
          ]),
        },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: {
          stdout: ndjson([
            {
              id: 900,
              user: "pr-hero",
              body: `${findingMarker({ path: "src/a.ts", line: 10, headSha: OLD_HEAD, claim: OLD_CLAIM })}\nclaim`,
              path: "src/a.ts",
              line: 10,
              original_line: 10,
              in_reply_to_id: null,
            },
            ...extraReplies,
          ]),
        },
      },
    ]);
  const post = (spawnFn: typeof Bun.spawn, claim: string) =>
    postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({
        findings: [finding({ id: "F001", path: "src/a.ts", line: 10, claim })],
      }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });

  test("a different claim: one reply in the thread with the new claim and the head", async () => {
    const { spawnFn, calls } = run();
    await post(spawnFn, NEW_CLAIM);
    const replies = claimReplies(calls);
    expect(replies).toHaveLength(1);
    const body = replies[0]?.stdin ?? "";
    expect(body).toContain(`head=${HEAD}`);
    expect(body).toContain(NEW_CLAIM);
    expect(body).toContain(`\`${HEAD.slice(0, 8)}\``);
    expect(body).toContain("`src/a.ts:10`");
  });

  // A thread the agent already answered is usually resolved, and GitHub folds
  // it away: the new claim would be hidden from a person reading the PR.
  const repoView: ScriptEntry = {
    match: ["repo", "view", "--json", "owner,name"],
    response: {
      stdout: JSON.stringify({ owner: { login: "acme" }, name: "app" }),
    },
  };
  const threads = (resolved: boolean): ScriptEntry => ({
    match: ["reviewThreads"],
    response: {
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "T900",
                    isResolved: resolved,
                    comments: { nodes: [{ fullDatabaseId: 900 }] },
                  },
                ],
              },
            },
          },
        },
      }),
    },
  });
  const reopens = (calls: RecordedCall[]) =>
    calls.filter((c) => c.argv.join(" ").includes("unresolveReviewThread"));

  test("a resolved thread that gets a claim update is reopened", async () => {
    const { spawnFn, calls } = run([], [repoView, threads(true)]);
    await post(spawnFn, NEW_CLAIM);
    expect(reopens(calls)).toHaveLength(1);
    expect(reopens(calls)[0]?.argv.join(" ")).toContain("id=T900");
  });

  test("an open thread that gets a claim update is left as it is", async () => {
    const { spawnFn, calls } = run([], [repoView, threads(false)]);
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(1);
    expect(reopens(calls)).toHaveLength(0);
  });

  // PR #593 R005: a later run never reopens a thread that already shows the
  // claim: a person may have resolved it on purpose. The reopen happens once,
  // with the reply.
  const updateReply = {
    id: 901,
    user: "pr-hero",
    body: `<!-- crysk-claim-update head=${OLD_HEAD} c=${claimFingerprint(NEW_CLAIM)} -->\nB`,
    in_reply_to_id: 900,
  };
  test("a thread that already shows the claim and was resolved since: left resolved", async () => {
    const { spawnFn, calls } = run([updateReply], [repoView, threads(true)]);
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(0);
    expect(reopens(calls)).toHaveLength(0);
  });

  test("a claim update the agent already answered: the thread is left resolved", async () => {
    const { spawnFn, calls } = run(
      [
        updateReply,
        {
          id: 902,
          user: "dev",
          body: `${triageMarker({ tag: "applied", headSha: HEAD, actor: "agent" })}\n\nfixed`,
          in_reply_to_id: 900,
        },
      ],
      [repoView, threads(true)],
    );
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(0);
    expect(reopens(calls)).toHaveLength(0);
  });

  test("a refused reopen is only logged: the reply stays", async () => {
    const { spawnFn, calls } = run(
      [],
      [
        repoView,
        threads(true),
        {
          match: ["unresolveReviewThread"],
          response: {
            stderr: "Resource not accessible by integration",
            exitCode: 1,
          },
        },
      ],
    );
    const outcome = await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(1);
    expect(outcome.summary.action).toBe("updated");
  });

  test("the same claim: no reply", async () => {
    const { spawnFn, calls } = run();
    await post(spawnFn, OLD_CLAIM);
    expect(claimReplies(calls)).toHaveLength(0);
  });

  test("a reply for this head and claim already in the thread is not posted again", async () => {
    const { spawnFn: first, calls: firstCalls } = run();
    await post(first, NEW_CLAIM);
    const already = claimReplies(firstCalls)[0]?.stdin ?? "";
    const { spawnFn, calls } = run([
      {
        id: 901,
        user: "pr-hero",
        body: already,
        path: "src/a.ts",
        line: 10,
        original_line: 10,
        in_reply_to_id: 900,
      },
    ]);
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(0);
  });

  // PR #592 R004: a later head that still sees the changed claim must not
  // repeat the reply the thread already has.
  test("a reply for this claim from an earlier head is not posted again", async () => {
    const { spawnFn, calls } = run([
      {
        id: 901,
        user: "pr-hero",
        body: `<!-- crysk-claim-update head=${OLD_HEAD} c=${claimFingerprint(NEW_CLAIM)} -->\nold`,
        path: "src/a.ts",
        line: 10,
        original_line: 10,
        in_reply_to_id: 900,
      },
    ]);
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(0);
  });

  // PR #592 R006: what the thread shows is its newest claim update. A claim
  // that comes back to an earlier text still needs a reply, or the thread keeps
  // showing the other one.
  test("a claim back to one an older reply carried, under a newer one: replied again", async () => {
    const { spawnFn, calls } = run([
      {
        id: 901,
        user: "pr-hero",
        body: `<!-- crysk-claim-update head=${OLD_HEAD} c=${claimFingerprint(NEW_CLAIM)} -->\nB`,
        in_reply_to_id: 900,
      },
      {
        id: 902,
        user: "pr-hero",
        body: `<!-- crysk-claim-update head=${OLD_HEAD} c=${claimFingerprint("a third claim")} -->\nC`,
        in_reply_to_id: 900,
      },
    ]);
    await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(1);
  });

  test("a claim back to the first comment's, under a reply for another: replied again", async () => {
    const { spawnFn, calls } = run([
      {
        id: 901,
        user: "pr-hero",
        body: `<!-- crysk-claim-update head=${OLD_HEAD} c=${claimFingerprint(NEW_CLAIM)} -->\nB`,
        in_reply_to_id: 900,
      },
    ]);
    await post(spawnFn, OLD_CLAIM);
    expect(
      calls.filter(
        (c) =>
          c.argv.includes("in_reply_to=900") &&
          c.stdin?.startsWith("<!-- crysk-claim-update "),
      ),
    ).toHaveLength(1);
  });

  test("a failed reply degrades to a log line, never fails the paid run", async () => {
    const { spawnFn, calls } = run(
      [],
      [
        {
          match: ["in_reply_to=900"],
          response: { stderr: "HTTP 502", exitCode: 1 },
        },
      ],
    );
    const outcome = await post(spawnFn, NEW_CLAIM);
    expect(claimReplies(calls)).toHaveLength(1);
    expect(outcome.summary.action).toBe("updated");
  });
});

// #597, #574: a NEW finding near the thread of ANOTHER finding. The poster used
// to hand it that thread on position alone, while every reader (status, triage
// reply, the gate) binds the thread back to its own row, so the new finding was
// left with no comment and no way to answer it. A thread may only carry a
// finding of the row it belongs to. Each case ends where the defect showed: the
// status `crysk status` reads from what the post wrote.
describe("postInlineFindings — a new finding never takes another finding's thread (#597, #574)", () => {
  const CLAIM_A =
    "the cache key ignores the locale, so two locales share one entry";
  const CLAIM_B = "the retry loop never resets its counter between requests";

  function summaryWith(rows: StateFinding[]): string {
    return [
      `<!-- pr-hero-report head=${OLD_HEAD} -->`,
      "## pr-hero review",
      renderStateBlock(OLD_HEAD, rows, 1),
    ].join("\n");
  }

  function provenance(
    live: LiveFinding[],
    resolvedIds: string[] = [],
  ): RereviewProvenance {
    return {
      case: "C",
      last_reviewed_head: OLD_HEAD,
      last_head_source: "summary_marker",
      discovery_range: `${OLD_HEAD}..${HEAD}`,
      discovery_restricted: true,
      discovery_skipped_empty_delta: false,
      prior_findings: live.length,
      settled_deterministically: 0,
      verified: 0,
      verification_capped: 0,
      verification_triggers: {
        applied: 0,
        touched: 0,
        overlap: 0,
        verify_all: 0,
      },
      live,
      resolved_verified: 0,
      resolved_ids: resolvedIds,
      returned: 0,
      re_tiered: 0,
    } as RereviewProvenance;
  }

  // A review comment as GitHub lists it. `line` null with an `original_line` is
  // an outdated comment: the code it sat on is gone.
  function threadComment(options: {
    id: number;
    claim: string;
    markerLine: number;
    liveLine: number | null;
  }) {
    return {
      id: options.id,
      user: "pr-hero",
      body: `${findingMarker({
        path: "src/a.ts",
        line: options.markerLine,
        headSha: OLD_HEAD,
        claim: options.claim,
      })}\n${options.claim}`,
      path: "src/a.ts",
      line: options.liveLine,
      original_line: options.markerLine,
      in_reply_to_id: null,
    };
  }

  function reviewPostComments(
    calls: RecordedCall[],
  ): { path: string; line: number; body: string }[] {
    return calls
      .filter((c) => c.argv.join(" ").includes("pulls/42/reviews"))
      .flatMap((c) => JSON.parse(c.stdin ?? "{}").comments ?? []);
  }

  async function post(options: {
    rows: StateFinding[];
    live: LiveFinding[];
    comments: ReturnType<typeof threadComment>[];
    findings: Finding[];
    // GitHub refuses the review submission: the 422 recovery re-matches.
    reviewRejected?: boolean;
    // Priors this run verified gone: out of the live rows, in the priors.
    verifiedGone?: StateFinding[];
  }) {
    const summaryBody = summaryWith(options.rows);
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 1, user: "pr-hero", body: summaryBody }]),
        },
      },
      {
        match: ["pulls/42/comments", "--paginate"],
        response: { stdout: ndjson(options.comments) },
      },
      {
        match: ["pulls/42/reviews"],
        response:
          options.reviewRejected === true
            ? { stderr: "gh: Unprocessable Entity (HTTP 422)", exitCode: 1 }
            : { stdout: "" },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: options.findings }),
      diffPatch: diffAddingLines("src/a.ts", 200),
      webUrl: undefined,
      spawnFn,
      rereview: provenance(
        options.live,
        (options.verifiedGone ?? []).map((row) => row.id),
      ),
      rereviewPriors: [...options.live, ...(options.verifiedGone ?? [])].map(
        (row) => ({
          id: row.id,
          claim: row.claim,
          locs: row.locs,
        }),
      ),
    });
    const posted =
      options.reviewRejected === true ? [] : reviewPostComments(calls);
    const bodies = summaryStdins(calls);
    const finalSummary = bodies[bodies.length - 1] ?? "";
    // What `crysk status` reads next: the summary this run wrote, the threads
    // that were there, and one new thread per comment this run posted.
    const status = buildPrStatus({
      pr: 42,
      head: HEAD,
      nowMs: Date.parse("2026-12-05T12:00:00Z"),
      statuses: [],
      issueComments: [
        { id: 1, user: CI_ADJUDICATOR_LOGIN, body: finalSummary },
      ],
      reviewComments: [
        ...options.comments.map((c) => ({ ...c, user: CI_ADJUDICATOR_LOGIN })),
        ...posted.map((c, i) => ({
          id: 500 + i,
          user: CI_ADJUDICATOR_LOGIN,
          body: c.body,
          path: c.path,
          line: c.line,
          in_reply_to_id: null,
        })),
      ],
      writers: new Map([[CI_ADJUDICATOR_LOGIN, true]]),
    });
    return {
      outcome,
      posted,
      finalSummary,
      state: parseStateBlock(finalSummary),
      status,
    };
  }

  function rowA(locs: string[]): LiveFinding {
    return {
      ...stateFinding({
        id: "R001",
        sev: "CRITICAL",
        tier: "blocking",
        channel: "inline",
        locs,
        claim: CLAIM_A,
      }),
      status: "carried",
    };
  }

  test("#597: a new blocking finding one line from a live finding's re-anchored thread gets its own thread", async () => {
    // A was posted at 65; GitHub re-anchored its comment to live line 73. B is a
    // different defect at 74: nine lines from A's row, one from A's comment.
    const a = rowA(["src/a.ts:65"]);
    const { posted, state, status } = await post({
      rows: [a],
      live: [a],
      comments: [
        threadComment({ id: 9, claim: CLAIM_A, markerLine: 65, liveLine: 73 }),
      ],
      findings: [
        finding({ id: "F001", path: "src/a.ts", line: 74, claim: CLAIM_B }),
      ],
    });
    expect(posted.map((c) => c.line)).toEqual([74]);
    expect(state?.findings.map((f) => [f.id, f.claim])).toEqual([
      ["R001", CLAIM_A],
      ["R002", CLAIM_B],
    ]);
    const byId = new Map(status.findings.map((f) => [f.id, f.comment_id]));
    expect(byId.get("R001")).toBe(9);
    expect(byId.get("R002")).toBe(500);
  });

  test("#597 on a 422: the re-match keeps the new finding off the other thread, so it lands in Outside Diff", async () => {
    const a = rowA(["src/a.ts:65"]);
    const { outcome, finalSummary } = await post({
      rows: [a],
      live: [a],
      comments: [
        threadComment({ id: 9, claim: CLAIM_A, markerLine: 65, liveLine: 73 }),
      ],
      findings: [
        finding({ id: "F001", path: "src/a.ts", line: 74, claim: CLAIM_B }),
      ],
      reviewRejected: true,
    });
    expect(outcome.reviewOutcome).toBe("demoted");
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(1);
    expect(finalSummary).toContain("`src/a.ts:74`");
  });

  test("#574: a new finding next to an earlier finding's outdated thread, whose finding is gone, gets its own thread", async () => {
    // The comment at 54 belonged to a finding an earlier review verified gone:
    // no row of this run holds it. Two new findings sit at 56.
    const { posted, state, status } = await post({
      rows: [],
      live: [],
      comments: [
        threadComment({
          id: 9,
          claim: CLAIM_A,
          markerLine: 54,
          liveLine: null,
        }),
      ],
      findings: [
        finding({ id: "F001", path: "src/a.ts", line: 56, claim: CLAIM_B }),
        finding({
          id: "F002",
          path: "src/a.ts",
          line: 56,
          claim: "the regex backtracks on a long run of spaces",
        }),
      ],
    });
    expect(posted.map((c) => c.line)).toEqual([56, 56]);
    expect(state?.findings.map((f) => f.id)).toEqual(["R001", "R002"]);
    expect(status.findings.find((f) => f.id === "R001")?.comment_id).toBe(500);
    expect(status.findings.find((f) => f.id === "R002")?.comment_id).toBe(501);
  });

  test("the same defect found again with new wording keeps its thread and posts nothing", async () => {
    const a = rowA(["src/a.ts:65"]);
    const { posted, state, status } = await post({
      rows: [a],
      live: [a],
      comments: [
        threadComment({ id: 9, claim: CLAIM_A, markerLine: 65, liveLine: 65 }),
      ],
      findings: [
        finding({
          id: "F001",
          path: "src/a.ts",
          line: 66,
          claim: "two locales read and write the same cache entry",
        }),
      ],
    });
    expect(posted).toEqual([]);
    expect(state?.findings.map((f) => f.id)).toEqual(["R001"]);
    expect(status.findings.find((f) => f.id === "R001")?.comment_id).toBe(9);
  });

  test("a thread verified gone this run is not handed to a nearby live finding's re-find", async () => {
    // R001 was verified gone; its thread sits at 65. R002 is carried, its row at
    // 68 and its own thread drifted to 73. R002's defect, reworded, is found at
    // 67: it takes R002's row, and the nearest thread is R001's. Bound without
    // the retired rows, R002 would own R001's thread and the re-find would sit
    // on a thread this run answers as verified gone.
    const gone = stateFinding({
      id: "R001",
      sev: "CRITICAL",
      tier: "blocking",
      channel: "inline",
      locs: ["src/a.ts:65"],
      claim: CLAIM_A,
    });
    const carried: LiveFinding = {
      ...stateFinding({
        id: "R002",
        sev: "CRITICAL",
        tier: "blocking",
        channel: "inline",
        locs: ["src/a.ts:68"],
        claim: CLAIM_B,
      }),
      status: "carried",
    };
    const { posted, state, status } = await post({
      rows: [gone, carried],
      live: [carried],
      verifiedGone: [gone],
      comments: [
        threadComment({ id: 9, claim: CLAIM_A, markerLine: 65, liveLine: 65 }),
        threadComment({ id: 10, claim: CLAIM_B, markerLine: 62, liveLine: 73 }),
      ],
      findings: [
        finding({
          id: "F001",
          path: "src/a.ts",
          line: 67,
          claim: "the retry counter carries over from the previous request",
        }),
      ],
    });
    expect(posted.map((c) => c.line)).toEqual([67]);
    expect(state?.findings.map((f) => f.id)).toEqual(["R002"]);
    expect(status.findings.find((f) => f.id === "R002")?.comment_id).toBe(500);
  });

  // The known cost, pinned. State rows follow renames, not line shifts, so a
  // finding whose code moved more than the window from its row does not pair
  // with it: the merge appends a new row (it did before this fix too). Found
  // again with new wording beside its drifted thread, it now gets a thread of
  // its own for that new row, a visible duplicate, where it used to sit on the
  // old thread with a row no reader could bind (comment_id null).
  test("the same defect reworded beside its drifted thread, nine lines from its row, gets a thread for its new row", async () => {
    const a = rowA(["src/a.ts:65"]);
    const { posted, state, status } = await post({
      rows: [a],
      live: [a],
      comments: [
        threadComment({ id: 9, claim: CLAIM_A, markerLine: 65, liveLine: 73 }),
      ],
      findings: [
        finding({
          id: "F001",
          path: "src/a.ts",
          line: 73,
          claim: "two locales read and write the same cache entry",
        }),
      ],
    });
    expect(posted.map((c) => c.line)).toEqual([73]);
    expect(state?.findings.map((f) => f.id)).toEqual(["R001", "R002"]);
    const byId = new Map(status.findings.map((f) => [f.id, f.comment_id]));
    expect(byId.get("R001")).toBe(9);
    expect(byId.get("R002")).toBe(500);
  });

  for (const order of [
    "new finding first",
    "re-found finding first",
  ] as const) {
    test(`a live finding found again keeps its thread next to a new one (${order})`, async () => {
      // A's row spans 65-66 and its comment drifted to 73. The re-found A sits
      // at 70 (it pairs with R001), the new B at 74 (it does not).
      const a = rowA(["src/a.ts:65", "src/a.ts:66"]);
      const refound = finding({
        id: "F001",
        path: "src/a.ts",
        line: 70,
        claim: "two locales read and write the same cache entry",
      });
      const fresh = finding({
        id: "F002",
        path: "src/a.ts",
        line: 74,
        claim: CLAIM_B,
      });
      const { posted, state, status } = await post({
        rows: [a],
        live: [a],
        comments: [
          threadComment({
            id: 9,
            claim: CLAIM_A,
            markerLine: 65,
            liveLine: 73,
          }),
        ],
        findings:
          order === "new finding first" ? [fresh, refound] : [refound, fresh],
      });
      expect(posted.map((c) => c.line)).toEqual([74]);
      expect(state?.findings.map((f) => f.id)).toEqual(["R001", "R002"]);
      const byId = new Map(status.findings.map((f) => [f.id, f.comment_id]));
      expect(byId.get("R001")).toBe(9);
      expect(byId.get("R002")).toBe(500);
    });
  }
});

// C6: the summary create is retried, a link read that fails costs only the links, a demoted batch
// keeps the links of the batches GitHub took, and a large first review fits the comment limit.
describe("postInlineFindings — retries and batches (C6)", () => {
  // F001 is outside the diff's lines, so it has no review comment, and it sits within the matcher's
  // window of F004. Reading the PR back by nearness gave F001 the comment F004 had just got, and
  // F004 was sent a second time.
  test("a 502 that landed posts nothing twice when a neighbour has no comment of its own", async () => {
    const findings = [23, 18, 19, 20].map((line, i) =>
      finding({
        id: `F00${i + 1}`,
        path: "src/a.ts",
        line,
        claim: `adjacent claim ${i}`,
      }),
    );
    const landed = findings.slice(1).map((f, i) => ({
      id: 700 + i,
      user: "pr-hero",
      body: `${findingMarker({ path: f.path, line: f.line, headSha: HEAD, claim: f.claim })}\n${f.claim}`,
      path: f.path,
      line: f.line,
      original_line: f.line,
      in_reply_to_id: null,
    }));
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["pulls/42/comments", "--paginate"],
        responses: [{ stdout: "" }, { stdout: ndjson(landed) }],
      },
      {
        match: ["pulls/42/reviews"],
        response: { stderr: "gh: Server Error (HTTP 502)", exitCode: 1 },
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      sleepFn: async () => {},
    });
    expect(
      calls.filter((c) => c.argv.join(" ").includes("pulls/42/reviews")),
    ).toHaveLength(1);
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.droppedFindingIds).toEqual([]);
  });

  // The read before the first write: one 503 here used to end a paid review with nothing posted.
  test.each(["issues/42/comments", "pulls/42/comments"])(
    "a 503 on the first read of %s is read again, and the review posts",
    async (endpoint) => {
      const empty = emptyCommentScript().filter(
        (entry) => !entry.match.includes(endpoint),
      );
      const { spawnFn, calls } = makeFakeGh([
        {
          match: [endpoint, "--paginate"],
          responses: [
            { stderr: "gh: No server is available (HTTP 503)", exitCode: 1 },
            { stdout: "" },
          ],
        },
        ...empty,
      ]);
      const sleeps: number[] = [];
      const outcome = await postInlineFindings({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: OPERATOR_ROOT,
        pr: 42,
        headSha: HEAD,
        doc: doc({ findings: [] }),
        diffPatch: diffAddingLines("src/a.ts", 20),
        webUrl: undefined,
        spawnFn,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(sleeps).toEqual([10_000]);
      expect(outcome.summary.action).toBe("created");
      expect(summaryStdins(calls)).toHaveLength(2);
    },
  );

  const SUMMARY_UNAVAILABLE: ScriptedResponse = {
    stderr: "gh: Service Unavailable (HTTP 503)",
    exitCode: 1,
  };
  const GITHUB_LIMIT = 65536;

  function summaryCalls(calls: RecordedCall[]): RecordedCall[] {
    return calls.filter(
      (c) =>
        c.argv.includes("POST") &&
        c.argv.join(" ").includes("issues/42/comments"),
    );
  }

  test("a summary create answered 503 without landing is tried again: one summary, posted on the second try", async () => {
    const { spawnFn, calls } = makeFakeGh([
      ...emptyCommentScript(),
      {
        match: ["--method", "POST", "issues/42/comments"],
        responses: [
          SUMMARY_UNAVAILABLE,
          { stdout: JSON.stringify({ id: 555 }) },
        ],
      },
    ]);
    const sleeps: number[] = [];
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(summaryCalls(calls)).toHaveLength(2);
    expect(sleeps).toEqual([10_000]);
    // The summary the second try created is the one the closing PATCH updates.
    const patches = calls.filter((c) => c.argv.includes("PATCH"));
    expect(patches).toHaveLength(1);
    expect(patches[0]?.argv.join(" ")).toContain("issues/comments/555");
  });

  test("a summary create answered 503 after it landed is found by the next try and PATCHed, not posted again", async () => {
    const summaryBody = `<!-- crysk-report head=${HEAD} -->\nsummary`;
    // GitHub stored the summary before it answered 503, so every list after the POST shows it. Until
    // then the lists are empty, and the POST is the only write.
    const before = makeFakeGh([
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      { match: ["pulls/42/comments", "--paginate"], response: { stdout: "" } },
      {
        match: ["--method", "POST", "issues/42/comments"],
        response: SUMMARY_UNAVAILABLE,
      },
      // A PATCH answers with the comment it updated, as GitHub does.
      {
        match: ["issues/comments/555"],
        response: { stdout: JSON.stringify({ id: 555 }) },
      },
    ]);
    const after = makeFakeGh([
      {
        match: ["issues/42/comments", "--paginate"],
        response: {
          stdout: ndjson([{ id: 555, user: "pr-hero", body: summaryBody }]),
        },
      },
    ]);
    let landed = false;
    const spawnFn = ((argv: string[], opts?: unknown) => {
      const joined = argv.join(" ");
      const listing =
        argv.includes("--paginate") && joined.includes("issues/42/comments");
      const fake = landed && listing ? after.spawnFn : before.spawnFn;
      if (argv.includes("POST") && joined.includes("issues/42/comments"))
        landed = true;
      return (fake as unknown as (a: string[], o?: unknown) => unknown)(
        argv,
        opts,
      );
    }) as unknown as typeof Bun.spawn;
    const calls = before.calls;
    const sleeps: number[] = [];
    await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    // One POST in all: the create that landed. The retry PATCHes the summary it found, and the closing
    // PATCH updates the same comment.
    expect(summaryCalls(calls)).toHaveLength(1);
    expect(sleeps).toEqual([10_000]);
    const patches = calls.filter((c) => c.argv.includes("PATCH"));
    expect(patches).toHaveLength(2);
    expect(
      patches.every((c) => c.argv.join(" ").includes("issues/comments/555")),
    ).toBe(true);
  });

  test("a link read that keeps failing after the review posted: the summary is still PATCHed, without links", async () => {
    const finding1 = finding({ id: "F001", path: "src/a.ts", line: 10 });
    const sleeps: number[] = [];
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        // The first read is the plan's; every read after the review POST answers HTTP 500.
        match: ["pulls/42/comments", "--paginate"],
        responses: [
          { stdout: "" },
          { stderr: "gh: Server Error (HTTP 500)", exitCode: 1 },
        ],
      },
      { match: ["pulls/42/reviews"], response: { stdout: "{}" } },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings: [finding1] }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: "https://github.com/o/r",
      spawnFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(outcome.reviewOutcome).toBe("posted");
    expect(sleeps).toEqual([10_000, 30_000]);
    const patches = calls.filter((c) => c.argv.includes("PATCH"));
    expect(patches).toHaveLength(1);
    expect(patches[0]?.stdin ?? "").toContain("crysk-report");
    expect(patches[0]?.stdin ?? "").not.toContain("#discussion_r");
  });

  // Batch 1 (20 findings) lands. Batch 2 (5) is answered 422, so it is demoted. The summary keeps the
  // links of batch 1 and lists batch 2 under Comments Outside Diff. Nothing is dropped.
  test("batch 2 demoted: the summary links batch 1 and lists batch 2 under Comments Outside Diff, nothing dropped", async () => {
    const findings = Array.from({ length: 25 }, (_, i) =>
      finding({
        id: `F${String(i + 1).padStart(3, "0")}`,
        path: "src/a.ts",
        line: 10 + i,
        claim: `claim ${i}`,
      }),
    );
    // What GitHub holds after batch 1: each comment carries its finding's marker, and the id links it.
    const batch1Rows = findings.slice(0, 20).map((f, i) => ({
      id: 1000 + i,
      user: "pr-hero",
      body: `${findingMarker({ path: f.path, line: f.line, headSha: HEAD, claim: f.claim })}\n${f.claim}`,
      path: f.path,
      line: f.line,
      original_line: f.line,
      in_reply_to_id: null,
    }));
    const { spawnFn, calls } = makeFakeGh([
      headRefOidScript(HEAD),
      { match: ["issues/42/comments", "--paginate"], response: { stdout: "" } },
      {
        // Read 1 is the plan's (nothing yet), reads 2 and 3 come after the POSTs (batch 1 is on the PR).
        match: ["pulls/42/comments", "--paginate"],
        responses: [{ stdout: "" }, { stdout: ndjson(batch1Rows) }],
      },
      {
        match: ["pulls/42/reviews"],
        responses: [
          { stdout: "{}" },
          { stderr: "gh: Unprocessable Entity (HTTP 422)", exitCode: 1 },
        ],
      },
    ]);
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 40),
      webUrl: "https://github.com/o/r",
      spawnFn,
      sleepFn: async () => {},
    });
    expect(outcome.droppedFindingIds).toEqual([]);
    expect(outcome.outsideDiffCount).toBe(5);
    const patch =
      calls.filter((c) => c.argv.includes("PATCH")).at(-1)?.stdin ?? "";
    // The headline and the table both link a finding, so the test counts distinct comment ids.
    const linked = new Set(
      [...patch.matchAll(/discussion_r(\d+)/g)].map((m) => Number(m[1])),
    );
    expect([...linked].sort((a, b) => a - b)).toEqual(
      batch1Rows.map((row) => row.id),
    );
    const outsideAt = patch.indexOf("Comments Outside Diff");
    expect(outsideAt).toBeGreaterThan(-1);
    // The headline and the state block name every finding too, so the check reads only the Outside
    // Diff section, which ends at the rule under it.
    // Each claim is a line of its own, so the match is on whole lines ("claim 2" is inside "claim 20").
    const outsideLines = patch
      .slice(outsideAt, patch.indexOf("\n---", outsideAt))
      .split("\n");
    for (const f of findings.slice(20)) {
      expect(outsideLines).toContain(f.claim);
    }
    for (const f of findings.slice(0, 20)) {
      expect(outsideLines).not.toContain(f.claim);
    }
  });

  // No finding is demoted, and the body is over GitHub's limit before the links are added. The
  // create-first POST and the closing PATCH are both fitted to the limit.
  test("a first review with no demotion whose body is over 65536: POST and PATCH are both within the limit", async () => {
    const findings = Array.from({ length: 6 }, (_, i) =>
      finding({
        id: `F00${i + 1}`,
        path: `src/other${i}.ts`,
        line: 10 + i,
        tier: "blocking",
        severity: "BLOCKER",
        claim: `claim ${i} ${"z".repeat(4500)}`,
      }),
    );
    const { spawnFn, calls } = makeFakeGh(emptyCommentScript());
    const outcome = await postInlineFindings({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: OPERATOR_ROOT,
      pr: 42,
      headSha: HEAD,
      doc: doc({ findings }),
      diffPatch: diffAddingLines("src/a.ts", 20),
      webUrl: undefined,
      spawnFn,
    });
    expect(outcome.reviewOutcome).toBe("posted");
    expect(outcome.outsideDiffCount).toBe(6);
    const bodies = summaryStdins(calls);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.length).toBeLessThanOrEqual(GITHUB_LIMIT);
    }
  });
});
