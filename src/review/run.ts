// CLI decomposition P2.1 (odd/tasks/cli-decomposition.md): the pure stages
// shared by `review()` and `reviewPr()` in cli.ts. A block detector found 28
// verbatim-duplicated blocks (205 lines) between the two orchestrators; they
// walk the same sequence of stages, and `reviewPr` interleaves PR-only ones
// around them. This module extracts the PURE stages only — no `await`, no
// I/O — so each one gets a test and replaces its copy in BOTH orchestrators.
//
// Design rule (accepted 2026-09-16, see the task doc's "Design decision"):
// compose, never unify with a mode flag. Where the two orchestrators diverge
// (the working root, index_ms, ...), the difference is an explicit parameter
// here, never a branch on an `isPr`-shaped flag.
//
// P2.2 (odd/tasks/shared-run-stages.md) adds the run-lifecycle stages below.
// registerActiveRun and the try/finally around runPipeline stay call-site
// owned: their POSITION differs between the orchestrators, not their data.

import { existsSync } from "node:fs";
import path from "node:path";
import { type EffectiveConfig, loadEffectiveConfig } from "#config/config";
import type { ModelsConfig } from "#model/model-name";
import {
  hasSecondHunter,
  type ModelProfile,
  resolveProfile,
  withSecondHunter,
} from "#model/profiles";
import { type ResolvedRoutePlan, removedHunterRoles } from "#model/routing";
import type { CiMode } from "#pr/preflight";
import {
  type FindingsDocument,
  mergeRunEnvelope,
  type Telemetry,
  writeFindings,
} from "#review/findings";
import type { PipelineDeps, PipelineResult } from "#review/pipeline";
import {
  type AgentsDirResolution,
  agentFilePath,
  assertBasenameOnly,
  type CliOptions,
  GENERAL_AGENT_FILE,
  gotchasErrorMessage,
  gotchasUnusableReason,
  type LocalConfig,
  localReviewSpec,
  parseNumstatFiles,
  preflightAgentsDir,
  removedHunterRoleWarning,
  resolveAgentsDir,
  resolvePost,
  resolveSummary,
  SECOND_HUNTER_FILE,
  type SummarySettings,
  withBundledGeneralPrompt,
  withSecondHunterPrompt,
} from "#review/preflight";
import {
  type ParsedAgent,
  type PromptSetIdentity,
  parseAgentFile,
  promptSetIdentity,
} from "#review/prompt-set";
import { type DiffStat, envelopeModel, renderReport } from "#review/report";
import {
  buildCliRoutePlan,
  enforceProviderCapabilityGate,
  enginePromptPath,
  type ProductionRoutePlanResult,
  resolveProductionRoutePlanAtConfirm,
} from "#review/route-preflight";
import {
  effectiveDiffStat,
  evaluateSizeGate,
  type SizeGateConfig,
  type SizeGateVerdict,
} from "#review/size-gate";
import {
  type AgentSpec,
  type ReviewSpec,
  validateReviewSpec,
} from "#review/spec";
import { ClaudeCodeRunner } from "#review/step-runner";
import { resolveEngineAssets } from "../assets";
import { resolveRepoDir } from "../brand-paths";
import { CliError, withRecordClass } from "../errors";
import {
  type AttemptAdmissionGate,
  ConcurrencyAttemptAdmissionGate,
} from "../execution/admission";
import { ConcurrencyLimiter } from "../execution/concurrency-limiter";
import {
  InMemorySpendLedger,
  type SpendLedger,
} from "../execution/spend-limiter";
import {
  createProductionRuntime,
  type ProductionAdmissionContext,
  type ProductionRuntime,
  prepareProductionAdmissionContext,
} from "../production-runtime";
import {
  type RunnerAuthorityResolution,
  resolveRunnerAuthority,
} from "../runner-authority";
import type {
  ClaudeFallbackCredential,
  RunClaudeCredential,
} from "../security/claude-credential";
import {
  type CredentialFallbackOptions,
  CredentialFallbackRunner,
  type FallbackRuntime,
} from "./credential-fallback";

