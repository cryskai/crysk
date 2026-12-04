// Why an OpenCode step produced nothing (OpenCodeFailureCause), as the transport
// reports it in TransportOutcome.failureDetail, and the server's own log tail beside it
// in diagnosticsTail.
//
// The incident these pin: a wedged OpenCode 1.18.30 server left every hunter's attempt
// "silent" for 150 s, and all four causes (server unresponsive, server exited, provider
// retrying, provider quiet) filed under the same sentence. Each test below asserts the
// EXACT detail string, that the outcome kind and the protocol_truncation classification
// are unchanged, and that none of the new words reached stderrTail, which two classifiers
// read.

import { describe, expect, test } from "bun:test";
import { safeFailureDetail } from "../../src/ci/outcome";
import type {
  AsyncEventSink,
  TransportOutcome,
  TransportRequest,
} from "../../src/execution/contracts";
import { qualifyOpenCodeServer } from "../../src/transports/opencode-admission";
import {
  createOpenCodeClient,
  type OpenCodeSdkClientApi,
} from "../../src/transports/opencode-client";
import {
  type OpenCodeClientLike,
  type OpenCodePollResult,
  OpenCodeSdkTransport,
  type OpenCodeServerObservation,
  opencodeFailureDetail,
} from "../../src/transports/opencode-sdk";

const request: TransportRequest = {
  sessionId: "diag-sess",
  attempt: 1,
  route: {
    backend: "opencode",
    provider: "openai",
    modelFamily: "gpt",
    modelSnapshot: "model",
  },
  executionModel: "model",
  effort: "high",
  systemPromptPath: "/unused",
  systemPromptSha256: "x",
  userPrompt: "review",
  cwd: "/tmp/authorized",
  tools: ["Read"],
  isolation: {
    credentialProjectionId: "x",
    env: {},
    syntheticHome: "/tmp/x",
    syntheticConfigHome: "/tmp/x",
    syntheticTmp: "/tmp/x",
    verifiedBinaryPath: "/unused",
  },
};
const sink: AsyncEventSink = { push: async () => "accepted", close() {} };

const UNRESPONSIVE = "OpenCode server stopped responding to HTTP requests";
const EXITED = "OpenCode server exited during the step";
const QUIET = "provider sent no content within the step's silence budget";
const RETRY_MESSAGE = "Rate limit exceeded, retrying";

// Words this change introduces. None may appear in stderrTail, which classifyFailure and
// isTransientSessionFailure both read.
const NEW_WORDS = [
  "stopped responding",
  "exited during the step",
  "kept retrying",
  "silence budget",
  RETRY_MESSAGE,
];

function expectNoNewWordsInWitness(outcome: TransportOutcome): void {
  for (const word of NEW_WORDS) expect(outcome.stderrTail).not.toContain(word);
}

// Real timers, tiny budgets: `maxQuietRounds` is the legacy tripwire seam the cancellation
// suite uses, and a round timer of a few milliseconds makes a hung poll a timeout.
const FAST: {
  pollIntervalMs: number;
  pollRoundMs: number;
  maxQuietRounds: number;
  cleanupMs: number;
} = {
  pollIntervalMs: 1,
  pollRoundMs: 4,
  maxQuietRounds: 6,
  cleanupMs: 5,
};

interface FakeOptions {
  // What round `index` of the status poll does.
  readonly poll?: (
    index: number,
    signal: AbortSignal | undefined,
  ) => Promise<OpenCodePollResult>;
  readonly observeServer?: (
    sessionId: string,
    attempt: number,
  ) => OpenCodeServerObservation | undefined;
  readonly createError?: Error;
}

function hang(signal: AbortSignal | undefined): Promise<OpenCodePollResult> {
  return new Promise<OpenCodePollResult>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")), {
      once: true,
    });
  });
}

function fakeClient(options: FakeOptions): OpenCodeClientLike {
  let round = 0;
  return {
    ...(options.observeServer === undefined
      ? {}
      : { observeServer: options.observeServer }),
    createSession: async () => {
      if (options.createError !== undefined) throw options.createError;
      return { id: "s" };
    },
    async *streamEvents() {
      await new Promise<never>(() => {});
    },
    pollStatus: async (_session, signal) => {
      const index = round;
      round += 1;
      return options.poll === undefined
        ? { kind: "pending" }
        : options.poll(index, signal);
    },
    abort: async () => {},
  };
}

