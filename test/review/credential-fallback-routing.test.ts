// Regression tests from the independent verification of the credential fallback
// (odd/tasks/claude-credential-fallback.md, S1 and S6).
import { describe, expect, test } from "bun:test";
import type { ResolvedModelRoute } from "../../src/execution/contracts";
import { runWithFallback } from "../../src/execution/model-fallback";
import { CredentialFallbackRunner } from "../../src/review/credential-fallback";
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
const route = (backend: "claude-code" | "opencode", model: string) =>
  ({
    backend,
    provider: backend === "claude-code" ? "anthropic" : "openrouter",
    modelFamily: model,
    modelSnapshot: model,
    routeFingerprint: `${backend}:${model}`,
  }) as unknown as ResolvedModelRoute;

function res(
  name: string,
  status: "ok" | "failed",
  cause?: string,
  attempts = 1,
): StepResult {
  return {
    name,
    status,
    usage: ZERO,
    attempts,
    ...(cause ? { finalCause: cause as never } : {}),
    stderrTail: "",
    resultText: "",
  };
}

function step(routes: ResolvedModelRoute[]): StepSpec {
  const [first, ...rest] = routes;
  return {
    name: "hunter-x",
    systemPromptPath: "/s.md",
    prompt: "p",
    tools: [],
    mcpConfigPath: "/m.json",
    model: "m",
    effort: "high",
    cwd: "/w",
    outPath: "/w/o.json",
    timeoutMs: 1000,
    maxAttempts: 2,
    route: first,
    ...(rest.length ? { fallbackRoutes: rest } : {}),
  } as unknown as StepSpec;
}

describe("attempt numbering when a multi-model step moves to the fallback credential", () => {
  test("a later model keeps the step's base attempt offset", async () => {
    const seen: Array<{ model: string; offset: number | undefined }> = [];
    const s = {
      ...step([route("claude-code", "opus"), route("claude-code", "sonnet")]),
      attemptOffset: 1,
    } as unknown as StepSpec;
    await runWithFallback({
      step: s,
      runOn: async (single) => {
        seen.push({ model: single.model, offset: single.attemptOffset });
        return single.route?.modelSnapshot === "opus"
          ? res(single.name, "failed", "rate_limit")
          : res(single.name, "ok");
      },
      credentialOf: () => "bucket",
      cancelled: () => false,
    });
    // Model 1 writes attempt 2 (base 1); model 2 must write attempt 3, so offset 2.
    expect(seen[1]?.offset).toBe(2);
  });

  test("the primary's and the fallback's attempts never share a file number", async () => {
    const files: number[] = [];
    const record = (s: StepSpec, attempts: number) => {
      for (let i = 1; i <= attempts; i++)
        files.push((s.attemptOffset ?? 0) + i);
    };
    const routes = [
      route("claude-code", "opus"),
      route("claude-code", "sonnet"),
    ];
    const primary: StepRunner = {
      run: async (s) => {
        record(s, 1);
        return res(s.name, "failed", "quota_exhausted");
      },
    };
    const fallbackRuntime: StepRunner = {
      run: (s) =>
        runWithFallback({
          step: s,
          runOn: async (single) => {
            record(single, 1);
            return single.route?.modelSnapshot === "opus"
              ? res(single.name, "failed", "rate_limit")
              : res(single.name, "ok");
          },
          credentialOf: () => "api-bucket",
          cancelled: () => false,
        }),
    };
    const runner = new CredentialFallbackRunner(primary, {
      from: "subscription",
      to: "api_key",
      build: async () => ({ runner: fallbackRuntime, dispose: async () => {} }),
      cancelled: () => false,
    });
    const out = await runner.run(step(routes));
    expect(new Set(files).size).toBe(files.length);
    // Every attempt it reports wrote its own file, so settlement reads them all.
    expect(out.attempts).toBe(files.length);
  });
});

describe("a step that lists Claude after another model, once the credential has switched", () => {
  test("runs on the fallback runtime, so no model runs twice", async () => {
    const calls: string[] = [];
    const mk = (label: string, claudeQuota: boolean): StepRunner => ({
      run: (s) =>
        runWithFallback({
          step: s,
          runOn: async (single) => {
            calls.push(`${label}:${single.route?.backend}`);
            if (single.route?.backend === "opencode")
              return res(single.name, "failed", "rate_limit");
            return claudeQuota
              ? res(single.name, "failed", "quota_exhausted")
              : res(single.name, "ok");
          },
          credentialOf: (r) =>
            r.backend === "claude-code" ? `${label}-claude` : "oc",
          cancelled: () => false,
        }),
    });
    const runner = new CredentialFallbackRunner(mk("primary", true), {
      from: "subscription",
      to: "api_key",
      build: async () => ({
        runner: mk("fallback", false),
        dispose: async () => {},
      }),
      cancelled: () => false,
    });
    // first a Claude-first step trips the latch
    await runner.run(step([route("claude-code", "opus")]));
    calls.length = 0;
    const out = await runner.run(
      step([route("opencode", "gpt"), route("claude-code", "opus")]),
    );
    expect(calls.every((c) => c.startsWith("fallback:"))).toBe(true);
    expect(out.status).toBe("ok");
  });
});
