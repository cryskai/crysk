// odd/tasks/claude-credential-fallback.md S1, S5, S6: a step whose Claude
// credential runs out of quota runs again on the fallback credential, once per
// run, and every later Claude step goes straight to it.
import { describe, expect, test } from "bun:test";
import type { ResolvedModelRoute } from "../../src/execution/contracts";
import type { FailureCause } from "../../src/execution/failure-policy";
import {
  CredentialFallbackRunner,
  credentialRefusedLine,
  credentialSwitchLine,
} from "../../src/review/credential-fallback";
import type {
  StepResult,
  StepRunner,
  StepSpec,
} from "../../src/review/step-runner";

const ZERO = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 0,
} as unknown as StepResult["usage"];

function step(name: string, backend?: "claude-code" | "opencode"): StepSpec {
  return {
    name,
    systemPromptPath: "/s.md",
    prompt: "review",
    tools: ["Read"],
    mcpConfigPath: "/mcp.json",
    model: "sonnet",
    effort: "high",
    cwd: "/w",
    outPath: `/w/${name}.json`,
    timeoutMs: 1000,
    maxAttempts: 2,
    ...(backend === undefined
      ? {}
      : { route: { backend } as unknown as ResolvedModelRoute }),
  } as StepSpec;
}

function ok(name: string, attempts = 1): StepResult {
  return {
    name,
    status: "ok",
    usage: ZERO,
    attempts,
    stderrTail: "",
    resultText: "You've hit your 5-hour limit",
    output: { findings: [] },
  };
}

function failed(name: string, cause: FailureCause, attempts = 1): StepResult {
  return {
    name,
    status: "failed",
    usage: ZERO,
    attempts,
    finalCause: cause,
    stderrTail: `failed: ${cause}`,
    resultText: "",
  };
}

class Scripted implements StepRunner {
  readonly calls: StepSpec[] = [];
  constructor(private readonly answer: (s: StepSpec) => StepResult) {}
  async run(s: StepSpec): Promise<StepResult> {
    this.calls.push(s);
    return this.answer(s);
  }
}

function harness(opts: {
  primary: (s: StepSpec) => StepResult;
  fallback?: (s: StepSpec) => StepResult;
  buildFails?: boolean;
  cancelled?: () => boolean;
}) {
  const primary = new Scripted(opts.primary);
  const fallback = new Scripted(opts.fallback ?? ((s) => ok(s.name)));
  let builds = 0;
  let disposed = 0;
  const switches: string[] = [];
  const buildErrors: unknown[] = [];
  const runner = new CredentialFallbackRunner(primary, {
    from: "subscription",
    to: "api_key",
    build: async () => {
      builds++;
      if (opts.buildFails) throw new Error("no key binding");
      return {
        runner: fallback,
        dispose: async () => {
          disposed++;
        },
      };
    },
    cancelled: opts.cancelled ?? (() => false),
    onSwitch: (info) => switches.push(info.step),
    onBuildError: (e) => buildErrors.push(e),
  });
  return {
    runner,
    primary,
    fallback,
    switches,
    buildErrors,
    builds: () => builds,
    disposed: () => disposed,
  };
}