async function run(
  client: OpenCodeClientLike,
  budget: Partial<typeof FAST> = {},
): Promise<{ outcome: TransportOutcome; transport: OpenCodeSdkTransport }> {
  const transport = new OpenCodeSdkTransport({
    client,
    ...FAST,
    ...budget,
  });
  const outcome = await transport.execute(request, {
    signal: new AbortController().signal,
    events: sink,
  });
  return { outcome, transport };
}

// The attempt as it ends TODAY, with no diagnosis hook and a bare `pending`: the baseline
// the byte-for-byte claim is measured against.
async function legacyRun(poll: FakeOptions["poll"]): Promise<TransportOutcome> {
  const legacyPoll =
    poll === undefined
      ? undefined
      : async (index: number, signal: AbortSignal | undefined) => {
          const result = await poll(index, signal);
          return result.kind === "pending"
            ? { kind: "pending" as const }
            : result;
        };
  return (
    await run(fakeClient({ ...(legacyPoll ? { poll: legacyPoll } : {}) }))
  ).outcome;
}

function expectUnchangedKinds(
  outcome: TransportOutcome,
  baseline: TransportOutcome,
  transport: OpenCodeSdkTransport,
): void {
  expect(outcome.completion).toBe("failed");
  expect(outcome.protocolIntegrity).toBe("truncated");
  expect(outcome.failureCause).toBeUndefined();
  expect(transport.classifyFailure(outcome)).toBe("protocol_truncation");
  expect(outcome.stderrTail).toBe(baseline.stderrTail);
  expect(outcome.completion).toBe(baseline.completion);
  expect(outcome.protocolIntegrity).toBe(baseline.protocolIntegrity);
  expectNoNewWordsInWitness(outcome);
}

