// T2c unit A (odd/tasks/agent-first-ci.md, S3): the CLI's pipeline outcome record.
// reviewPr() has no seam for the gh fetches around its pipeline, so the decision
// is tested through recordPipelineOutcome, and the call site is pinned by reading
// the source the way test/architecture/gate-skip-settlement.test.ts does.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_RECORD_FILE, parseCliRecord } from "#ci/outcome";
import { PR_COMMENT_MARKER_PREFIX } from "#pr/preflight";
import { postAdjudicationReplies, recordPipelineOutcome } from "#pr/review-pr";
import { FIXTURE_MARKER_TRUST } from "../trust/fixtures";

const SHA = "a".repeat(40);

describe("recordPipelineOutcome", () => {
  let dir: string;

  function written(): string | undefined {
    try {
      return readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8");
    } catch {
      return undefined;
    }
  }

  function setup(): void {
    dir = mkdtempSync(path.join(os.tmpdir(), "prhero-pipeline-record-"));
  }

  // WHY no reviewed here: the pipeline finishing is not the review being
  // delivered. publishRunOutcome writes reviewed once the findings are posted
  // (or the artifacts exist when posting is off), so a posting failure never
  // leaves a reviewed record behind.
  test("a finished pipeline with live hunters writes nothing: reviewed waits for the delivery", () => {
    setup();
    try {
      recordPipelineOutcome({ sessionFailed: false }, SHA, {
        CRYSK_OUTCOME_DIR: dir,
      });
      expect(written()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a finished pipeline whose every hunter failed records hunters-failed", () => {
    setup();
    try {
      recordPipelineOutcome({ sessionFailed: true }, SHA, {
        CRYSK_OUTCOME_DIR: dir,
      });
      expect(parseCliRecord(written() ?? "")).toEqual({
        v: 1,
        outcome: "hunters-failed",
        head_sha: SHA,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a pipeline that never returned writes nothing: its throw reaches the fatal record", () => {
    setup();
    try {
      recordPipelineOutcome(undefined, SHA, { CRYSK_OUTCOME_DIR: dir });
      expect(written()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a head that is not a 40-character lowercase SHA is left out, so the record still parses", () => {
    setup();
    try {
      recordPipelineOutcome({ sessionFailed: true }, "not-a-sha", {
        CRYSK_OUTCOME_DIR: dir,
      });
      expect(parseCliRecord(written() ?? "")).toEqual({
        v: 1,
        outcome: "hunters-failed",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no outcome directory it writes nothing", () => {
    setup();
    try {
      recordPipelineOutcome({ sessionFailed: false }, SHA, {});
      expect(written()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reviewPr's call site for the pipeline record", () => {
  test("the record is written after runPipeline returns and before publishRunOutcome", () => {
    const source = readFileSync(
      path.join(import.meta.dir, "../../src/pr/review-pr.ts"),
      "utf8",
    );
    const pipelineAt = source.indexOf("result = await runPipeline(");
    const recordAt = source.search(/^\s*recordPipelineOutcome\(/m);
    const publishAt = source.indexOf("await publishRunOutcome({");
    expect(pipelineAt).toBeGreaterThan(-1);
    expect(recordAt).toBeGreaterThan(pipelineAt);
    expect(publishAt).toBeGreaterThan(recordAt);
  });
});

// The re-review verifier's own body reaches the pipeline only through this
// call. An overlap candidate can queue a verify step with an empty verify
// queue, so the input must not be gated on the queue. Pinned by source, as the
// call-site test above is: reviewPr is not driveable offline.
describe("reviewPr hands the pipeline the verifier's own prompt", () => {
  test("pipelineVerifierInput is spread into the runPipeline call, unconditionally", () => {
    const source = readFileSync(
      path.join(import.meta.dir, "../../src/pr/review-pr.ts"),
      "utf8",
    );
    const pipelineAt = source.indexOf("result = await runPipeline(");
    const call = source.slice(
      pipelineAt,
      source.indexOf("\n          );", pipelineAt),
    );
    expect(pipelineAt).toBeGreaterThan(-1);
    expect(call).toMatch(/^\s*\.\.\.pipelineVerifierInput\(\{ profile \}\),$/m);
  });
});

// Fix C: the inner try records that its body threw, and the commit-status settle
// reads that flag, so a failed status write cannot replace the body's own error.
// reviewPr itself is not driveable offline (gh and git at its head), so this pins
// the wiring by source, the same way the call-site test above does.
describe("reviewPr's commit-status settle knows whether the body threw", () => {
  test("the inner catch marks the body failed and rethrows it, and the settle call passes the flag", () => {
    const source = readFileSync(
      path.join(import.meta.dir, "../../src/pr/review-pr.ts"),
      "utf8",
    );
    expect(source).toMatch(
      /\} catch \(error\) \{\s*bodyFailed = true;\s*throw error;\s*\} finally \{/,
    );
    const settle = /await settleCommitStatusAndLedger\(\{([\s\S]*?)\}\);/.exec(
      source,
    );
    expect(settle).not.toBeNull();
    expect(settle?.[1]).toMatch(/\bbodyFailed,/);
  });
});

describe("recordPipelineOutcome carries each failed hunter's cause", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function outcomeDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "prhero-hunter-causes-"));
    dirs.push(dir);
    return dir;
  }

  test("the record names each hunter's cause, provider and model", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      {
        sessionFailed: true,
        hunterFailures: [
          {
            name: "hunter-reliability",
            cause: "model_unavailable",
            provider: "opencode",
            model: "gpt-4o",
          },
          {
            name: "hunter-reliability",
            cause: "model_unavailable",
            provider: "opencode",
            model: "gpt-4o",
          },
        ],
      },
      SHA,
      { CRYSK_OUTCOME_DIR: dir },
    );
    expect(
      parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
    ).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [
        {
          cause: "model_unavailable",
          provider: "opencode",
          model: "gpt-4o",
        },
        {
          cause: "model_unavailable",
          provider: "opencode",
          model: "gpt-4o",
        },
      ],
    });
  });

  test("a provider that is not a safe short string is left out, and the record still parses", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      {
        sessionFailed: true,
        hunterFailures: [
          {
            name: "hunter-reliability",
            cause: "model_unavailable",
            provider: "bad\nprovider",
          },
        ],
      },
      SHA,
      { CRYSK_OUTCOME_DIR: dir },
    );
    expect(
      parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
    ).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [{ cause: "model_unavailable" }],
    });
  });

  test("the record carries each hunter's short detail, and drops one that is not a safe single line", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      {
        sessionFailed: true,
        hunterFailures: [
          {
            name: "hunter-a",
            cause: "auth_invalid",
            detail: "Anthropic API: Invalid API key (HTTP 401)",
          },
          { name: "hunter-b", cause: "auth_invalid", detail: "two\nlines" },
          { name: "hunter-c", detail: "x".repeat(161) },
        ],
      },
      SHA,
      { CRYSK_OUTCOME_DIR: dir },
    );
    expect(
      parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
    ).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [
        {
          cause: "auth_invalid",
          detail: "Anthropic API: Invalid API key (HTTP 401)",
        },
        { cause: "auth_invalid" },
        {},
      ],
    });
  });

  test("the record names the credential a hunter ran on, and drops any other name", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      {
        sessionFailed: true,
        hunterFailures: [
          {
            name: "hunter-a",
            cause: "auth_invalid",
            credential: "ANTHROPIC_API_KEY",
          },
          {
            name: "hunter-b",
            cause: "auth_invalid",
            credential: "GITHUB_TOKEN" as never,
          },
        ],
      },
      SHA,
      { CRYSK_OUTCOME_DIR: dir },
    );
    expect(
      parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
    ).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [
        { cause: "auth_invalid", credential: "ANTHROPIC_API_KEY" },
        { cause: "auth_invalid" },
      ],
    });
  });

  test("the record carries each hunter's OpenCode cause, and drops a value outside the vocabulary", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      {
        sessionFailed: true,
        hunterFailures: [
          {
            name: "hunter-a",
            detail: "OpenCode server stopped responding to HTTP requests",
            opencodeCause: "server_unresponsive",
          },
          { name: "hunter-b", opencodeCause: "provider_quiet" },
          { name: "hunter-c", opencodeCause: "server_melted" as never },
          { name: "hunter-d" },
        ],
      },
      SHA,
      { CRYSK_OUTCOME_DIR: dir },
    );
    const written = readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8");
    // The key the publisher and the trace read, spelled as the record spells it.
    expect(JSON.parse(written).hunter_failures).toEqual([
      {
        detail: "OpenCode server stopped responding to HTTP requests",
        opencode_cause: "server_unresponsive",
      },
      { opencode_cause: "provider_quiet" },
      {},
      {},
    ]);
    expect(parseCliRecord(written)).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [
        {
          detail: "OpenCode server stopped responding to HTTP requests",
          opencode_cause: "server_unresponsive",
        },
        { opencode_cause: "provider_quiet" },
        {},
        {},
      ],
    });
  });

  test("a failure with no transport cause is recorded as an entry without one", () => {
    const dir = outcomeDir();
    recordPipelineOutcome(
      { sessionFailed: true, hunterFailures: [{ name: "hunter-reliability" }] },
      SHA,
      {
        CRYSK_OUTCOME_DIR: dir,
      },
    );
    expect(
      parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
    ).toEqual({
      v: 1,
      outcome: "hunters-failed",
      head_sha: SHA,
      hunter_failures: [{}],
    });
  });
});