// The codegraph server, and ONLY the codegraph server. Written per run and
// handed to every step together with the runner's --strict-mcp-config: an
// agent's tool surface is a threat model, not a preference, and a registry
// the driver did not write is a channel it does not control. Shared by both
// orchestrators (review() and reviewPr()), which is why it lives here rather
// than in either one's own module.
export const CODEGRAPH_ONLY_MCP_CONFIG = {
  mcpServers: {
    codegraph: {
      type: "stdio" as const,
      command: "codegraph",
      args: ["serve", "--mcp"],
    },
  },
};

export const EMPTY_MCP_CONFIG = { mcpServers: {} };

// Where a non-fatal notice goes by default, beside every other `warning:` line
// a run prints.
function warnOnStderr(line: string): void {
  process.stderr.write(`warning: ${line}\n`);
}

export interface LoadedRunConfig {
  loaded: EffectiveConfig;
  config: LocalConfig;
  summary: SummarySettings;
  post: boolean;
  // The run's model profile, resolved once here from `config.profile`
  // (openai-profile S3). Every route, prompt and pipeline input of the run
  // reads this one value.
  profile: ModelProfile;
}

// Config load + the per-run resolvers read right after it: identical
// in both orchestrators except the root/home they read from (repoRoot +
// os.homedir() in review(), operatorRoot + the hoisted `home` in reviewPr()).
// Callers still own their own `options = { ...options, post, ... }`
// reassignment — reviewPr() folds an extra `yes` field into the same spread,
// and forcing that in here would make this a mode flag instead of an
// explicit parameter.
export async function loadRunConfig(params: {
  root: string;
  home: string;
  configFlag: string | undefined;
  options: Pick<CliOptions, "summary" | "model" | "post">;
  // Where config warnings go. Defaults to stderr, beside every other
  // `warning:` line a run prints.
  warn?: (line: string) => void;
}): Promise<LoadedRunConfig> {
  const loaded = await loadEffectiveConfig({
    root: params.root,
    home: params.home,
    configFlag: params.configFlag,
  });
  const warn = params.warn ?? warnOnStderr;
  for (const line of loaded.warnings) warn(line);
  const config = loaded.effective;
  const summary = resolveSummary(params.options, config);
  const post = resolvePost(params.options, config);
  const chosen = resolveProfile(config.profile);
  const profile =
    config.second_hunter === true ? withSecondHunter(chosen) : chosen;
  return { loaded, config, summary, post, profile };
}

// Shared range guard. Both orchestrators check the same thing right after
// resolving base/head — the copies are byte-identical apart from
// indentation — and both throw before spending anything on a range that
// reviews nothing.
export function assertDistinctRange(baseSha: string, headSha: string): void {
  if (baseSha === headSha) {
    throw new CliError(
      `base and head resolve to the same commit (${headSha}); there is ` +
        "nothing to review",
    );
  }
}

// The repository's review instructions (odd/tasks/review-md.md S2/S3). An
// explicit `--gotchas` flag always wins (resolved against cwd). Otherwise a
// root `REVIEW.md` — the format Claude Code Review reads — and only when it is
// absent `<root>/.crysk/gotchas.md` (or the legacy `.prhero/`). One file is
// effective, never both: a present REVIEW.md that is empty or still a scaffold
// is refused, it does not fall through to gotchas.md (the same rule the ignore
// file keeps, git.ts readBaseRefIgnoreRules). `shadowed` names a gotchas file
// REVIEW.md overrides, so the shells can say it is ignored instead of the
// hunters silently losing it. `path: undefined` means neither file exists:
// the review runs with the default guidance only. `root` is the caller's own
// root — repoRoot in review(), operatorRoot in reviewPr(), repoDir in
// doctor.ts — never resolved here.
export const REVIEW_MD_FILE_NAME = "REVIEW.md";

export interface ReviewInstructions {
  path: string | undefined;
  shadowed?: string;
}

export function resolveReviewInstructions(
  flag: string | undefined,
  root: string,
  exists: (p: string) => boolean = existsSync,
): ReviewInstructions {
  if (flag !== undefined) return { path: path.resolve(flag) };
  const reviewMd = path.join(root, REVIEW_MD_FILE_NAME);
  const gotchas = path.join(resolveRepoDir(root, exists), "gotchas.md");
  if (exists(reviewMd)) {
    return exists(gotchas)
      ? { path: reviewMd, shadowed: gotchas }
      : { path: reviewMd };
  }
  return { path: exists(gotchas) ? gotchas : undefined };
}