describe("the silence cut names its cause", () => {
  // (a) the incident: /session/status never answers.
  test("polls that hang give server_unresponsive", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (_i, signal) => hang(signal);
    const { outcome, transport } = await run(fakeClient({ poll }));
    expect(outcome.failureDetail).toBe(UNRESPONSIVE);
    expect(outcome.opencodeCause).toBe("server_unresponsive");
    expectUnchangedKinds(outcome, await legacyRun(poll), transport);
  });

  // (b) the provider said it was retrying, and the server answered every poll.
  test("a retry status gives provider_retrying with the provider's message", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async () => ({
      kind: "pending",
      sessionStatus: { type: "retry", message: RETRY_MESSAGE },
    });
    const { outcome, transport } = await run(fakeClient({ poll }));
    expect(outcome.failureDetail).toBe(
      "provider kept retrying: Rate limit exceeded, retrying",
    );
    expect(outcome.opencodeCause).toBe("provider_retrying");
    expectUnchangedKinds(outcome, await legacyRun(poll), transport);
  });

  // (c) busy and silent.
  test("a busy session with no content gives provider_quiet", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async () => ({
      kind: "pending",
      sessionStatus: { type: "busy" },
    });
    const { outcome, transport } = await run(fakeClient({ poll }));
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
    expectUnchangedKinds(outcome, await legacyRun(poll), transport);
  });

  test("a client that reports no status at all still gives provider_quiet", async () => {
    const { outcome, transport } = await run(fakeClient({}));
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
    expectUnchangedKinds(outcome, await legacyRun(undefined), transport);
  });

  // (d) the process died: every poll THROWS (connection refused), it does not hang. The
  // detail must be server_exited, and the throwing rounds must not read as timeouts.
  test("polls that throw after the process exited give server_exited", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async () => {
      throw new Error("ECONNREFUSED 127.0.0.1");
    };
    const { outcome, transport } = await run(
      fakeClient({
        poll,
        observeServer: () => ({ exited: true, logTail: "" }),
      }),
    );
    expect(outcome.failureDetail).toBe(EXITED);
    expect(outcome.opencodeCause).toBe("server_exited");
    expectUnchangedKinds(outcome, await legacyRun(poll), transport);
    // Not a timeout: the diagnostics line that counts timed-out rounds is absent, and the
    // honest one is there instead.
    expect(outcome.diagnosticsTail ?? "").not.toContain("timed out");
    expect(outcome.diagnosticsTail ?? "").toContain(
      "failed after the server process exited",
    );
  });

  test("a server that exited outranks polls that merely hang", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (_i, signal) => hang(signal);
    const { outcome } = await run(
      fakeClient({
        poll,
        observeServer: () => ({ exited: true, logTail: "" }),
      }),
    );
    expect(outcome.failureDetail).toBe(EXITED);
    expect(outcome.opencodeCause).toBe("server_exited");
  });

  // Precedence: a retry seen earlier does not survive a server that then stopped answering.
  test("a retry status followed by hung polls gives server_unresponsive", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (index, signal) =>
      index < 2
        ? Promise.resolve({
            kind: "pending",
            sessionStatus: { type: "retry", message: RETRY_MESSAGE },
          } as const)
        : hang(signal);
    const { outcome } = await run(fakeClient({ poll }), { maxQuietRounds: 9 });
    expect(outcome.failureDetail).toBe(UNRESPONSIVE);
    expect(outcome.opencodeCause).toBe("server_unresponsive");
  });

  // And the other way: a retry remembered from an earlier read is forgotten once the
  // provider shows anything else.
  test("a retry status followed by a busy one gives provider_quiet", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async (index) => ({
      kind: "pending",
      sessionStatus:
        index < 2
          ? { type: "retry", message: RETRY_MESSAGE }
          : { type: "busy" },
    });
    const { outcome } = await run(fakeClient({ poll }));
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
  });

  // A poll that fails outright while the process lives is an answer of a sort, not a
  // hang: it must not be reported as an unresponsive server.
  test("polls that throw while the process lives are not server_unresponsive", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async () => {
      throw new Error("opencode session.status failed: boom");
    };
    const { outcome } = await run(
      fakeClient({
        poll,
        observeServer: () => ({ exited: false, logTail: "" }),
      }),
    );
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
  });

  // One slow answer is a busy machine: the streak must reach the threshold at the CUT.
  test("hung polls fewer than the threshold at the cut are not server_unresponsive", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (index, signal) =>
      index < 4 ? Promise.resolve({ kind: "pending" } as const) : hang(signal);
    // Cut after six quiet rounds: rounds 0-3 answered, rounds 4-5 hung (a streak of 2).
    const { outcome } = await run(fakeClient({ poll }), { maxQuietRounds: 6 });
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
  });

  // The streak is CONSECUTIVE: three hung rounds early on, then answers, then two more
  // hung rounds at the cut is a server that recovered, not one that stopped answering.
  test("an answered poll ends the unresponsive streak", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (index, signal) =>
      index >= 3 && index <= 4
        ? Promise.resolve({ kind: "pending" } as const)
        : hang(signal);
    const { outcome } = await run(fakeClient({ poll }), { maxQuietRounds: 7 });
    expect(outcome.failureDetail).toBe(QUIET);
    expect(outcome.opencodeCause).toBe("provider_quiet");
  });

  test("a successful attempt carries no failure detail", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async () => ({
      kind: "terminal",
      proof: {
        eventId: "e1",
        providerStatus: "completed",
        providerObservedAt: "2026-01-01T00:00:00Z",
      },
      finalText: "ok",
    });
    const { outcome } = await run(fakeClient({ poll }));
    expect(outcome.completion).toBe("success");
    expect(outcome).not.toHaveProperty("failureDetail");
    expect(outcome).not.toHaveProperty("opencodeCause");
  });
});