describe("a spent Claude credential runs the step again on the fallback", () => {
  test("quota on the subscription reruns the step on the key, numbered after its attempts", async () => {
    const h = harness({
      primary: (s) => failed(s.name, "quota_exhausted", 2),
      fallback: (s) => ok(s.name, 1),
    });
    const result = await h.runner.run(step("hunter-a", "claude-code"));
    expect(result.status).toBe("ok");
    expect(result.attempts).toBe(3);
    expect(result.finalCause).toBeUndefined();
    expect(h.fallback.calls.map((c) => c.attemptOffset)).toEqual([2]);
    expect(h.switches).toEqual(["hunter-a"]);
    expect(h.runner.record()).toEqual({
      from: "subscription",
      to: "api_key",
      cause: "quota_exhausted",
      steps: ["hunter-a"],
    });
    await h.runner.dispose();
    expect(h.disposed()).toBe(1);
  });

  test("a step with no route (the legacy Claude runner) switches too", async () => {
    const h = harness({ primary: (s) => failed(s.name, "quota_exhausted") });
    const result = await h.runner.run(step("hunter-a"));
    expect(result.status).toBe("ok");
    expect(h.fallback.calls).toHaveLength(1);
  });

  test("the latch: after the switch every Claude step skips the spent credential", async () => {
    const h = harness({ primary: (s) => failed(s.name, "quota_exhausted") });
    await h.runner.run(step("hunter-a", "claude-code"));
    const later = await h.runner.run(step("refuter-F001", "claude-code"));
    expect(later.status).toBe("ok");
    expect(h.primary.calls.map((c) => c.name)).toEqual(["hunter-a"]);
    expect(h.fallback.calls.map((c) => c.name)).toEqual([
      "hunter-a",
      "refuter-F001",
    ]);
    expect(h.fallback.calls[1]?.attemptOffset).toBeUndefined();
    expect(h.switches).toEqual(["hunter-a"]);
    expect(h.runner.record()?.steps).toEqual(["hunter-a", "refuter-F001"]);
  });

  test("an OpenCode step stays on its own runtime after the switch", async () => {
    const h = harness({ primary: (s) => failed(s.name, "quota_exhausted") });
    await h.runner.run(step("hunter-a", "claude-code"));
    h.primary.calls.length = 0;
    const openStep = await h.runner.run(step("hunter-b", "opencode"));
    expect(openStep.status).toBe("failed");
    expect(h.primary.calls.map((c) => c.name)).toEqual(["hunter-b"]);
    expect(h.fallback.calls.map((c) => c.name)).toEqual(["hunter-a"]);
  });

  test("parallel steps that hit the limit together build the fallback once", async () => {
    const h = harness({ primary: (s) => failed(s.name, "quota_exhausted") });
    const results = await Promise.all(
      ["hunter-a", "hunter-b", "hunter-c"].map((n) =>
        h.runner.run(step(n, "claude-code")),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
    expect(h.builds()).toBe(1);
    expect(h.switches).toHaveLength(1);
  });
});

describe("what never switches", () => {
  for (const cause of [
    "auth_invalid",
    "rate_limit",
    "watchdog_timeout",
  ] as const) {
    test(`${cause} keeps the step's own failure and builds nothing`, async () => {
      const h = harness({ primary: (s) => failed(s.name, cause) });
      const result = await h.runner.run(step("hunter-a", "claude-code"));
      expect(result.finalCause).toBe(cause);
      expect(h.builds()).toBe(0);
      expect(h.runner.record()).toBeUndefined();
    });
  }

  test("a successful step whose text reads like the limit does not switch", async () => {
    const h = harness({ primary: (s) => ok(s.name) });
    const result = await h.runner.run(step("hunter-a", "claude-code"));
    expect(result.status).toBe("ok");
    expect(h.builds()).toBe(0);
  });

  test("an OpenCode quota is not a Claude credential's", async () => {
    const h = harness({ primary: (s) => failed(s.name, "quota_exhausted") });
    await h.runner.run(step("hunter-a", "opencode"));
    expect(h.builds()).toBe(0);
  });

  test("a failure on the fallback never switches back", async () => {
    const h = harness({
      primary: (s) => failed(s.name, "quota_exhausted"),
      fallback: (s) => failed(s.name, "quota_exhausted"),
    });
    const result = await h.runner.run(step("hunter-a", "claude-code"));
    expect(result.status).toBe("failed");
    expect(result.finalCause).toBe("quota_exhausted");
    expect(result.attempts).toBe(2);
    expect(h.primary.calls).toHaveLength(1);
    expect(h.fallback.calls).toHaveLength(1);
    // A later step goes to the fallback only, never back to the spent one.
    await h.runner.run(step("hunter-b", "claude-code"));
    expect(h.primary.calls).toHaveLength(1);
  });

  test("a cancelled run starts no fallback", async () => {
    const h = harness({
      primary: (s) => failed(s.name, "quota_exhausted"),
      cancelled: () => true,
    });
    const result = await h.runner.run(step("hunter-a", "claude-code"));
    expect(result.status).toBe("failed");
    expect(h.builds()).toBe(0);
  });

  test("a fallback that cannot be built leaves the step's own failure, once", async () => {
    const h = harness({
      primary: (s) => failed(s.name, "quota_exhausted"),
      buildFails: true,
    });
    const first = await h.runner.run(step("hunter-a", "claude-code"));
    const second = await h.runner.run(step("hunter-b", "claude-code"));
    expect(first.finalCause).toBe("quota_exhausted");
    expect(second.finalCause).toBe("quota_exhausted");
    expect(h.builds()).toBe(1);
    expect(h.buildErrors).toHaveLength(1);
    expect(h.switches).toEqual([]);
    expect(h.runner.record()).toBeUndefined();
  });
});

describe("a fallback the permit refused", () => {
  test("never builds, and says why once, on the first spent quota", async () => {
    const primary = new Scripted((s) => failed(s.name, "quota_exhausted"));
    let builds = 0;
    const told: string[] = [];
    const runner = new CredentialFallbackRunner(primary, {
      from: "subscription",
      to: "api_key",
      build: async () => {
        builds++;
        throw new Error("unreachable");
      },
      cancelled: () => false,
      refused: "the PR changes 80 files, over the 50-file limit",
      onRefused: (reason) => told.push(reason),
    });
    const ok1 = await runner.run(step("hunter-a", "claude-code"));
    await runner.run(step("hunter-b", "claude-code"));
    expect(ok1.finalCause).toBe("quota_exhausted");
    expect(builds).toBe(0);
    expect(told).toEqual(["the PR changes 80 files, over the 50-file limit"]);
    expect(primary.calls).toHaveLength(2);
    expect(runner.record()).toBeUndefined();
    expect(
      `${credentialRefusedLine("subscription", "api_key")}: ${told[0]}`,
    ).toBe(
      "the Claude subscription is out of quota and the review did not move to the Claude API key: the PR changes 80 files, over the 50-file limit",
    );
  });

  test("a run whose quota never runs out says nothing", async () => {
    const told: string[] = [];
    const runner = new CredentialFallbackRunner(
      new Scripted((s) => ok(s.name)),
      {
        from: "subscription",
        to: "api_key",
        build: async () => {
          throw new Error("unreachable");
        },
        cancelled: () => false,
        refused: "over the limit",
        onRefused: (reason) => told.push(reason),
      },
    );
    await runner.run(step("hunter-a", "claude-code"));
    expect(told).toEqual([]);
  });
});

describe("credentialSwitchLine", () => {
  test("names the kinds and the billing, never a value", () => {
    expect(
      credentialSwitchLine({
        step: "hunter-a",
        from: "subscription",
        to: "api_key",
      }),
    ).toBe(
      "the Claude subscription is out of quota: hunter-a and every later Claude step run on the Claude API key, billed per token (credentials.claude lists both)",
    );
  });
});