// The one line every shell prints when REVIEW.md shadows a gotchas file.
export function shadowedGotchasNotice(shadowed: string): string {
  return `${path.basename(shadowed)} ignored: ${REVIEW_MD_FILE_NAME} takes precedence (${shadowed})`;
}

// What every shell prints when the repo has no instructions file: the run
// still spends, so the absence must not be silent (a misnamed `review.md` or a
// file missing from the default branch would otherwise look like a normal run).
export const NO_INSTRUCTIONS_NOTICE = `no review instructions found (${REVIEW_MD_FILE_NAME} or .crysk/gotchas.md): reviewing with the default guidance only`;

// Byte-identical instructions read + validation in both orchestrators. Neither
// caller reads the text afterward (only the path goes on to the pipeline), so
// this validates and returns nothing. No path is the opt-out (S3) and passes;
// a path whose file is missing — only an explicit `--gotchas` can name one —
// reads as empty and is refused, as it always was.
export async function validateGotchas(
  gotchasPath: string | undefined,
): Promise<void> {
  if (gotchasPath === undefined) return;
  const file = Bun.file(gotchasPath);
  const present = await file.exists();
  const gotchas = present ? await file.text() : "";
  const unusable = gotchasUnusableReason(gotchas);
  if (unusable !== undefined) {
    // The class carries the gate's reason into cli.json (T2d-1). Both reasons render
    // the one gotchas code today; the reason stays on the record for that reason only.
    throw new CliError(gotchasErrorMessage(gotchasPath, unusable, present), {
      cls: { kind: "gotchas", reason: unusable },
    });
  }
}

// Which hunters actually run: every unconditional hunter. A conditional
// (triggered) hunter never does, because no product review supplies trigger
// paths (the pipeline gets `[]`). Refuters are never included — they are a
// different role. Identical in both orchestrators;
// `reviewPr()`'s own `skipDiscovery` short-circuit to `[]` stays a call-site
// concern (a re-review with no delta to discover), not a parameter here.
export function selectActiveHunters(agents: readonly AgentSpec[]): AgentSpec[] {
  return agents.filter((a) => a.role === "hunter" && a.trigger === undefined);
}

// The diff stat, TWICE and on purpose (moved here from review()'s own WHY
// comment when reviewPr()'s copy — which never carried it — started sharing
// this stage):
//
// The GATE counts from `-w --ignore-blank-lines`: a pure formatter sweep
// must not consume the budget, and a file whose every change is whitespace
// drops out of that numstat entirely (verified: git emits no row for it).
//
// The report's DIFF STAT counts from the plain numstat, exclusions applied.
// The hunters are handed diff.patch verbatim, whitespace hunks included, so
// the stat describes what they actually read.
//
// `runGit` arrives as a callback, not an import of `git()` from `#git/git`:
// this module's import surface is deliberately narrowed to review-domain
// modules (see header), and the two orchestrators already run it against
// different roots (repoRoot vs gitDirOwner) — an explicit parameter here,
// never a branch on which mode called it.
export async function computeDiffStatAndSizeGate(params: {
  runGit: (
    args: string[],
  ) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  range: string;
  pathArgs: string[];
  gateConfig: SizeGateConfig;
}): Promise<{ diffStat: DiffStat; sizeGate: SizeGateVerdict }> {
  const numstat = await params.runGit([
    "diff",
    "--numstat",
    params.range,
    ...params.pathArgs,
  ]);
  if (!numstat.ok) {
    throw new CliError(`git diff --numstat failed: ${numstat.stderr}`);
  }
  const gateNumstat = await params.runGit([
    "diff",
    "-w",
    "--ignore-blank-lines",
    "--numstat",
    params.range,
    ...params.pathArgs,
  ]);
  if (!gateNumstat.ok) {
    throw new CliError(`git diff -w --numstat failed: ${gateNumstat.stderr}`);
  }
  return {
    diffStat: effectiveDiffStat(
      parseNumstatFiles(numstat.stdout),
      params.gateConfig.excludeRules,
    ),
    sizeGate: evaluateSizeGate(
      parseNumstatFiles(gateNumstat.stdout),
      params.gateConfig,
    ),
  };
}

