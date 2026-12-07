// The Claude credential fallback: when the run's Claude credential runs out of
// quota, the step is run again on the next listed credential, and every later
// Claude step goes straight to it (odd/tasks/claude-credential-fallback.md).
//
// WHY a second runner and not a second credential in the first one: a runtime
// binds ONE credential env per run (the binding kind, the spend bucket, the
// child env, the usage record's billing mode all read it), and that is the
// guarantee claude-credential.ts exists for. So the fallback is its own
// runtime, built from the fallback credential's own env exactly as the run's
// first one is built from the chosen credential's: a child on it sees that one
// credential, and the primary's children never see it.
//
// The rules, each pinned by test/review/credential-fallback.test.ts:
//   * only `quota_exhausted` on a Claude route switches, and only as the cause
//     the CLI's error envelope gave (classifyClaudeError), never a reading of
//     the model's text. `auth_invalid` surfaces (the platform's renewal flow),
//     and `rate_limit` is the harness's own retry business;
//   * it switches once per run: after the first switch the latch sends every
//     Claude step to the fallback, so the spent credential takes no more
//     requests. A failure on the fallback never switches back;
//   * the fallback runtime is built lazily, on the first switch, so a run that
//     never needs it pays no second admission, and a bad fallback key cannot
//     fail a run that would pass without it. A build that fails leaves the
//     step's own failure as it was;
//   * a cancelled run starts no fallback.

import type { ClaudeCredentialKind } from "#review/preflight";
import { mergeResults, ranRoute } from "../execution/model-fallback";
import type { StepResult, StepRunner, StepSpec } from "./step-runner";

// What the run reports (platform-report `credential_fallback`): the two
// credential kinds, never a value, and the steps that ran on the fallback.
export interface CredentialFallbackRecord {
  readonly from: ClaudeCredentialKind;
  readonly to: ClaudeCredentialKind;
  readonly cause: "quota_exhausted";
  readonly steps: readonly string[];
}

export interface FallbackRuntime {
  readonly runner: StepRunner;
  dispose(): Promise<void>;
}

export interface CredentialFallbackOptions {
  readonly from: ClaudeCredentialKind;
  readonly to: ClaudeCredentialKind;
  // Builds the fallback's runtime. Called at most once per run.
  readonly build: () => Promise<FallbackRuntime>;
  readonly cancelled: () => boolean;
  // Once, on the first switch: the shells print it (a CI ::warning::, a local
  // line), so a run that starts billing another credential never does it
  // quietly.
  readonly onSwitch?: (info: {
    readonly step: string;
    readonly from: ClaudeCredentialKind;
    readonly to: ClaudeCredentialKind;
  }) => void;
  // When the build throws: the step keeps its own failure, and this says why
  // the fallback did not run.
  readonly onBuildError?: (error: unknown) => void;
  // Set when the permit refused the move (fallback-permit.ts): the fallback is
  // never built, and on the first spent quota `onRefused` says why, so the
  // failure the run reports is not left without its reason.
  readonly refused?: string;
  readonly onRefused?: (reason: string) => void;
}

const KIND_LABEL: Record<ClaudeCredentialKind, string> = {
  subscription: "Claude subscription",
  api_key: "Claude API key",
};

// The one line a run prints on its first switch (a CI ::warning::, a local
// `warning:` line). Names the kinds, never a value.
export function credentialSwitchLine(info: {
  readonly step: string;
  readonly from: ClaudeCredentialKind;
  readonly to: ClaudeCredentialKind;
}): string {
  const billing =
    info.to === "api_key" ? ", billed per token" : ", on its own quota";
  return `the ${KIND_LABEL[info.from]} is out of quota: ${info.step} and every later Claude step run on the ${KIND_LABEL[info.to]}${billing} (credentials.claude lists both)`;
}

// The start of the line a run prints when its quota ran out and the permit
// refused the move; the caller appends the permit's reason.
export function credentialRefusedLine(
  from: ClaudeCredentialKind,
  to: ClaudeCredentialKind,
): string {
  return `the ${KIND_LABEL[from]} is out of quota and the review did not move to the ${KIND_LABEL[to]}`;
}

