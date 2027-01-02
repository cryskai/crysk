import type { Effort } from "#model/catalog";
import type {
  CredentialKind,
  ExecutableAllowlistEntry,
  ExecutableDenialCode,
  ProviderCapabilityReport,
  RunnerBackend,
  VerifiedExecutable,
} from "#model/provider-capabilities";
import type { StepSpec } from "#review/step-runner";
import type { CredentialBroker } from "../security/credential-broker";
import type { WorkspaceDenialCode } from "../security/workspace-read-broker";
import type { ModelUsageCounts } from "./usage-facts";
import type {
  NormalizedTokens,
  NormalizedUsage,
  UsageBillingMode,
} from "./usage-normalized";

export type {
  CredentialKind,
  ExecutableAllowlistEntry,
  ExecutableDenialCode,
  ProviderCapabilityReport,
  RunnerBackend,
  VerifiedExecutable,
  WorkspaceDenialCode,
};

export type DenialCode = WorkspaceDenialCode | ExecutableDenialCode;

// Which backend runs a step, and what it is sent. `modelSnapshot` is the wire
// model (the Claude CLI's `--model`, OpenCode's model id) and the name
// pipeline.json has always recorded. There is no gateway any more: a model
// name says its backend (odd/tasks/role-model-routing.md S3).
export interface ResolvedModelRoute {
  readonly backend: RunnerBackend;
  readonly provider: string;
  readonly modelFamily: string;
  readonly modelSnapshot: string;
  readonly modelVariant?: string;
}

// Whether a route's backend is sent an effort (S7), the ONE answer every
// report's `effort_applied` reads. The Claude CLI always gets `--effort`.
// OpenCode gets one only as the model variant a `models` entry's effort sets;
// with no entry effort it is sent no variant (D1) and runs at the provider's
// default, so nothing the engine asked for was applied. "Applied" means passed
// to the backend: the Claude CLI clamps a level the model lacks and reports
// nothing back.
export function effortApplied(route: ResolvedModelRoute): boolean {
  return (
    route.backend === "claude-code" ||
    (route.backend === "opencode" && route.modelVariant !== undefined)
  );
}

export interface IsolationProjection {
  readonly credentialProjectionId: string;
  readonly env: Readonly<Record<string, string>>;
  readonly syntheticHome: string;
  readonly syntheticConfigHome: string;
  readonly syntheticTmp: string;
  readonly verifiedBinaryPath: string;
  // The sha256 the executable authority verified for that path, when it ran.
  // Attempt evidence records it instead of reading the binary again: parallel
  // hunters re-reading a ~274 MB binary under a short abort lost the race and
  // left their evidence without a hash (rejected as an identity mismatch).
  readonly verifiedBinarySha256?: string;
}

export interface TransportRequest {
  readonly sessionId: string;
  readonly attempt: number;
  readonly route: ResolvedModelRoute;
  // The model string the step asked for (StepSpec.model), kept for evidence.
  // What a provider receives is the route's: `route.modelSnapshot` is the
  // Claude CLI's `--model` (claudeCliModel) and OpenCode's model id.
  readonly executionModel: string;
  // The effort the engine asked for (StepSpec.effort), always present. Only
  // the Claude Code transport can APPLY it (`--effort`); a backend that cannot
  // still receives it so the evidence can record intent beside the fact that
  // it was not applied.
  readonly effort: Effort;
  readonly systemPromptPath: string;
  readonly systemPromptSha256: string;
  readonly userPrompt: string;
  readonly cwd: string;
  readonly tools: readonly string[];
  // Folders the agent may read besides `cwd`. Claude CLI only: OpenCode
  // rejects any read outside `cwd`.
  readonly readDirs?: readonly string[];
  readonly mcpConfigPath?: string;
  readonly isolation: IsolationProjection;
}

export interface ProviderTerminalProof {
  readonly eventId: string;
  readonly providerStatus: string;
  readonly providerObservedAt: string;
  readonly exitCode?: number;
  readonly signal?: string;
}

export interface ProviderEventBase {
  readonly sessionId: string;
  readonly attempt: number;
  readonly seq: number;
  readonly observedAt: string;
}