// The Telemetry artifact built right after runPipeline returns. Identical in
// both orchestrators except `index_ms`: local mode hardcodes 0 (it neither
// builds nor syncs a codegraph index), PR mode passes the measured build
// time.
export function buildTelemetry(
  result: PipelineResult,
  wallMs: number,
  indexMs: number,
): Telemetry {
  return {
    index_ms: indexMs,
    index_mode: "sync",
    index_disk_mb: 0,
    // Driver-MEASURED elapsed time, never the sum of the steps: hunters run
    // in parallel, so summing their wall clocks reports a number the run
    // never took — and this engine exists to be compared on time and cost.
    wall_ms: wallMs,
    tokens_in: result.usage.tokens_in,
    tokens_out: result.usage.tokens_out,
    tokens_total: result.usage.tokens_total,
    per_agent: result.perAgent,
  };
}

export interface RunFindingsResult {
  doc: FindingsDocument;
  findingsPath: string;
}

// The findings artifact: merge the run envelope, then write it. Identical in
// both orchestrators except `pr` (the schema-legal 0 for "not a PR" in
// review(), the real PR number in reviewPr()). `engine`'s type is read off
// `mergeRunEnvelope`'s own parameter rather than imported from
// `#git/identity` — this module's import surface stays review-domain-only
// (see header); the caller already has an `EngineIdentity` from calling
// `engineIdentity()` itself.
export async function writeRunFindings(params: {
  runDir: string;
  result: PipelineResult;
  pr: number;
  baseSha: string;
  headSha: string;
  options: Pick<CliOptions, "model">;
  agentFiles: Map<string, ParsedAgent>;
  promptSet: PromptSetIdentity;
  engine: Parameters<typeof mergeRunEnvelope>[0]["engine"];
  telemetry: Telemetry;
}): Promise<RunFindingsResult> {
  const doc = mergeRunEnvelope({
    skillOutput: params.result.skillOutput,
    pr: params.pr,
    base_sha: params.baseSha,
    head_sha: params.headSha,
    model: envelopeModel(
      params.options,
      params.agentFiles,
      params.result.routePlan,
    ),
    iteration: 0,
    prompt_set: params.promptSet,
    engine: params.engine,
    sessionFailed: params.result.sessionFailed,
    telemetry: params.telemetry,
  });
  const findingsPath = path.join(params.runDir, "findings.json");
  await writeFindings(findingsPath, doc);
  return { doc, findingsPath };
}

// The report artifact: renderReport + write. Identical in both orchestrators
// except the repo/base/head labels (operator-root basename + `PR #<n>` in
// reviewPr(), repo-root basename + `--head` in review()).
export async function writeRunReport(params: {
  runDir: string;
  doc: FindingsDocument;
  repo: string;
  base: string;
  head: string;
  diffStat: DiffStat;
  droppedPaths: string[];
  result: PipelineResult;
  wallMs: number;
  // S4: the mode the commit status was set under. A PR run passes the mode it
  // resolved; the local review leaves it out, and the closing note is advisory.
  ciMode?: CiMode;
}): Promise<string> {
  const reportPath = path.join(params.runDir, "report.md");
  await Bun.write(
    reportPath,
    renderReport(params.doc, {
      repo: params.repo,
      base: params.base,
      head: params.head,
      diffStat: params.diffStat,
      excludedPaths: params.droppedPaths,
      wallMs: params.wallMs,
      ...(params.ciMode === undefined ? {} : { ciMode: params.ciMode }),
    }),
  );
  return reportPath;
}

export interface ResolvedPromptSet {
  agents: AgentsDirResolution;
  spec: ReviewSpec;
  agentFiles: Map<string, ParsedAgent>;
  promptSet: PromptSetIdentity;
}