// Whether a step runs on Claude: its first route does, or it has no route (the
// legacy no-plan runner is the Claude CLI).
// Any of its models, not only the first: a step that lists Claude after
// another model would otherwise run that model on the primary, reach the spent
// credential, and run it again on the fallback.
function runsOnClaude(step: StepSpec): boolean {
  if (step.route === undefined) return true;
  return [step.route, ...(step.fallbackRoutes ?? [])].some(
    (route) => route.backend === "claude-code",
  );
}

// Whether the step failed because its Claude credential is out of quota: the
// model that ran (or the step's own route) is Claude and ended on
// `quota_exhausted`, or one of its models did (a list that then moved on to an
// OpenCode model that also failed).
export function claudeQuotaSpent(step: StepSpec, result: StepResult): boolean {
  if (result.status !== "failed") return false;
  const ran = ranRoute(result) ?? step.route;
  if (
    result.finalCause === "quota_exhausted" &&
    (ran === undefined || ran.backend === "claude-code")
  ) {
    return true;
  }
  return (
    result.modelAttempts?.some(
      (entry) =>
        entry.status === "failed" &&
        entry.cause === "quota_exhausted" &&
        entry.route.backend === "claude-code",
    ) === true
  );
}

export class CredentialFallbackRunner implements StepRunner {
  private readonly primary: StepRunner;
  private readonly options: CredentialFallbackOptions;
  private fallback: Promise<FallbackRuntime | undefined> | undefined;
  private switched = false;
  private refusalTold = false;
  private readonly steps: string[] = [];

  constructor(primary: StepRunner, options: CredentialFallbackOptions) {
    this.primary = primary;
    this.options = options;
  }

  async run(step: StepSpec): Promise<StepResult> {
    if (this.switched && runsOnClaude(step) && !this.options.cancelled()) {
      const runtime = await this.fallbackRuntime();
      if (runtime !== undefined) {
        this.steps.push(step.name);
        return runtime.runner.run(step);
      }
    }
    const result = await this.primary.run(step);
    if (!claudeQuotaSpent(step, result) || this.options.cancelled()) {
      return result;
    }
    if (this.options.refused !== undefined) {
      if (!this.refusalTold) {
        this.refusalTold = true;
        this.options.onRefused?.(this.options.refused);
      }
      return result;
    }
    const runtime = await this.fallbackRuntime();
    if (runtime === undefined || this.options.cancelled()) return result;
    if (!this.switched) {
      this.switched = true;
      this.options.onSwitch?.({
        step: step.name,
        from: this.options.from,
        to: this.options.to,
      });
    }
    this.steps.push(step.name);
    // The fallback's attempts are numbered after the ones already spent, so
    // every attempt keeps its own log, receipt and usage file.
    const offset = (step.attemptOffset ?? 0) + result.attempts;
    const retried = await runtime.runner.run({
      ...step,
      ...(offset === 0 ? {} : { attemptOffset: offset }),
    });
    return mergeResults(
      [result, retried],
      result.modelAttempts === undefined && retried.modelAttempts === undefined
        ? undefined
        : [...(result.modelAttempts ?? []), ...(retried.modelAttempts ?? [])],
      result.attempts + retried.attempts,
    );
  }

  // What the run reports, or undefined when no step ran on the fallback.
  record(): CredentialFallbackRecord | undefined {
    if (this.steps.length === 0) return undefined;
    return {
      from: this.options.from,
      to: this.options.to,
      cause: "quota_exhausted",
      steps: [...this.steps],
    };
  }

  async dispose(): Promise<void> {
    const runtime = await this.fallback;
    await runtime?.dispose();
  }

  // One shared build: parallel hunters that hit the limit together wait on
  // the same promise, so the fallback is admitted once.
  private fallbackRuntime(): Promise<FallbackRuntime | undefined> {
    this.fallback ??= this.options.build().catch((error: unknown) => {
      this.options.onBuildError?.(error);
      return undefined;
    });
    return this.fallback;
  }
}