export type ProviderEvent =
  | (ProviderEventBase & { readonly type: "delta"; readonly text: string })
  | (ProviderEventBase & {
      readonly type: "usage";
      readonly mode: "snapshot" | "delta";
      readonly final: boolean;
      // D1-08 PR2 (§8): a streamed usage UPDATE, not a full snapshot — only
      // the leaves this event actually reports are present.
      // `applyUsageUpdate` (usage-normalized.ts) folds a sequence of these
      // through the same snapshot/delta state machine.
      readonly usage: Partial<NormalizedTokens>;
    })
  | (ProviderEventBase & {
      readonly type: "diagnostic";
      readonly level: "info" | "warn" | "error";
      readonly message: string;
    })
  | (ProviderEventBase & { readonly type: "heartbeat" })
  | (ProviderEventBase & {
      readonly type: "terminal";
      readonly origin: "provider" | "transport" | "harness";
      readonly proof?: ProviderTerminalProof;
      readonly status: "completed" | "failed" | "cancelled";
      readonly integrity: TransportOutcome["protocolIntegrity"];
    });

export interface AsyncEventSink {
  push(event: ProviderEvent): Promise<"accepted" | "closed">;
  close(): void;
}

// #175 half 2, 2026-09-02. WHICH model(s) the provider actually ran, as the
// provider reported them — not as we asked for them.
//
// WHY this exists at all: the engine used to assert a model version up front,
// from a hardcoded alias -> snapshot mapping that nothing verified (see the
// #175 note atop model/catalog.ts). The Claude CLI has been reporting the
// truth in its `modelUsage` block the whole time and we discarded it.
//
// WHY it is a LIST and not "the model that ran": verified live 2026-09-02, a
// single `--model sonnet` invocation reported TWO models — the requested
// sonnet snapshot AND `claude-haiku-4-5-20251001`, which the CLI uses for its
// own internal work. Collapsing that to a scalar would be a new false
// provenance claim replacing the one #175 removed. Nothing may assume the
// requested model appears here, or that exactly one entry does.
//
// `model` is the exact snapshot the provider keyed the entry on;
// `canonicalModel` is the family it reported for that snapshot, absent when
// the provider did not say. Neither is derived, defaulted, or cross-checked
// against the route — a mismatch between what we asked for and what ran is a
// FACT to record, and reconciling it here would erase it.
export interface ObservedModel {
  readonly model: string;
  readonly canonicalModel?: string;
}

export interface DiagnosticEvidence {
  readonly schema: string;
  readonly status: "complete" | "incomplete" | "unavailable";
  readonly redactedJson: string;
}