// Prompt-set resolution: resolve the agents dir, validate + preflight the
// spec against it, parse every agent file, and compute the prompt set's
// identity (§3.9). Byte-identical in both orchestrators — the block
// detector's largest non-import match (17 lines).
export async function resolvePromptSet(
  options: Pick<CliOptions, "agents">,
  loaded: EffectiveConfig,
  // The run's profile (openai-profile S3), whose prompt set the agents come
  // from (model-profiles S4). Required, so no caller reads the fallback's set
  // by forgetting it; tests may add `promptSets`.
  prompts: NonNullable<Parameters<typeof resolveAgentsDir>[3]> & {
    profile: ModelProfile;
  },
  // Where the two notices that need the spec go. Each orchestrator resolves its
  // prompt set once per run, so each notice prints once.
  warn: (line: string) => void = warnOnStderr,
): Promise<ResolvedPromptSet> {
  const resolved = resolveAgentsDir(options, loaded, undefined, prompts);
  const secondHunter = hasSecondHunter(prompts.profile);
  const spec = validateReviewSpec(localReviewSpec(process.env, secondHunter));
  spec.agents.forEach((agent, i) => {
    assertBasenameOnly(agent.file, i);
  });
  // A custom directory without the general hunter's prompt runs the bundled
  // one, with a warning (withBundledGeneralPrompt).
  const fallback = await withBundledGeneralPrompt(
    resolved,
    spec.agents.map((a) => a.file),
    resolveEngineAssets().bundledAgentFiles[GENERAL_AGENT_FILE],
  );
  const agents = secondHunter
    ? await withSecondHunterPrompt(
        fallback.agents,
        enginePromptPath(SECOND_HUNTER_FILE, prompts),
      )
    : fallback.agents;
  // Removed hunters' leftovers (parity, and the four specialists the general
  // hunter replaced): a file in a custom directory, and a `models.hunter.<key>`
  // role. Neither is an error, neither does anything; each warns once.
  const warnings = [
    ...fallback.warnings,
    ...(await preflightAgentsDir(
      agents,
      spec.agents.map((a) => a.file),
    )),
  ];
  for (const role of removedHunterRoles(loaded.effective.models, spec.agents)) {
    warnings.push(removedHunterRoleWarning(role));
  }
  for (const line of warnings) warn(line);
  const agentFiles = new Map<string, ParsedAgent>();
  for (const agent of spec.agents) {
    // Parsing every agent file now is a preflight too: a malformed
    // frontmatter block must fail here, not three spawned steps later.
    // A failure is the error parseAgentFile threw, with its prompt-set class
    // recorded beside it (T2d-1). It stays a plain Error, not a CliError: main()
    // prints a CliError as one line, and a local run has always let this failure
    // take the uncaught path with its excerpt and stack. Wrapping it in a helper
    // would add a stack frame, so the try stays here.
    let parsed: ParsedAgent;
    try {
      parsed = await parseAgentFile(agentFilePath(agents, agent.file));
    } catch (error) {
      throw withRecordClass(error, { kind: "prompt-set" });
    }
    agentFiles.set(agent.key, parsed);
  }
  // The prompt set's identity (§3.9), computed from the spec's DECLARATION
  // order — the same order the lab's promptSetFingerprint hashes in, so the
  // two sides produce the same string for the same bytes. Reading the list
  // off the bundled map's keys instead would move every fingerprint ever
  // recorded, silently — the digest still looks valid.
  const promptSet = await promptSetIdentity(
    agents.dir,
    spec.agents.map((a) => agentFilePath(agents, a.file)),
    // A bundled set has no directory basename to be named after. "default"
    // is what dev and npm derive from prompts/default, so the same prompt
    // set names itself identically in all three runtimes. A profile's prompt
    // set merged over it (model-profiles S4) is named after that set, the way
    // a person's set is named after its directory.
    agents.promptSet ?? (agents.kind === "bundled" ? "default" : undefined),
  );
  return { agents, spec, agentFiles, promptSet };
}

// Byte-identical MCP registry write in both orchestrators; only the
// `codegraphAvailable` check (which config to write) differs upstream.
export async function writeMcpConfig(
  mcpConfigPath: string,
  codegraphAvailable: boolean,
): Promise<void> {
  await Bun.write(
    mcpConfigPath,
    `${JSON.stringify(
      codegraphAvailable ? CODEGRAPH_ONLY_MCP_CONFIG : EMPTY_MCP_CONFIG,
      null,
      2,
    )}\n`,
  );
}

// Whether the person chose the routing (openai-profile S5): `models` or a
// `profile`. Either one makes a route plan that fails to build fatal, rather
// than a fallback to the no-plan run, which runs the fallback profile's
// models: a person who chose a profile must never get another one silently.
export function routingConfigured(
  config: Pick<LocalConfig, "models" | "profile">,
): boolean {
  return config.models !== undefined || config.profile !== undefined;
}