// WHY a field beside the detail: the CI advice needs the cause as a typed fact, and the
// detail is text (the retry message varies per provider). The two must never disagree, or
// a PR would show one cause and advise another.
describe("the typed cause is the one the detail was built from", () => {
  const retry: NonNullable<FakeOptions["poll"]> = async () => ({
    kind: "pending",
    sessionStatus: { type: "retry", message: RETRY_MESSAGE },
  });
  const busy: NonNullable<FakeOptions["poll"]> = async () => ({
    kind: "pending",
    sessionStatus: { type: "busy" },
  });
  const wedged: NonNullable<FakeOptions["poll"]> = (_i, signal) => hang(signal);

  test.each([
    ["server_unresponsive", fakeClient({ poll: wedged })],
    [
      "server_exited",
      fakeClient({
        poll: wedged,
        observeServer: () => ({ exited: true, logTail: "" }),
      }),
    ],
    ["provider_retrying", fakeClient({ poll: retry })],
    ["provider_quiet", fakeClient({ poll: busy })],
  ] as const)(
    "%s: the detail is opencodeFailureDetail of the field",
    async (cause, client) => {
      const { outcome } = await run(client);
      expect(outcome.opencodeCause).toBe(cause);
      expect(outcome.failureDetail).toBe(
        opencodeFailureDetail(cause, RETRY_MESSAGE),
      );
    },
  );

  test("an outcome that has no detail has no cause either", async () => {
    // A refused session creation that is neither a dead server nor the qualification
    // deadline: failureDetail is absent today, so the cause must be too.
    const { outcome } = await run(
      fakeClient({ createError: new Error("boom") }),
    );
    expect(outcome).not.toHaveProperty("failureDetail");
    expect(outcome).not.toHaveProperty("opencodeCause");
  });
});

describe("the detail is a record-safe, stable line", () => {
  const LONG_HOSTILE = [
    "Rate limit exceeded\u001b[31m for key api_key=sk-live-AAAAAAAAAAAAAAAAAAAAAAAA",
    "second line\twith\ttabs",
    "x".repeat(400),
  ].join("\n");

  test("every cause passes the CI record's own check", () => {
    for (const detail of [
      opencodeFailureDetail("server_unresponsive"),
      opencodeFailureDetail("server_exited"),
      opencodeFailureDetail("provider_quiet"),
      opencodeFailureDetail("provider_retrying", RETRY_MESSAGE),
      opencodeFailureDetail("provider_retrying", LONG_HOSTILE),
      opencodeFailureDetail("provider_retrying", ""),
      opencodeFailureDetail("provider_retrying", undefined),
    ]) {
      expect(safeFailureDetail(detail)).toBe(detail);
      expect(detail.length).toBeLessThanOrEqual(160);
    }
  });

  test("a hostile retry message is one clean, redacted, truncated line", () => {
    const detail = opencodeFailureDetail("provider_retrying", LONG_HOSTILE);
    expect(
      detail.startsWith("provider kept retrying: Rate limit exceeded"),
    ).toBe(true);
    expect(detail).not.toContain("sk-live");
    expect(detail).not.toContain("\n");
    expect(detail).not.toContain("\u001b");
    expect(detail.length).toBe(160);
    expect(detail.endsWith("…")).toBe(true);
  });

  test("a retry with no message degrades to the bare cause", () => {
    expect(opencodeFailureDetail("provider_retrying", "  \n\t ")).toBe(
      "provider kept retrying",
    );
  });

  test("the four causes name no count, attempt number or duration", () => {
    for (const detail of [
      opencodeFailureDetail("server_unresponsive"),
      opencodeFailureDetail("server_exited"),
      opencodeFailureDetail("provider_quiet"),
      opencodeFailureDetail("provider_retrying"),
    ]) {
      expect(detail).not.toMatch(/\d/);
    }
  });
});

// The server log: the transport reads it before its own abort can close the server, and
// the real client keeps the last observation of a server that qualification could not
// reach. A fake hook cannot catch a snapshot taken too late, so these drive the real client.
const LOG = [
  "timestamp=2026-12-04T19:20:53.920Z level=INFO run=85824f57 message=loading path=/tmp/proj/opencode.json",
  "timestamp=2026-12-04T19:20:54.001Z level=INFO run=85824f57 message=session.create id=ses_123",
  "timestamp=2026-12-04T19:20:54.002Z level=INFO run=85824f57 message=auth header Authorization: Bearer abcdef0123456789secret",
].join("\n");

interface FakeServer {
  readonly handle: {
    readonly url: string;
    readonly pid: number;
    readonly gatewayAsk: readonly string[];
    readonly recentLog: () => string;
    readonly exitedUnexpectedly: () => boolean;
    close(): Promise<void>;
  };
  closed: () => boolean;
  crash(): void;
}