export interface TransportOutcome {
  readonly diagnosticEvidence?: DiagnosticEvidence;
  // A cause the transport holds as a typed fact, not as witness text. resolveFailureCause
  // consults it before the witness classifier, so a fact the stderr witness could only
  // spell keeps its own cause instead of the runtime's generic one.
  readonly failureCause?: TransportFailureCause;
  // One short line saying WHY the attempt failed, in the provider's own words, when the
  // transport holds them as a fact (the Claude CLI's API-error envelope). It travels to
  // the CLI record so the PR can name the real cause; the harness copies it from the final
  // attempt's outcome. Absent on a success and when the transport has nothing to say.
  readonly failureDetail?: string;
  // The cause behind failureDetail, as a typed fact, when the OpenCode transport diagnosed
  // one. Set exactly when failureDetail is, and from the same value, so the two never
  // disagree. OPTIONAL and additive: a transport that cannot tell (the Claude CLI, always)
  // leaves it out, and the harness and the CLI record copy it only when present.
  readonly opencodeCause?: OpenCodeFailureCause;
  // The secret the failed attempt ran on, when the transport can tell: a CI run names it
  // so the fix says WHICH secret to replace or top up. The per-token variables win over
  // CLAUDE_CODE_OAUTH_TOKEN in the CLI (see credentialOf in the Claude transport).
  readonly failureCredential?: FailureCredential;
  readonly completion: "success" | "failed" | "cancelled";
  readonly protocolIntegrity:
    | "verified"
    | "truncated"
    | "malformed"
    | "overflow"
    | "unverified";
  readonly terminalProof?: ProviderTerminalProof;
  readonly finalText: string;
  // D1-08 PR2 (§8): normalized disjoint usage leaves, not the legacy flat
  // shape. `projectLegacyUsage` (usage-normalized.ts) is the ONLY bridge back
  // to `SessionUsage`, applied at the `runPipeline` return boundary.
  readonly usage: NormalizedUsage;
  readonly stderrTail: string;
  // #126: the transport's OWN diagnostics — counts and tallies that describe
  // how the transport observed the attempt, not what the provider said.
  // `stderrTail` is the classification witness and its declared meaning is
  // "the provider's words"; finalText is already excluded from it for exactly
  // that reason, and our own text is the same hazard from the other
  // direction. Measured, not guessed: a `429` poll-timeout count classified
  // `rate_limit` and a `503` one `network_transient` on the transport's own
  // patterns, while the legacy classifier's unanchored `502|503|529` turned
  // `1502` into a transient too — and the prose "poll round(s) timed out"
  // matched the legacy `timed out` pattern at EVERY count, deterministically.
  // This channel exists so those facts stay visible in the attempt log
  // without any classifier being able to read them. Nothing may classify off
  // it; every witness pattern lives on `stderrTail` alone.
  readonly diagnosticsTail?: string;
  // #214: how many provider tool-call parts this attempt observed.
  // `undefined` — never a fabricated 0 — when the transport cannot observe
  // tools, because 0 is the claim "we looked and the model issued none" and
  // absence is the honest shape for "we were told nothing" (the same rule
  // `observedModels` follows one field down). OpenCode stamps the count
  // after a session actually ran, including 0. Claude Code derives it from
  // the CLI result's `num_turns` (#299), as a lower bound that is exact on
  // zero versus nonzero, and omits it when `num_turns` is not an integer >= 1.
  readonly toolInvocations?: number;
  // #175 half 2: the models the provider says it ran. `undefined` — never
  // `[]` — when the provider reported nothing, because an empty list is the
  // claim "we looked and nothing ran" and absence is the honest shape for
  // "we were told nothing" (the same rule `normalizeUnavailableUsage` follows
  // for tokens one field up).
  //
  // WHERE THIS STOPS, stated here so the next reader does not assume more
  // wiring than exists: the ONLY consumer is the per-attempt log written by
  // `writeAttemptLog` (harness.ts). It is deliberately NOT folded into
  // `NormalizedUsage` — that is §8's numeric contract, summed field-by-field
  // by `sumNormalizedUsage` into a run-level rollup, and a list of names
  // needs union-with-dedup semantics that would have to be designed rather
  // than assumed. It therefore does not reach `StepResult`, `per_agent`,
  // `pipeline.json`, or the terminal report. Wiring it to provenance is a
  // separate slice; parsing it and making it readable is this one.
  readonly observedModels?: readonly ObservedModel[];
  // platform-owned-cost T6: the provider's own token totals per model it ran (the Claude CLI's
  // `modelUsage`), already split into the platform's disjoint leaves. The harness subtracts the
  // session transcript's requests from them, so what the transcript lost or never held (a side
  // model) is still reported. Absent, never `[]`, when the provider printed none, as above.
  readonly modelUsage?: readonly ModelUsageCounts[];
  readonly timedOut?: boolean;
  readonly exitCode?: number;
}

// The secret a failed attempt ran on (see TransportOutcome.failureCredential).
//
// A Claude route names the Claude CLI's own variable; in the action the CI texts map it
// to the CRYSK_CLAUDE_* secret that filled it. The CI record mirrors this list in
// src/ci/outcome.ts, tied by `satisfies`.
export type ClaudeFailureCredential =
  | "ANTHROPIC_API_KEY"
  | "ANTHROPIC_AUTH_TOKEN"
  | "CLAUDE_CODE_OAUTH_TOKEN";
// An OpenCode route names its CRYSK_OPENCODE_* secret directly (S7): the name is per
// provider, built by opencodeSecretName (src/ci/crysk-secrets.ts) from the route's
// provider and credential kind. The CI record checks it against that grammar.
export type OpenCodeFailureCredential =
  | `CRYSK_OPENCODE_${string}_API_KEY`
  | `CRYSK_OPENCODE_${string}_OAUTH`;
export type FailureCredential =
  | ClaudeFailureCredential
  | OpenCodeFailureCredential;