// T5b: each adjudication verdict is posted as a reply on its finding's thread.
// No verdict changes this run's gate, so a failed post is a warning, never a
// failed run: the dismissal keeps no CI ruling, the next recheck rules on it
// again, and the next review still counts the finding, which fails closed.
describe("postAdjudicationReplies", () => {
  const HEAD = "d".repeat(40);
  const ADJUDICATION = {
    priorId: "R001",
    threadId: 100,
    replyId: 200,
    verdict: "upheld" as const,
    evidence: ["src/a.ts:10"],
  };

  // Same gh double shape pr.test.ts uses: one spawn per call, stdin recorded.
  function fakeGh(exitCode: number, stderr = "") {
    const calls: { argv: string[]; stdin: string | undefined }[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const spawnFn = ((argv: string[], opts?: { stdin?: Uint8Array }) => {
      calls.push({
        argv,
        stdin:
          opts?.stdin === undefined ? undefined : decoder.decode(opts.stdin),
      });
      const stream = (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(encoder.encode(text));
            controller.close();
          },
        });
      return {
        stdout: stream(exitCode === 0 ? JSON.stringify({ id: 300 }) : ""),
        stderr: stream(stderr),
        exited: Promise.resolve(exitCode),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn;
    return { spawnFn, calls };
  }

  test("POSTs one reply on the thread, carrying the marker, badge and evidence", async () => {
    const { spawnFn, calls } = fakeAuthorGh("github-actions[bot]");
    await postAdjudicationReplies({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: "/repo",
      pr: 42,
      headSha: HEAD,
      adjudications: [ADJUDICATION],
      spawnFn,
    });
    // The upheld reply is then read back once: the POST, then the author GET.
    expect(calls).toHaveLength(2);
    expect(calls[1]?.argv.includes("--jq")).toBe(true);
    const argv = calls[0]?.argv.join(" ") ?? "";
    expect(argv).toContain("--method POST");
    expect(argv).toContain("pulls/42/comments");
    expect(argv).toContain("in_reply_to=100");
    const body = calls[0]?.stdin ?? "";
    expect(
      body.startsWith(
        `<!-- crysk-adjudication verdict=upheld reply=200 head=${HEAD} -->`,
      ),
    ).toBe(true);
    expect(body).toContain("✅ **CI adjudication: upheld**");
    expect(body).toContain("Evidence:\n- `src/a.ts:10`");
  });

  test("evidence from the adjudicator is safe to publish", async () => {
    const token = `ghp_${"a".repeat(36)}`;
    const { spawnFn, calls } = fakeAuthorGh("github-actions[bot]");
    await postAdjudicationReplies({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: "/repo",
      pr: 42,
      headSha: HEAD,
      adjudications: [
        {
          ...ADJUDICATION,
          evidence: [`\`@octocat ![x](https://evil.example/p.png) ${token}`],
        },
      ],
      spawnFn,
    });
    const body = calls[0]?.stdin ?? "";
    expect(body).not.toContain("@octocat");
    expect(body).not.toContain("![x]");
    expect(body).not.toContain(token);
    expect(body).not.toContain("``@");
  });

  test("a failed post prints a ::warning:: line and does not throw", async () => {
    const { spawnFn } = fakeGh(1, "boom");
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [ADJUDICATION],
        spawnFn,
      });
    } finally {
      process.stdout.write = original;
    }
    expect(
      lines.some((line) =>
        line.includes(
          "::warning::crysk: could not post the CI adjudication for R001:",
        ),
      ),
    ).toBe(true);
  });

  // The author read (GET pulls/comments/<id>, the only argv with --jq) answers
  // `login`; a POST answers the new comment's id, or fails with exit 1.
  // `findingLogin`: who GitHub says posted the finding (thread 100); `login` otherwise.
  function fakeAuthorGh(
    login: string,
    postFails = false,
    findingLogin = login,
  ) {
    const calls: { argv: string[]; stdin: string | undefined }[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const spawnFn = ((argv: string[], opts?: { stdin?: Uint8Array }) => {
      calls.push({
        argv,
        stdin:
          opts?.stdin === undefined ? undefined : decoder.decode(opts.stdin),
      });
      const isRead = argv.includes("--jq");
      const failed = !isRead && postFails;
      const stream = (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(encoder.encode(text));
            controller.close();
          },
        });
      return {
        stdout: stream(
          failed
            ? ""
            : isRead
              ? `${argv.some((a) => a.endsWith("/pulls/comments/100")) ? findingLogin : login}\n`
              : JSON.stringify({ id: 300 }),
        ),
        stderr: stream(failed ? "boom" : ""),
        exited: Promise.resolve(failed ? 1 : 0),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn;
    return { spawnFn, calls };
  }

  async function captureStdout<T>(
    run: () => Promise<T>,
  ): Promise<{ out: string; value: T }> {
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const value = await run();
      return { out: lines.join(""), value };
    } finally {
      process.stdout.write = original;
    }
  }

  const UNLANDED_WARNING =
    "::warning::crysk: the CI adjudication for R001 was not recorded under github-actions[bot] or the platform's bot; the finding still counts toward the gate";

  test("a failed adjudication posts nothing and prints the pending notice", async () => {
    const { spawnFn, calls } = fakeAuthorGh("github-actions[bot]");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [
          {
            ...ADJUDICATION,
            verdict: "inconclusive",
            evidence: [],
            failed: true,
          },
        ],
        spawnFn,
      }),
    );
    expect(calls).toHaveLength(0);
    expect(out).toContain(
      "::notice::crysk: the CI adjudicator could not rule on R001; it stays pending for the next /crysk recheck",
    );
  });

  test("an upheld reply whose author is not the CI adjudicator did not land: warned, and the count is never touched", async () => {
    const { spawnFn, calls } = fakeAuthorGh("someone-else");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [ADJUDICATION],
        spawnFn,
      }),
    );
    expect(calls.some((c) => c.argv.includes("--jq"))).toBe(true);
    expect(out).toContain(UNLANDED_WARNING);
  });

  test("an upheld post that throws did not land: warned, and the count is never touched", async () => {
    const { spawnFn } = fakeAuthorGh("github-actions[bot]", true);
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [ADJUDICATION],
        spawnFn,
      }),
    );
    expect(out).toContain(UNLANDED_WARNING);
  });

  test("an upheld reply recorded under github-actions[bot] landed: no warning", async () => {
    const { spawnFn } = fakeAuthorGh("github-actions[bot]");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [ADJUDICATION],
        spawnFn,
      }),
    );
    expect(out).not.toContain("was not recorded under");
  });

  // odd/tasks/platform-commands.md (platform repo) S5.
  test("an upheld reply recorded under the platform's bot landed in platform mode: no warning", async () => {
    const before = process.env.CRYSK_PLATFORM_ACTOR;
    process.env.CRYSK_PLATFORM_ACTOR = "crysk-ai[bot]";
    try {
      const { spawnFn } = fakeAuthorGh("crysk-ai[bot]");
      const { out } = await captureStdout(() =>
        postAdjudicationReplies({
          trust: FIXTURE_MARKER_TRUST,
          operatorRoot: "/repo",
          pr: 42,
          headSha: HEAD,
          adjudications: [ADJUDICATION],
          spawnFn,
        }),
      );
      expect(out).not.toContain("was not recorded under");
    } finally {
      if (before === undefined) delete process.env.CRYSK_PLATFORM_ACTOR;
      else process.env.CRYSK_PLATFORM_ACTOR = before;
    }
  });

  test("in platform mode, a ruling under the platform bot on a finding someone else posted did not land: warned", async () => {
    const before = process.env.CRYSK_PLATFORM_ACTOR;
    process.env.CRYSK_PLATFORM_ACTOR = "crysk-ai[bot]";
    try {
      const { spawnFn } = fakeAuthorGh(
        "crysk-ai[bot]",
        false,
        "github-actions[bot]",
      );
      const { out } = await captureStdout(() =>
        postAdjudicationReplies({
          trust: FIXTURE_MARKER_TRUST,
          operatorRoot: "/repo",
          pr: 42,
          headSha: HEAD,
          adjudications: [ADJUDICATION],
          spawnFn,
        }),
      );
      expect(out).toContain(UNLANDED_WARNING);
    } finally {
      if (before === undefined) delete process.env.CRYSK_PLATFORM_ACTOR;
      else process.env.CRYSK_PLATFORM_ACTOR = before;
    }
  });

  test("in platform mode, an upheld reply under any other login did not land: warned", async () => {
    const before = process.env.CRYSK_PLATFORM_ACTOR;
    process.env.CRYSK_PLATFORM_ACTOR = "crysk-ai[bot]";
    try {
      const { spawnFn } = fakeAuthorGh("other-app[bot]");
      const { out } = await captureStdout(() =>
        postAdjudicationReplies({
          trust: FIXTURE_MARKER_TRUST,
          operatorRoot: "/repo",
          pr: 42,
          headSha: HEAD,
          adjudications: [ADJUDICATION],
          spawnFn,
        }),
      );
      expect(out).toContain(UNLANDED_WARNING);
    } finally {
      if (before === undefined) delete process.env.CRYSK_PLATFORM_ACTOR;
      else process.env.CRYSK_PLATFORM_ACTOR = before;
    }
  });

  test("rejected and inconclusive replies are posted with no author read", async () => {
    const { spawnFn } = fakeAuthorGh("someone-else");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [
          { ...ADJUDICATION, verdict: "rejected" },
          { ...ADJUDICATION, priorId: "R002", verdict: "inconclusive" },
        ],
        spawnFn,
      }),
    );
    expect(out).not.toContain("was not recorded under");
  });

  // A finding with no comment of its own: the POST goes to the issue comments, the ruling's
  // author is read from issues/comments/<id>, and the finding's author is the summary's.
  // The POST answers id 300; the summary listing (issues/42/comments, one JSON object per line)
  // answers one summary comment by `summaryLogin`.
  function fakeIssueGh(rulingLogin: string, summaryLogin: string) {
    const calls: {
      argv: string[];
      stdin: string | undefined;
      timeout: number | undefined;
    }[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const spawnFn = ((
      argv: string[],
      opts?: { stdin?: Uint8Array; timeout?: number },
    ) => {
      calls.push({
        argv,
        stdin:
          opts?.stdin === undefined ? undefined : decoder.decode(opts.stdin),
        timeout: opts?.timeout,
      });
      let text = "";
      if (argv.includes("POST")) text = JSON.stringify({ id: 300 });
      else if (argv.some((a) => a.endsWith("/issues/comments/300")))
        text = `${rulingLogin}\n`;
      else if (argv.some((a) => a.endsWith("/issues/42/comments")))
        text = `${JSON.stringify({ id: 10, user: summaryLogin, body: `${PR_COMMENT_MARKER_PREFIX}head=${HEAD} -->\n\nsummary` })}\n`;
      const stream = (value: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (value) controller.enqueue(encoder.encode(value));
            controller.close();
          },
        });
      return {
        stdout: stream(text),
        stderr: stream(""),
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn;
    return { spawnFn, calls };
  }

  const ROW_ADJUDICATION = {
    priorId: "R001",
    replyId: 71,
    verdict: "rejected" as const,
    evidence: [],
  };

  test("a ruling with no thread is posted as a top-level comment that names the finding", async () => {
    const { spawnFn, calls } = fakeIssueGh("github-actions[bot]", "other[bot]");
    await postAdjudicationReplies({
      trust: FIXTURE_MARKER_TRUST,
      operatorRoot: "/repo",
      pr: 42,
      headSha: HEAD,
      adjudications: [ROW_ADJUDICATION],
      spawnFn,
    });
    const posts = calls.filter((c) => c.argv.includes("POST"));
    expect(posts).toHaveLength(1);
    const argv = posts[0]?.argv.join(" ") ?? "";
    expect(argv).toContain("issues/42/comments");
    expect(argv).not.toContain("pulls/42/comments");
    const lines = (posts[0]?.stdin ?? "").split("\n");
    expect(lines[0]).toBe(
      `<!-- crysk-adjudication verdict=rejected reply=71 head=${HEAD} -->`,
    );
    expect(posts[0]?.stdin).toContain("Finding R001");
    // Bounded like the thread reply (30 s), so a hung post cannot stall the run.
    expect(posts[0]?.timeout).toBe(30_000);
  });

  test("an upheld ruling with no thread recorded under the CI bot landed: no warning", async () => {
    const { spawnFn, calls } = fakeIssueGh("github-actions[bot]", "other[bot]");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [{ ...ROW_ADJUDICATION, verdict: "upheld" as const }],
        spawnFn,
      }),
    );
    expect(
      calls.some((c) => c.argv.some((a) => a.endsWith("/issues/comments/300"))),
    ).toBe(true);
    expect(out).not.toContain("was not recorded under");
  });

  test("an upheld ruling with no thread by a bot other than the summary's did not land: warned", async () => {
    const { spawnFn } = fakeIssueGh("someone[bot]", "other[bot]");
    const { out } = await captureStdout(() =>
      postAdjudicationReplies({
        trust: FIXTURE_MARKER_TRUST,
        operatorRoot: "/repo",
        pr: 42,
        headSha: HEAD,
        adjudications: [{ ...ROW_ADJUDICATION, verdict: "upheld" as const }],
        spawnFn,
      }),
    );
    expect(out).toContain(UNLANDED_WARNING);
  });
});