// Production route resolution: identical in both orchestrators except the
// workspace root and (reviewPr()'s skipped-discovery re-review only) the
// summarizer/consolidate/materiality enable overrides. Named distinctly from
// resolveProductionRoutePlanAtConfirm (#review/route-preflight), which this
// wraps — `resolveProductionRoute` reads as a near-duplicate of that name at
// a glance, which is exactly the confusion a shared wrapper should not add.
export async function resolvePipelineRoute(params: {
  modelsConfigured: boolean;
  workspaceRoot: string;
  spec: ReviewSpec;
  options: CliOptions;
  agentFiles: Map<string, ParsedAgent>;
  // isBundledAgentsDir (#review/route-preflight) of the run's agents.
  bundledAgents: boolean;
  models: ModelsConfig | undefined;
  // The run's profile, resolved once from the config (openai-profile S3).
  profile: ModelProfile;
  summary: SummarySettings;
  summarizerEnabled?: boolean;
  consolidateEnabled?: boolean;
  materialityEnabled?: boolean;
  findingCheckEnabled?: boolean;
  // S5: the run's Claude credential, chosen once at run start. Required (undefined
  // spelled out) so tsc keeps every caller handing it over: dropping it would compile
  // and silently admit on the process env. A dry run passes undefined: it
  // authenticates nothing (like the capability gate it skips), so it is never
  // refused for a credential and admits on the process env.
  claudeRun: RunClaudeCredential | undefined;
}): Promise<ProductionRoutePlanResult | undefined> {
  return resolveProductionRoutePlanAtConfirm({
    modelsConfigured: params.modelsConfigured,
    workspaceRoot: params.workspaceRoot,
    ...(params.claudeRun === undefined
      ? { checkCredentials: false }
      : { claudeRun: params.claudeRun }),
    buildRoutePlan: () =>
      buildCliRoutePlan({
        spec: params.spec,
        options: params.options,
        agentFiles: params.agentFiles,
        bundledAgents: params.bundledAgents,
        models: params.models,
        profile: params.profile,
        summary: params.summary,
        summarizerEnabled: params.summarizerEnabled,
        consolidateEnabled: params.consolidateEnabled,
        materialityEnabled: params.materialityEnabled,
        findingCheckEnabled: params.findingCheckEnabled,
      }),
  });
}

// The capability gate: identical in both orchestrators except the workspace
// root. Wraps enforceProviderCapabilityGate (#review/route-preflight),
// unpacking the same three productionAdmission-derived fields both callers
// pass it.
export async function enforceCapabilityGate(params: {
  routePlan: ResolvedRoutePlan | undefined;
  workspaceRoot: string;
  runnerAuthority: RunnerAuthorityResolution;
  productionAdmission: ProductionAdmissionContext | undefined;
}): Promise<void> {
  await enforceProviderCapabilityGate({
    routePlan: params.routePlan,
    workspaceRoot: params.workspaceRoot,
    runnerAuthority: params.runnerAuthority,
    authorityOptions: params.productionAdmission?.authorityOptions,
    admissionRegistry: params.productionAdmission?.registry,
    productionEvidence: params.productionAdmission?.evidence,
  });
}

// The max_concurrent_steps cap, as the production runtime's admission gate.
// Undefined means no gate is constructed at all, so an unset cap is today's
// unlimited behavior byte for byte. The cap is one number for both bucket and
// global ceilings: pr-hero's steps all share one provider's concurrency
// budget (OpenCode's aiand allows 10 in-flight; 14 simultaneous requests drew
// HTTP 429 with x-ratelimit-policy: concurrency, which surfaced as
// UnknownError and lost refuters), so there is no per-bucket split to honor.
//
// The gate is cap-only: it omits `reportUnconfirmedRemote`, so an attempt
// whose abort the provider never confirmed does not trip the limiter's
// permanent bucket breaker. Every bucket here is the one shared bucket, so a
// breaker would refuse every remaining step of the review after one watchdog
// timeout. Fencing unconfirmed spend is the spend ledger's job, and it
// already fences a metered bucket on `unresolved_remote`; a concurrency cap
// must not add a second fence the run never had without it.
export function admissionGateFor(
  maxConcurrentSteps?: number,
): AttemptAdmissionGate | undefined {
  if (maxConcurrentSteps === undefined) return undefined;
  const gate = new ConcurrencyAttemptAdmissionGate(
    new ConcurrencyLimiter({
      bucketCeiling: maxConcurrentSteps,
      globalCeiling: maxConcurrentSteps,
    }),
  );
  return { acquire: (input) => gate.acquire(input) };
}