// Behaves like the real handle where it matters: a closed server has no log left to give,
// and `exitedUnexpectedly` is true only for a crash, never for our own close().
function fakeServer(): FakeServer {
  let closed = false;
  let crashed = false;
  return {
    handle: {
      url: "http://unused.invalid",
      pid: 7,
      gatewayAsk: [],
      recentLog: () => (closed ? "" : LOG),
      exitedUnexpectedly: () => crashed,
      close: async () => {
        closed = true;
      },
    },
    closed: () => closed,
    crash: () => {
      crashed = true;
    },
  };
}

function sdkApi(options: { hangStatus?: boolean; throwStatus?: boolean }) {
  const api: OpenCodeSdkClientApi = {
    mcp: { status: async () => ({ data: {} }) },
    permission: { reply: async () => ({ data: true }) },
    tool: { ids: async () => ({ data: ["read"] }) },
    session: {
      create: async () => ({ data: { id: "s", directory: request.cwd } }),
      prompt: async () => new Promise<never>(() => {}),
      status: async (_p, r) => {
        if (options.throwStatus) throw new Error("ECONNREFUSED");
        if (options.hangStatus)
          return new Promise<never>((_, reject) => {
            r?.signal?.addEventListener("abort", () => reject(new Error("a")), {
              once: true,
            });
          });
        return { data: { s: { type: "busy" } } };
      },
      messages: async () => ({ data: [] }),
      abort: async () => ({ data: true }),
    },
    event: { subscribe: async () => ({ stream: (async function* () {})() }) },
  };
  return api;
}

describe("the server log tail reaches the attempt log", () => {
  test("a silent attempt keeps the log even though aborting it closes the server", async () => {
    const server = fakeServer();
    const client = createOpenCodeClient({
      loadSdk: async () => ({
        createOpencodeClient: () => sdkApi({ hangStatus: true }),
      }),
      launchServer: async () => server.handle,
      model: { providerID: "openai", modelID: "model" },
      readSystemPrompt: async () => "",
    });
    const { outcome, transport } = await run(client);
    // The abort released the shared server: the snapshot had to predate it.
    expect(server.closed()).toBe(true);
    expect(outcome.failureDetail).toBe(UNRESPONSIVE);
    expect(outcome.opencodeCause).toBe("server_unresponsive");
    const tail = outcome.diagnosticsTail ?? "";
    expect(tail).toContain("--- opencode server log (tail) ---");
    expect(tail).toContain("message=session.create id=ses_123");
    expect(tail).toContain("path=/tmp/proj/opencode.json");
    // Secrets are redacted, paths and ids are not.
    expect(tail).not.toContain("abcdef0123456789secret");
    // None of it is witness text.
    expect(outcome.stderrTail).not.toContain("opencode server log");
    expect(outcome.stderrTail).not.toContain("session.create");
    expect(transport.classifyFailure(outcome)).toBe("protocol_truncation");
  });

  test("a crashed server gives server_exited through the real client", async () => {
    const server = fakeServer();
    server.crash();
    const client = createOpenCodeClient({
      loadSdk: async () => ({
        createOpencodeClient: () => sdkApi({ throwStatus: true }),
      }),
      launchServer: async () => server.handle,
      model: { providerID: "openai", modelID: "model" },
      readSystemPrompt: async () => "",
    });
    const { outcome } = await run(client);
    expect(outcome.failureDetail).toBe(EXITED);
    expect(outcome.opencodeCause).toBe("server_exited");
    expect(outcome.diagnosticsTail ?? "").toContain("message=session.create");
  });

  test("a bare client leaves the diagnostics exactly as they were", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = (_i, signal) => hang(signal);
    const withHook = await run(
      fakeClient({
        poll,
        observeServer: () => ({ exited: false, logTail: "" }),
      }),
    );
    const bare = await run(fakeClient({ poll }));
    expect(withHook.outcome.diagnosticsTail).toBe(bare.outcome.diagnosticsTail);
    expect(bare.outcome.diagnosticsTail ?? "").not.toContain("server log");
  });
});