// Why an OpenCode step produced nothing usable, when the transport can tell. It is the
// transport's own observation of the server and the provider, never parsed from text, and
// it is NOT a TransportFailureCause: it travels as the one-line
// TransportOutcome.failureDetail (opencodeFailureDetail in the transport) AND as the typed
// TransportOutcome.opencodeCause, so the retry policy, which reads the cause and the
// witness, behaves exactly as it did before.
//
// WHY a CLOSED union, and why a CI record carries it as a field: the CI advice names a fix
// per cause, and the detail is text (the retry message is the provider's own words), so
// reading the cause back out of the text would make a rewording of a detail silently change
// the advice. Adding a member is therefore a contract change for the record's reader
// (src/ci/outcome.ts keeps its own lookup, tied to this union by `satisfies`) and for the
// catalog variant the publisher picks by the member's name.
//
//   server_unresponsive  its HTTP endpoints stopped answering (the wedge)
//   server_exited        the launched process exited on its own during the step
//   provider_retrying    the session's last status was a provider retry
//   provider_quiet       the server answered, nothing was retrying, and no content came
export type OpenCodeFailureCause =
  | "server_unresponsive"
  | "server_exited"
  | "provider_retrying"
  | "provider_quiet";

export type TransportFailureCause =
  | "auth_invalid"
  | "quota_exhausted"
  | "rate_limit"
  | "network_transient"
  | "protocol_truncation"
  | "protocol_mismatch"
  | "protocol_overflow"
  | "output_limit_exceeded"
  | "context_window_exceeded"
  | "safety_refusal"
  | "provider_configuration_invalid"
  | "model_unavailable"
  | "missing_provider_record"
  | "runtime_unavailable"
  | "remote_abort_unconfirmed";

// Every TransportFailureCause as a runtime lookup. The `satisfies` clause fails tsc
// when a cause joins the union and is missing here, and when a key is not a cause.
const TRANSPORT_FAILURE_CAUSE_LOOKUP = {
  auth_invalid: true,
  quota_exhausted: true,
  rate_limit: true,
  network_transient: true,
  protocol_truncation: true,
  protocol_mismatch: true,
  protocol_overflow: true,
  output_limit_exceeded: true,
  context_window_exceeded: true,
  safety_refusal: true,
  provider_configuration_invalid: true,
  model_unavailable: true,
  missing_provider_record: true,
  runtime_unavailable: true,
  remote_abort_unconfirmed: true,
} satisfies Record<TransportFailureCause, true>;

export function isTransportFailureCause(
  value: unknown,
): value is TransportFailureCause {
  return (
    typeof value === "string" &&
    Object.hasOwn(TRANSPORT_FAILURE_CAUSE_LOOKUP, value)
  );
}

// #150 (built on #149's server-lifetime OpenCode credential fix). Declares
// whether a `ProviderTransport` consumes `StepExecutionHarness.run`'s
// per-STEP credential projection — the one `credentialBroker.project()`
// materializes, writes to disk, and destroys once per attempt, and hands
// the transport as `TransportRequest.isolation` (harness.ts ~728-808).
//
// "per-step" (or the field left undeclared) means "yes, this transport
// reads `request.isolation.env`/`verifiedBinaryPath`, so keep projecting" —
// today's only behaviour, and the FAIL-SAFE default: a transport nobody
// updated to declare itself still gets protected credentials rather than
// silently running on whatever `buildChildEnv` passes through.
//
// "server-lifetime" means the transport's OWN process already owns
// credential protection for its whole run, independent of any one step
// (the OpenCode SDK transport's server, launched once and brokered by
// `OpenCodeAuthBroker`/`OpenCodeFreeBroker` per #149) — it never reads
// `isolation` at all. Declaring it lets the harness skip the per-step
// projection for that transport entirely: no broker call, no auth file
// written and destroyed for nothing, and no `missing_subscription_record`
// degrade warning for a projection that was never attempted (#150's
// finding: that projection had no consumer and its absence was mislabeled
// as an "operator-env-fallback", implying a degrade that never happened).
export type CredentialProjectionConsumption = "per-step" | "server-lifetime";