export interface PreparedPipelineRunner {
  productionRuntime: ProductionRuntime | undefined;
  // Present when the run may move to another Claude credential: the caller's
  // `finally` disposes it beside `productionRuntime`, and its record() goes in
  // the run's report.
  credentialFallback?: CredentialFallbackRunner;
  deps: PipelineDeps;
}

// The run's permitted Claude credential fallback (plan time: the credential the
// resolver kept, and the permit's verdict). The shells' notices ride along.
export interface RunCredentialFallback {
  readonly from: NonNullable<RunClaudeCredential["kind"]>;
  readonly credential: ClaudeFallbackCredential;
  readonly onSwitch?: CredentialFallbackOptions["onSwitch"];
  readonly onBuildError?: CredentialFallbackOptions["onBuildError"];
  // The permit's reason when it refused the move: the wrapper then only says
  // why, on the first spent quota, and never builds the fallback.
  readonly refused?: string;
  readonly onRefused?: CredentialFallbackOptions["onRefused"];
}

// The fallback credential's runtime, built the way the run's first one is: the
// same plan admitted on the fallback's env and kind, or, on the legacy no-plan
// path, a ClaudeCodeRunner on that env. The OpenCode broker pool, secret names
// and free-model verdicts of the first admission are reused, so the second one
// re-probes nothing it already knows.
async function buildFallbackRuntime(params: {
  routePlan: ResolvedRoutePlan | undefined;
  productionAdmission: ProductionAdmissionContext | undefined;
  workspaceRoot: string;
  credential: ClaudeFallbackCredential;
  signal: AbortSignal;
  attemptAdmissionGate: AttemptAdmissionGate | undefined;
  spendLedger: SpendLedger;
}): Promise<FallbackRuntime> {
  const gate =
    params.attemptAdmissionGate === undefined
      ? {}
      : { attemptAdmissionGate: params.attemptAdmissionGate };
  if (
    params.routePlan === undefined ||
    params.productionAdmission === undefined
  ) {
    const authority = await resolveRunnerAuthority({
      workspaceRoot: params.workspaceRoot,
      env: params.credential.env,
      claudeCredential: params.credential.kind,
    });
    if (authority.error !== undefined) {
      throw new CliError(`execution authority unavailable: ${authority.error}`);
    }
    return {
      runner: new ClaudeCodeRunner({
        ...authority.runnerOptions,
        signal: params.signal,
        ...gate,
      }),
      dispose: async () => {},
    };
  }
  const first = params.productionAdmission.authorityOptions;
  const admission = await prepareProductionAdmissionContext({
    workspaceRoot: params.workspaceRoot,
    plan: params.routePlan,
    env: params.credential.env,
    claudeCredential: params.credential.kind,
    ...(first.openCodeSecretNames === undefined
      ? {}
      : { openCodeSecretNames: first.openCodeSecretNames }),
    ...(first.openCodeBrokerFor === undefined
      ? {}
      : { openCodeBrokerFor: first.openCodeBrokerFor }),
    ...(params.productionAdmission.freeModelProbe === undefined
      ? {}
      : { freeModelProbe: params.productionAdmission.freeModelProbe }),
  });
  if ("error" in admission) {
    throw new CliError(`fallback admission failed: ${admission.error}`);
  }
  const runtime = await createProductionRuntime({
    ...admission.authorityOptions,
    plan: params.routePlan,
    workspaceRoot: params.workspaceRoot,
    registry: admission.registry,
    evidence: admission.evidence,
    ...(admission.freeModelProbe === undefined
      ? {}
      : { freeModelProbe: admission.freeModelProbe }),
    mode: "production",
    signal: params.signal,
    spendLedger: params.spendLedger,
    ...gate,
  });
  return { runner: runtime.runner, dispose: () => runtime.dispose() };
}