describe("session creation that fails qualification", () => {
  // The real probe, against a server whose endpoints never answer, with its deadlines
  // shrunk. Driving the real error (not a hand-written string) is what pins the literal
  // the transport matches: reword the probe's message and this test fails.
  const IDENTITY = {
    sdkVersion: "1.18.25",
    serverVersion: "1.18.30",
    executablePath: "/unused",
    executableSha256: "test",
  };
  const hangingFetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        {
          once: true,
        },
      );
    })) as typeof fetch;

  function qualifyingClient(server: FakeServer) {
    return createOpenCodeClient({
      loadSdk: async () => ({
        createOpencodeClient: () => sdkApi({ hangStatus: true }),
      }),
      launchServer: async () => server.handle,
      qualifyServer: (url, signal) =>
        qualifyOpenCodeServer(url, IDENTITY, signal, hangingFetch, {
          healthDeadlineMs: 3,
          docDeadlineMs: 3,
          backoffMs: [1, 1],
        }),
      model: { providerID: "openai", modelID: "model" },
      readSystemPrompt: async () => "",
    });
  }

  test("is reported as server_unresponsive, with the log the unwind could not take away", async () => {
    const server = fakeServer();
    const { outcome, transport } = await run(qualifyingClient(server));
    expect(outcome.completion).toBe("failed");
    expect(outcome.stderrTail).toContain(
      "session creation failed: OpenCode health/doc deadline",
    );
    expect(outcome.failureDetail).toBe(UNRESPONSIVE);
    expect(outcome.opencodeCause).toBe("server_unresponsive");
    expect(outcome.failureCause).toBeUndefined();
    // Classified exactly as before, and none of the new text is witness.
    expect(transport.classifyFailure(outcome)).toBe("runtime_unavailable");
    expectNoNewWordsInWitness(outcome);
    // The unwind closed the idle server before the transport could ask.
    expect(server.closed()).toBe(true);
    expect(outcome.diagnosticsTail ?? "").toContain(
      "--- opencode server log (tail) ---",
    );
    expect(outcome.diagnosticsTail ?? "").toContain("message=session.create");
  });

  test("any other creation failure keeps its outcome byte for byte", async () => {
    const error = new Error("opencode mcp.status failed: nope");
    const plain = await run(fakeClient({ createError: error }));
    expect(plain.outcome).not.toHaveProperty("failureDetail");
    expect(plain.outcome).not.toHaveProperty("opencodeCause");
    expect(plain.outcome).not.toHaveProperty("diagnosticsTail");
    expect(plain.outcome.stderrTail).toBe(
      "[pr-hero] opencode sdk: session creation failed: opencode mcp.status failed: nope",
    );
  });

  test("a server that died while qualifying is reported as exited", async () => {
    const server = fakeServer();
    server.crash();
    const { outcome } = await run(qualifyingClient(server));
    expect(outcome.failureDetail).toBe(EXITED);
    expect(outcome.opencodeCause).toBe("server_exited");
  });
});

// Verifier N1: C1 controls (U+0080-U+009F, the 8-bit CSI among them) and bidi overrides
// render as terminal escapes or reversed text, and the CI record's check rejects C0 only.
describe("a retry message cannot smuggle C1 controls or bidi overrides", () => {
  test("they are collapsed like any other control character", () => {
    const detail = opencodeFailureDetail(
      "provider_retrying",
      "slow\u009b31m down‮gpj.exe⁦x⁩‎",
    );
    expect(detail).toBe("provider kept retrying: slow 31m down gpj.exe x");
    expect(/[\u0080-\u009f‎‏‪-‮⁦-⁩]/.test(detail)).toBe(false);
  });
});

// Verifier N4: the unresponsive rule counts CONSECUTIVE hung rounds; a poll that throws
// (the server answered with an error) must break the streak.
describe("a throwing poll between hung rounds breaks the unresponsive streak", () => {
  test("two hangs, one error, repeated, is never server_unresponsive", async () => {
    const poll: NonNullable<FakeOptions["poll"]> = async (index, signal) => {
      if (index % 3 === 2) throw new Error("HTTP 500");
      return hang(signal);
    };
    const { outcome } = await run(fakeClient({ poll }), { maxQuietRounds: 12 });
    expect(outcome.opencodeCause).toBeDefined();
    expect(outcome.opencodeCause).not.toBe("server_unresponsive");
  });
});