export interface ProviderTransport {
  readonly backend: RunnerBackend;
  readonly billingMode?: UsageBillingMode;
  readonly admissionIdentity?: {
    readonly executable: string;
    readonly provider: string;
  };
  readonly cancellationSemantics?: "process-exit" | "provider-proof";
  // #150: absent = "per-step" (fail-safe default, see
  // `CredentialProjectionConsumption` above). A FUTURE transport that starts
  // reading `isolation.env` must declare "per-step" explicitly or it would
  // silently run unprotected the moment some OTHER transport's declaration
  // taught the harness to skip.
  readonly credentialProjection?: CredentialProjectionConsumption;
  readonly defaultRoute?: ResolvedModelRoute;
  capabilities(): Promise<ProviderCapabilityReport>;
  execute(
    request: TransportRequest,
    context: {
      readonly signal: AbortSignal;
      readonly events: AsyncEventSink;
    },
  ): Promise<TransportOutcome>;
  classifyFailure(outcome: TransportOutcome): TransportFailureCause | undefined;
}

export interface StepAdmissionGate {
  admit(spec: StepSpec): Promise<void> | void;
}

export interface AuthEvent {
  readonly kind: "workspace" | "executable";
  readonly status: "approved" | "denied";
  readonly reason?: string;
}

export type BillingMode = "subscription" | "metered";

export interface EnvironmentPolicy {
  readonly syntheticHome: boolean;
  readonly workspaceReadBroker: boolean;
}

export interface ToolPolicy {
  readonly allowMapOnly: boolean;
  readonly deniedTools: readonly string[];
}

export interface McpPolicy {
  readonly codegraphOnly: boolean;
  readonly verifiedConfigRequired: boolean;
}

export interface VerifiedExecutableStatus {
  readonly resolved: boolean;
  readonly absolutePath?: string;
  readonly sha256?: string;
  readonly reason?: string;
}

export interface AuthProjectionFacts {
  readonly kind: CredentialKind;
  readonly projectionReady: boolean;
  readonly probe: "passed" | "failed" | "not_run";
}

export interface EnvironmentFacts {
  readonly syntheticHome: boolean;
  readonly enumeratedPassthrough: boolean;
}

export interface IsolationFacts {
  readonly workspaceReadBroker: boolean;
  readonly codegraphPolicy: boolean;
}

export interface ToolMcpFacts {
  readonly allowMapEnforced: boolean;
  readonly mcpIntegrityChecked: boolean;
}

export interface ProtocolFacts {
  readonly terminalProof: boolean;
  readonly boundedEvents: boolean;
  readonly usageMode: "snapshot" | "delta" | "none";
}

export interface UsageFacts {
  readonly normalized: boolean;
}

export interface ExactBindingCapabilityReport {
  readonly routeKey: string;
  readonly backend: RunnerBackend;
  readonly sdk: { readonly available: boolean; readonly version?: string };
  readonly binary: VerifiedExecutableStatus;
  readonly auth: AuthProjectionFacts;
  readonly environment: EnvironmentFacts;
  readonly isolation: IsolationFacts;
  readonly toolsMcp: ToolMcpFacts;
  readonly protocol: ProtocolFacts;
  readonly usage: UsageFacts;
  readonly billing: {
    readonly mode: BillingMode;
    // False when the credential class could not be determined. The exact
    // contract's `mode` is binary, so an unknown class narrows into
    // "subscription" there; this flag is what keeps that narrowing honest
    // (an unknown class is a blocking preflight result,
    // `exactBindingCapabilityIssues`).
    readonly modeKnown: boolean;
  };
}

export interface RuntimeBindingCredential {
  readonly kind: CredentialKind;
  readonly ref: string;
  readonly broker?: CredentialBroker;
  readonly bucketId: string;
}

export interface RuntimeBinding {
  readonly key: string;
  readonly route: ResolvedModelRoute;
  readonly executable: VerifiedExecutable;
  readonly credential: RuntimeBindingCredential;
  readonly environment: EnvironmentPolicy;
  readonly tools: ToolPolicy;
  readonly mcp: McpPolicy;
  readonly admissionIdentity?: {
    readonly executable: string;
    readonly provider: string;
  };
  readonly cancellationSemantics?: "process-exit" | "provider-proof";
  readonly defaultRoute?: ResolvedModelRoute;
  capabilities(): Promise<ExactBindingCapabilityReport>;
  acquire(
    isolation: IsolationProjection,
    registry: {
      get(backend: RunnerBackend): ProviderTransport;
    },
  ): Promise<TransportLease>;
}

export interface TransportLease {
  readonly transport: ProviderTransport;
  dispose(): Promise<void>;
}