// The run-lifecycle core (Target 1 + Target 3): create the production
// runtime when a route plan + admission are present (else `undefined`, the
// legacy path), then build the runPipeline's second argument around it — the
// production runtime's runner, or a fresh ClaudeCodeRunner sharing the
// ceiling's signal. Byte-identical logic in both orchestrators; only the
// workspace root differs. `productionRuntime` rides back out alongside
// `deps` because each caller's own `finally` disposes it — that ordering
// stays call-site-owned (see this module's header).
export async function prepareRunnerForRoute(params: {
  routePlan: ResolvedRoutePlan | undefined;
  productionAdmission: ProductionAdmissionContext | undefined;
  workspaceRoot: string;
  runnerAuthority: RunnerAuthorityResolution;
  ceilingController: AbortController;
  onProgress: PipelineDeps["onProgress"];
  maxConcurrentSteps?: number;
  // The permitted Claude credential fallback (credential-fallback.ts). Absent
  // runs exactly as before: no wrapper, the same runner.
  credentialFallback?: RunCredentialFallback;
}): Promise<PreparedPipelineRunner> {
  const attemptAdmissionGate = admissionGateFor(params.maxConcurrentSteps);
  // One ledger for the run, shared with a fallback runtime built later.
  const spendLedger = new InMemorySpendLedger();
  const productionRuntime =
    params.routePlan === undefined || params.productionAdmission === undefined
      ? undefined
      : await createProductionRuntime({
          ...params.productionAdmission.authorityOptions,
          plan: params.routePlan,
          workspaceRoot: params.workspaceRoot,
          registry: params.productionAdmission.registry,
          evidence: params.productionAdmission.evidence,
          // #182 follow-up: without this the admission may decide
          // free-server while the bindings stay metered, and the runtime's
          // own guard refuses the divergence — both or neither.
          ...(params.productionAdmission.freeModelProbe === undefined
            ? {}
            : { freeModelProbe: params.productionAdmission.freeModelProbe }),
          mode: "production",
          signal: params.ceilingController.signal,
          spendLedger,
          // Absent when no cap is configured: the runtime then gets no gate,
          // exactly as before this key existed.
          ...(attemptAdmissionGate === undefined
            ? {}
            : { attemptAdmissionGate }),
        });
  const primary =
    productionRuntime !== undefined
      ? productionRuntime.runner
      : new ClaudeCodeRunner({
          ...params.runnerAuthority.runnerOptions,
          signal: params.ceilingController.signal,
          ...(attemptAdmissionGate === undefined
            ? {}
            : { attemptAdmissionGate }),
        });
  const fallback = params.credentialFallback;
  const credentialFallback =
    fallback === undefined
      ? undefined
      : new CredentialFallbackRunner(primary, {
          from: fallback.from,
          to: fallback.credential.kind,
          // One concurrency cap across both runtimes: the run's steps share
          // it whichever credential they run on.
          build: () =>
            buildFallbackRuntime({
              routePlan: params.routePlan,
              productionAdmission: params.productionAdmission,
              workspaceRoot: params.workspaceRoot,
              credential: fallback.credential,
              signal: params.ceilingController.signal,
              attemptAdmissionGate,
              spendLedger,
            }),
          cancelled: () => params.ceilingController.signal.aborted,
          ...(fallback.onSwitch === undefined
            ? {}
            : { onSwitch: fallback.onSwitch }),
          ...(fallback.onBuildError === undefined
            ? {}
            : { onBuildError: fallback.onBuildError }),
          ...(fallback.refused === undefined
            ? {}
            : { refused: fallback.refused }),
          ...(fallback.onRefused === undefined
            ? {}
            : { onRefused: fallback.onRefused }),
        });
  return {
    productionRuntime,
    ...(credentialFallback === undefined ? {} : { credentialFallback }),
    deps: {
      runner: credentialFallback ?? primary,
      ...(productionRuntime !== undefined
        ? {
            transportRegistry: productionRuntime.registry,
            ...(productionRuntime.evidence === undefined
              ? {}
              : { admissionEvidence: productionRuntime.evidence }),
          }
        : {}),
      ceilingController: params.ceilingController,
      onProgress: params.onProgress,
    },
  };
}
