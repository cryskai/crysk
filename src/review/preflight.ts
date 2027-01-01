// Everything local mode (ROADMAP B0) must decide BEFORE it is allowed to
// spend money, expressed as pure functions so it is all testable offline.
// The CLI in cli.ts is the I/O shell around these; nothing here touches the
// filesystem, git, or the network — a preflight that needs a live repo to be
// tested is a preflight that gets tested once, live, at $10 a go.

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CI_REVIEW_POLICY_MODES,
  type CiReviewPolicyMode,
} from "#ci/review-policy";
import type { EffectiveConfig } from "#config/config";
import {
  ModelNameError,
  type ModelsConfig,
  parseModelsConfig,
} from "#model/model-name";
import {
  FALLBACK_PROFILE,
  type ModelProfile,
  profileIdProblem,
  profileJudgeModels,
  profileModelAlias,
  profileRoute,
  resolveProfile,
  SECOND_HUNTER_KEY,
} from "#model/profiles";
import { judgeModelChoice } from "#model/routing";
import { POST_MIN_SEVERITIES, type PostMinSeverity } from "#pr/post-floor";
import {
  type ProfilePromptSets,
  profilePromptSet,
  type SuspicionPrior,
} from "#review/prompt-set";
import { type AgentSpec, isSafeSlug, type ReviewSpec } from "#review/spec";
import {
  type TriageTag,
  type TriageVerdict,
  VERDICT_REQUIRED_TAGS,
} from "#triage/triage";
import { type EngineAssets, resolveEngineAssets } from "../assets";
import { type BrandEnvValue, readBrandEnv } from "../brand";
import { REPO_DIR_NAME } from "../brand-paths";
// CliError/CliUsageError and the git/ref pure helpers used to be DEFINED here
// and imported by value into git.ts — the bottom layer depending on a
// review-domain module. They live in ../errors and ../git/refs; this file
// imports only the ones it uses itself.
import { CliError, CliUsageError, withUsageClass } from "../errors";
import { DEFAULT_BASE_REF, listPaths } from "../git/refs";
import { redactConfigValue } from "../security/redact";
// review/size-gate.ts imports only a TYPE from here, so this is not a runtime
// cycle — the type import is erased and size-gate has no load-time
// dependency on this module.
import { DEFAULT_SIZE_GATE, unquotePath } from "./size-gate";

// The lab's production value. Also the single biggest per-hunter cost lever
// in the whole engine: every hop is another round of tool calls against the
// tree, and hunter cost scales with hops far more sharply than with diff
// size. The fixture eval runs at 4 precisely because 12 is not cheap.
export const DEFAULT_HOP_BUDGET = 12;

// watch install's default StartInterval, in minutes. 15 keeps a fresh PR's
// wait bounded by the tick while staying far below GitHub's rate-limit radar
// (a tick is one `pr list` per repo plus a comments read per candidate).
export const DEFAULT_WATCH_INTERVAL_MIN = 15;

// gc install's default StartInterval, in minutes. The 72h TTL only
// evaluates when GC actually runs; 6h is frequent enough that a merged PR
// does not sit until tomorrow, and cheap (gh view per tree, no LLM).
export const DEFAULT_GC_INTERVAL_MIN = 360;

export const DEFAULT_HEAD_REF = "HEAD";

// The `claude` profile's summary model as a CLI alias (model-profiles S2),
// which prompts/summarizer.md's frontmatter also names while it keeps the
// line. This value is only the honest model label shown in a preflight plan.
export const DEFAULT_SUMMARY_MODEL = profileModelAlias(
  profileRoute(FALLBACK_PROFILE, "summary").model,
);

export interface CliOptions {
  // Relative on purpose: parseArgs is pure, so "resolve against cwd" is the
  // caller's job, not a hidden dependency on process.cwd() in a pure function.
  repo: string;
  // UNSET when no --base was given, never pre-filled with a literal branch
  // name. Resolving the real default branch needs git (the remote head), and
  // parseArgs must stay pure — so the shell in cli.ts finishes the job via
  // resolveBaseRef. A default baked in here would be a wrong ref that nothing
  // downstream can tell apart from one the user asked for.
  base?: string;
  head: string;
  agents?: string;
  out?: string;
  // Gotchas describe the REPO, not the commit under review, so they must be
  // supplyable from outside the reviewed tree — see the note in cli.ts. The
  // same is true of the config: the suspicion priors are a property of the
  // project, and requiring them in-tree silently drops them on any tree you
  // cannot add a file to.
  gotchas?: string;
  config?: string;
  model?: string;
  // Summary activation is tri-state at parse time: undefined means no flag,
  // so review can apply flag > config > the default-on setting.
  summary?: boolean;
  // Flags of removed features that the command line still carried, once each,
  // in first-seen order: the scout stage, and the dollar limits that moved to
  // the Crysk platform (`--budget-usd`, `--billing`). They are accepted and
  // have no effect; the shell prints one warning per entry
  // (removedFlagWarnings).
  removedFlags?: string[];
  // `--shared-prefix` / `--no-shared-prefix`. Undefined means the default,
  // which is ON (see resolveSharedPrefix).
  sharedPrefix?: boolean;
  // Item 7: widen discovery to full B..H on a re-review. Default OFF — a
  // second push is delta-scoped unless asked otherwise. Verification,
  // triage, and classification still run (R2-C5). Review-only.
  full: boolean;
  // T5b: with --pr --ci, also have the CI adjudicator rule on each pending
  // dismissal of a blocking finding. Set by a /crysk recheck comment. Absent
  // means off.
  adjudicate?: boolean;
  hopBudget: number;
  dryRun: boolean;
  yes: boolean;
  // PR mode (ROADMAP B1). Set only by --pr: head and base both come from the
  // PR record itself, so parseArgs rejects --base/--head/--two-dot beside it
  // — a hand-picked endpoint would silently contradict the PR's own range.
  // "current" is bare `--pr`: resolve the PR from the operator checkout's
  // current branch at run time (the shell owns that gh call). Absent means
  // local mode.
  pr?: number | "current";
  // Publish the review as ONE marked PR comment (ROADMAP B2) — created the
  // first time, updated in place after, never stacked. Tri-state at parse time:
  // undefined means no flag, resolved via flag > config > default (false).
  // Requires --pr (parseArgs enforces it): a comment needs a PR to land on.
  post?: boolean;
  // post/triage only (ROADMAP B6/B6c): the run dir to read findings.json +
  // diff.patch (post and triage reply) from, instead of producing a new run.
  // Required by both; parseArgs enforces it.
  from?: string;
  // `status` only (ROADMAP S9): print one JSON object on stdout instead of the human lines.
  // Refused on every other command, so the flag never parses and then does nothing.
  json?: boolean;
  // `status` only: poll GitHub until an in-flight (or newly-triggered) PR review settles, then
  // emit the settled status. Refused on every other command.
  wait?: boolean;
  // The escape hatch for change 3's default. See resolveDiffRange's WHY: the
  // three-dot (merge-base) range is right almost always, and this flag exists
  // for the rare caller who genuinely wants the literal two-point diff.
  twoDot: boolean;
  // watch only (ROADMAP B3): which watch action was asked for. "once" is one
  // tick (the launchd unit of work), install/uninstall manage the launchd
  // agent, add/remove/status manage and inspect the watch config so nobody
  // hand-edits JSON. Required for `watch` — a bare `pr-hero watch` has no
  // daemon mode to fall into, so it fails loud instead of hanging.
  watch?: "once" | "install" | "uninstall" | "add" | "remove" | "status";
  // gc install/uninstall/status manage a SEPARATE launchd agent from the
  // watcher: it runs `pr-hero gc` (no reviews, no watch.json, no window/cap).
  // Unset means the collector itself.
  gc?: "install" | "uninstall" | "status";
  // `skills install` / `skills load` (src/commands/skills.ts): install writes
  // the bundled skills into detected coding agents; load prints a bundled
  // skill's playbook or companion file to stdout.
  skills?: "install" | "load";
  skillName?: string;
  skillFile?: string;
  // watch install and gc install: launchd StartInterval, in minutes.
  interval?: number;
  // watch add only: record on_push: true for the repo, so every new push
  // re-arms its PRs. The default (false) reviews each PR once — see the
  // re-arm policy note on candidateSkipReason in watch/preflight.ts.
  onPush: boolean;
  // Bypass the CI skips for THIS run: the size gate, review-policy
  // admission, and (in CI) the budget ceiling. The GitHub comment
  // `/crysk review` is what sets this flag from Actions. Deliberately
  // does NOT imply --yes: the interactive cost-band prompt is a separate
  // question from those skips.
  force: boolean;
  // usage only (W4 / #23): show every repo_id instead of the current
  // checkout's origin-scoped view (spec "Operator-Wide View Via --all").
  // Valid on no other command — a size-gate-style boolean, not a value
  // flag, so `usage --all` and `usage` are the whole surface.
  all: boolean;
  // Size-gate overrides. UNSET means "use DEFAULT_SIZE_GATE"; 0 is a real,
  // distinct value that DISABLES the limit, so these cannot default to 0.
  maxChangedLines?: number;
  maxChangedFiles?: number;
  // `triage reply` sub-word (W1). Required for the triage command: the bare
  // `triage --pr --from` verb was removed with comparison.json, so parseArgs rejects `triage` without it. Same pattern as watch's
  // sub-words: `reply` is not its own command, so `pr-hero reply` still fails
  // as unknown.
  triage?: "reply";
  finding?: string;
  tag?: TriageTag;
  bodyFile?: string;
  verdict?: TriageVerdict;
  issue?: number;
  // reverts only (GitHub #41): the `git log --since=` window to mine for
  // reverted/hotfixed PRs. A string, not a date, because git's own date
  // parser accepts "24 months ago" as readily as "2025-01-01" and reusing it
  // beats re-implementing it here. Unset means DEFAULT_REVERTS_SINCE — the
  // shell applies it, so parseArgs stays pure and "the operator asked for a
  // window" stays distinguishable from "nobody said".
  since?: string;
  // corpus only (GitHub #43/#44): the five candidate sources. At least one is
  // REQUIRED (enforced post-loop, where the whole set is visible) — a bare
  // `pr-hero corpus` would be a $0 no-op that looks like a scan. --proximity
  // IMPLIES --fixes (proximity suspects are computed over the fix set),
  // applied here so the shell never re-derives the implication. --issues
  // upgrades a classified set and does NOT imply --fixes; it requires
  // --fixes and/or --incidents (--proximity already implies --fixes).
  fixes: boolean;
  incidents: boolean;
  issues: boolean;
  proximity: boolean;
  threads: boolean;
  // corpus only: the proximity window in days, kept VERBATIM like --since —
  // validateProximityDays in corpus/preflight.ts owns the 1..90 rule where
  // the join that consumes it is tested. Unset means DEFAULT_PROXIMITY_DAYS.
  proximityDays?: string;
  // corpus only: csv of issue labels that mark a referenced issue as a bug.
  // Unset means DEFAULT_BUG_LABELS. GitHub labels are case-sensitive, so the
  // split (splitBugLabels) never lowercases. Requires --issues — a value
  // flag of a source that is not on would be a silently dropped intention.
  bugLabels?: string;
  // mcp only (Canonical Store / MCP): optional socket or db path overrides.
  socket?: string;
  db?: string;
  // upgrade & uninstall only
  purge?: boolean;
  check?: boolean;
  reconcile?: boolean;
  // activity only
  kill?: number;
  // config only
  configSubcommand?: "set" | "unset" | "edit";
  configKey?: string;
  configValue?: string;
  configLayer?: "person" | "team" | "watch";
  edit?: boolean;
  repoExplicit?: boolean;
  // ROADMAP Pillar 3 (GitHub Actions CI). `ci` is the EXPLICIT flag only —
  // `isCiEnvironment()` ORs it with the GITHUB_ACTIONS/CI env vars, which
  // parseArgs (pure, no process.env read) cannot see. `stepSummary` requires
  // `--ci` at parse time (the `--post`-requires-`--pr` precedent above): a
  // summary toggle for a mode that never activates would be exactly the
  // "silently dropped intention" the --bug-labels guard already refuses
  // elsewhere in this file.
  //
  // Phase 4 (CI Scaffolding) gave `--ci` a SECOND, command-scoped meaning:
  // on `review` it activates the CI headless shell (requires --pr); on
  // `setup` it means "scaffold .github/workflows/crysk.yml instead of
  // running the interactive wizard" — see `ci init`'s dedicated command
  // below for the same scaffolding without touching `setup`'s wizard
  // default. `stepSummary` still requires the REVIEW reading of
  // `--ci` specifically (checked below), since it means nothing to
  // scaffolding.
  ci?: boolean;
  // `ci init` — the same scaffolding as `setup --ci`, as its own command.
  // Unset on every other command. "init" is the only sub-word today; kept
  // as a literal union (not a bare boolean) so a future `ci status` has
  // somewhere to go without a breaking change.
  ciSubcommand?: "init";
  // Tri-state like `summary`: unset means "the shell's own default
  // (on)", so `--step-summary` and `--no-step-summary` stay distinguishable
  // from "nobody said".
  stepSummary?: boolean;
  // S4: the commit-status gate for a `review --ci` run, required at parse time
  // like stepSummary. `gate` (the CI default) turns the pr-hero commit status red
  // on blocking findings, a size or limits skip, and a crash; `advisory` keeps
  // today's posture. Unset means the run resolves it (resolveCiMode, pr/preflight).
  ciMode?: "gate" | "advisory";
  // `setup --ci` / `ci init` only: the re-review preset, for an agent that
  // already asked the person. --ci-mode also applies there; together they
  // replace the questions setup asks in a terminal.
  reviewLevel?: "minimal" | "balanced" | "thorough" | "manual";
}

// design.md 3.1's literal formula: Boolean(GITHUB_ACTIONS || CI || --ci).
// Pure — env arrives as a parameter (reviewPr's shell reads
// process.env.GITHUB_ACTIONS/CI and passes them in), so this stays offline-
// testable without process.env being a hidden dependency the way parseArgs
// itself refuses to have one. There is no `src/ci.ts` (design's proposed
// home for this function) — Phases 1-2 already folded the CI surface into
// ci/reporter.ts/ci/gates.ts instead, and this joins that same deviation
// rather than starting a third file for one function.
export function isCiEnvironment(
  options: { ci?: boolean },
  env: { GITHUB_ACTIONS?: string; CI?: string },
): boolean {
  return Boolean(env.GITHUB_ACTIONS || env.CI || options.ci);
}

export interface ParsedCli {
  command:
    | "review"
    | "init"
    | "setup"
    | "doctor"
    | "menu"
    | "activity"
    | "watch"
    | "post"
    | "triage"
    | "status"
    | "gc"
    | "usage"
    | "reverts"
    | "corpus"
    | "config"
    | "mcp"
    | "upgrade"
    | "uninstall"
    | "ci"
    | "skills"
    | "help";
  options: CliOptions;
}

export const HELP_TEXT = `crysk — multi-agent review of a real repo + branch

Usage:
  crysk [options]          Open interactive terminal user interface (TTY)
  crysk menu [options]     Open interactive terminal user interface
  crysk review [options]   Review a branch (zero flags inside a configured repo)
  crysk init [options]     Scaffold <repo>/.crysk/config.json, and a root REVIEW.md when the repo has no review instructions
  crysk setup [options]    Run interactive onboarding wizard
  crysk setup --ci [--force] [--level <l>] [--ci-mode <m>]
                             Scaffold .github/workflows/crysk.yml (or update
                             an existing pr-hero.yml) instead
                             of the wizard. Refuses to overwrite an existing
                             workflow unless --force is passed. Asks how CI
                             re-reviews (in a terminal) or takes the flags:
                             --level minimal|balanced|thorough|manual,
                             --ci-mode gate|advisory,
                             --max-changed-lines (default 4000).
                             Writes the level to .crysk/config.json and
                             prints a summary. Then checks gh and, in a
                             terminal, offers to install it and run gh auth
                             login
  crysk skills install [--force]
                             Install the crysk, crysk-pr, triage and CI-setup skills into every detected coding agent (no TTY, no MCP)
  crysk skills load <skill> [<file>]
                             Print a skill's playbook (or a companion file such as adjudicator.md, references/*, assets/*) to stdout,
                             from the crysk version the repository's CI runs: the one crysk status last read from a review, else the
                             workflow's uses: cryskai/crysk@v... tag, else the latest. Falls back to the bundled copy, with a warning
  crysk ci init [--force]  Same scaffolding and flags as "setup --ci", as its own
                             command
  crysk doctor [options]   Check system tools and environment readiness
  crysk activity [options] View currently running reviews and recent store history
  crysk activity --kill <pid> [--yes]
                             Safely terminate a running review (checks process identity)
  crysk upgrade [options]  Upgrade crysk to latest version & sync agent assets
  crysk uninstall [opts]   Remove crysk daemons, MCP registrations & skills
  crysk mcp [options]      Start the read-only Model Context Protocol (MCP)
                             server over stdio for AI coding assistants. Read-only, $0
  crysk post --pr <n> --from <run-dir> [--dry-run]
                             Publish a PREVIOUSLY RUN review's findings.json
                             to PR <n>, reading it (and diff.patch) off disk
                             instead of running a fresh review — the same
                             fetch → match → post flow --pr --post uses.
                             --dry-run renders the planned comment set at $0
                             and posts nothing (the only way to preview a
                             plan, since --pr --dry-run returns before any
                             findings exist)
  crysk triage reply --pr <n> [--from <run-dir>] --finding <id> --tag <tag>
                   --body-file <path> [--verdict <v>] [--issue <n>] [--dry-run]
                             Post one triage reply. The driver resolves the
                             parent from the posted <!-- crysk-finding
                             marker (never path/line), renders the marker +
                             badge, posts, and resolves the inline review
                             thread. --body-file is reasoning prose only.
                             Without --from, the finding is read off the PR
                             by its R### id (crysk status --pr <n> --json).
                             --dry-run prints the parent and posts nothing
  crysk status --pr <n> [--wait] [--json]
                             Read the PR's crysk gate, posted findings and
                             next action, through gh only and read-only. With
                             --wait, poll until an in-flight or newly-triggered
                             review settles before printing. With
                             --json, one JSON object on stdout (schema
                             pr-hero.status/v1); without it, a few lines on
                             stderr. Exits 1 with no stdout when any read
                             fails. Skills drive review -> reply -> fix -> wait
                             from its next_action
  crysk reverts [options]  Mine the repo's default branch for PRs that were
                             later reverted or hotfixed, and write them as
                             markdown CANDIDATES for human confirmation. Runs
                             git log + gh api only: no review, no scoring, no
                             labelling of what the defect was, $0
  crysk corpus [options]   Widen the known-bad corpus beyond reverts with
                             five candidate sources, gated by their flags:
                             --fixes (fix-shaped merged PRs, blame-resolved
                             to their likely introducer), --incidents
                             (incident/outage keywords in title/body),
                             --issues (upgrade classified PRs that reference
                             a bug-labelled GitHub issue), --proximity
                             (prior PRs on the same files when the introducer
                             did not resolve), --threads (defects review DID
                             catch, from resolved review threads). At least
                             one source is required; --issues needs --fixes
                             and/or --incidents. All output is CANDIDATES
                             for human confirmation. git log + gh api only:
                             no review, no scoring, $0
  crysk watch --once       Run ONE watcher tick over ~/.crysk/watch.json:
                             pick the next unreviewed open PR across the
                             configured repos and review it. launchd (or cron)
                             is the scheduler; this never daemonizes
  crysk watch add          Opt the current repo (or --repo) into the watch
                             config; --post makes its reviews publish to the
                             PR, --on-push re-reviews on every push,
                             --max-changed-lines/--max-changed-files set the
                             repo's size gate.
                             Idempotent — re-adding updates the flags
  crysk watch remove       Remove the current repo (or --repo) from the
                             watch config (idempotent)
  crysk watch status       Read-only: config summary, today's launch count
                             vs the cap, launchd state, lock, last activity
  crysk watch install      Install the macOS launchd agent that runs
                             "watch --once" every --interval minutes
  crysk watch uninstall    Unload and remove that launchd agent
  crysk gc [--dry-run] [--repo <dir>]
                             Collect review worktrees under ~/.crysk/repos
                             that are merged/closed or idle >72h. --dry-run
                             prints the table and removes nothing. --repo
                             scopes to one origin; default is the whole home
  crysk gc install         Install the macOS launchd agent that runs
                             "crysk gc" every --interval minutes (default
                             ${DEFAULT_GC_INTERVAL_MIN} = 6h). No reviews,
                             no watch.json — the $0 sweeper so trees do not
                             wait for a review or the watcher
  crysk gc uninstall       Unload and remove that launchd agent
  crysk gc status          Read-only: whether the GC agent is installed
  crysk usage [--all]      Print the observability store's per-run rows
                             (tokens, findings) for the current
                             checkout's origin — every review, local and
                             PR, auto-ingests into it. --all shows every
                             origin instead of just this one. Read-only, $0
  crysk config [options]   Print every config key's effective value and the
                             LAYER it came from — global (~/.crysk/config.json),
                             repo (<repo>/.crysk/config.json), capped (the
                             global ceiling narrowed the repo's value away) or
                             default (neither file spoke). Names both file
                             paths whether or not they exist. Resolves through
                             the same merge a review does, so it cannot drift
                             from what actually runs. Listing is read-only
                             and $0; writing is only through the three forms
                             below
  crysk config set <key> <value> [--person|--team|--watch]
                             Write one scalar value into the chosen layer:
                             your own file (~/.crysk/config.json, the default),
                             the repo file (--team) or the watcher file
                             (--watch). Writes that file
  crysk config unset <key> [--person|--team|--watch]
                             Remove one value from the chosen layer. Writes
                             that file
  crysk config edit        Open the interactive editor over those layers.
                             Writes the files you save

Options:
  --repo <dir>        Repository to review (default: current directory)
  --pr [n]            Review GitHub PR #n — or, with no number, the PR that
                      belongs to the current branch. head and base come from
                      gh, the review runs in a detached worktree with its
                      own codegraph index, and the result is written to the
                      run directory's findings.json. Excludes --base,
                      --head and --two-dot
  --post              With --pr only: publish the review to the PR as one
                      marked comment — created the first time, updated in
                      place on re-runs, never stacked. Explicit, never a
                      default. With watch add: record post: true, so the
                      watcher-launched reviews of that repo publish
  --base <ref>        Base branch or sha. Default, in order: the config's
                      default_base, then the remote head
                      (refs/remotes/origin/HEAD), then ${DEFAULT_BASE_REF}
  --head <ref>        Head branch or sha (default: ${DEFAULT_HEAD_REF})
  --agents <dir>      Prompt-set directory. Default, in order: the config's
                      agents_dir (relative paths resolve against the config
                      file), then CRYSK_AGENTS_DIR (PRHERO_AGENTS_DIR is
                      still read)
  --out <dir>         Run directory; must live OUTSIDE the reviewed repo
                      (default: ~/.crysk/repos/<origin>/runs/<sha>-<n>).
                      For reverts and corpus: the file to write instead of
                      stdout
  --since <git-date>  reverts and corpus only: how far back to scan the
                      default branch, in any form git's --since accepts
                      ("6 months ago", "2025-01-01"). Default: 24 months ago
  --fixes             corpus only: mine fix-shaped merged PRs (anchored
                      conventional fix/bugfix subject) and blame-resolve each
                      to the PR that last touched the fixed lines
  --incidents         corpus only: mine merged PRs whose title or body carry
                      incident keywords (incident, outage, sentry,
                      crashlytics)
  --issues            corpus only: upgrade classified PRs that reference a
                      GitHub issue labelled as a bug. Requires --fixes
                      and/or --incidents — issue refs do not enter alone
  --proximity         corpus only: for fix PRs whose introducer did not
                      resolve, list prior PRs on the same files within
                      --proximity-days. Implies --fixes — proximity is
                      computed over the fix set
  --threads           corpus only: mine resolved review threads a later push
                      plausibly addressed — the defects review DID catch
  --proximity-days <n>
                      corpus only: the proximity window in days, an integer
                      between 1 and 90. Default: 7
  --bug-labels <csv>  corpus only: with --issues, issue labels that mark a
                      referenced issue as a bug (comma-separated,
                      case-sensitive). Default: bug
  --json              status only: print the status as one JSON object on
                      stdout (schema pr-hero.status/v1)
  --from <dir>        post/triage only: the run dir to read findings.json and
                      anchor.patch or diff.patch from. Required for post;
                      optional for triage reply, which without it reads the
                      finding off the PR by its R### id. With it, triage reply
                      maps --finding F00N onto the posted marker via the same
                      post-line remapping post uses
  --finding <id>      triage reply only: the finding id in that run's
                      findings.json (F001, …). The driver maps it to the
                      posted comment; do not pass a GitHub comment id
  --tag <tag>         triage reply only: applied, dismissed, deferred, or
                      misclassified
  --body-file <path>  triage reply only: reasoning prose. The driver prepends
                      the triage marker and the visible badge. With --tag
                      applied it must contain a sweep line:
                      Class: <the rule>. Swept <N> sites, fixed <M>.
                      (or Class: <the rule>. Not swept: <why>.)
  --verdict <word>    triage reply only: upheld, rejected, or inconclusive.
                      Required for dismissed, and for deferred or
                      misclassified on a blocking finding; optional for
                      those two on an advisory one; forbidden for applied
  --issue <n>         triage reply only: optional GitHub issue number on
                      deferred. Not required — deferred is a tag plus
                      reasoning; the coding agent decides whether an issue
                      exists
  --gotchas <file>    Review instructions file, overriding <repo>/REVIEW.md and
                      <repo>/.crysk/gotchas.md (default: REVIEW.md, else
                      gotchas.md, else none); supply it from outside to review
                      a tree you cannot dirty
  --config <file>     Local config (default: <repo>/.crysk/config.json) with
                      agents_dir, default_base and suspicion_priors,
                      optional summary settings, and
                      optional max_verification_steps (re-review verify cap;
                      default 8; 0 pauses verification), and optional
                      max_concurrent_steps (cap on steps in flight at once;
                      a positive integer; unset = unlimited)
  --model <model>     Override every step's model but the materiality judge's:
                      claude:<name>-latest, claude:<full model name>,
                      opencode:<provider>/<model>, or a bare alias (sonnet,
                      opus, haiku, fable). A model only: per-role models and
                      their effort go in "models" in ~/.crysk/config.json
  --summary           Enable the engine-owned PR summary (default)
  --no-summary        Disable the engine-owned PR summary
  --no-shared-prefix  review only: turn off the shared hunter prefix. By
                      default the patch and output contract sit in each
                      hunter's system prompt, identical across hunters, and the
                      prompt cache is warmed once per group before the fan-out.
                      Anthropic routes only; others keep per-hunter prompts
                      (--shared-prefix forces it on)
  --full              review only: on a re-review, widen discovery to the
                      full PR range (B..H). Verification and triage still
                      run; the recorded case does not change. On GitHub,
                      comment /crysk review --full on the PR
  --adjudicate        with --pr --ci: also have the CI adjudicator rule on
                      each pending dismissal of a blocking finding (at most
                      5 per run) and post its verdict on the finding's
                      thread. Set by a /crysk recheck comment.
  --hop-budget <n>    Hops per hunter (default: ${DEFAULT_HOP_BUDGET}); the biggest
                      per-hunter cost lever there is
  --two-dot           Diff the literal <base>..<head> two-point range instead
                      of from the merge base. Rarely what you want: when base
                      has moved on, its newer commits show up REVERSED in the
                      review
  --once              watch only: run one tick and exit (launchd's unit of
                      work). Required — watch has no daemon mode
  --on-push           watch add only: re-review the repo's PRs on every new
                      push. Default: each PR is reviewed ONCE — a push does
                      not re-bill; re-review manually with review --pr <n>
  --interval <min>    watch install and gc install: minutes between launchd
                      ticks (watch default: ${DEFAULT_WATCH_INTERVAL_MIN};
                      gc default: ${DEFAULT_GC_INTERVAL_MIN})
  --dry-run           Resolve, preflight, print the plan,
                      then exit without spawning anything. For watch --once:
                      print what would be skipped/launched and why, touching
                      nothing
  --max-changed-lines <n>
                      Size gate: skip the review when the diff has more than
                      n effective changed lines (insertions + deletions,
                      generated files like lockfiles and minified bundles
                      excluded, plus anything a repo's own .cryskignore
                      names). Default ${DEFAULT_SIZE_GATE.maxChangedLines}; 0 disables the limit.
                      With watch add: record the threshold for the repo
  --max-changed-files <n>
                      Size gate: same, on the effective changed-FILE count.
                      Default ${DEFAULT_SIZE_GATE.maxChangedFiles}; 0 disables the limit
  --ci-mode <gate|advisory>
                      With review --ci only. gate (the default): the
                      crysk commit status is failure on blocking findings
                      and on a size or limits skip, and error on a crash.
                      advisory: the status stays success whatever the
                      findings, as before
  --force             Review even when CI would skip: the size gate, the
                      review-policy admission rules, and the platform limits.
                      On GitHub, comment /crysk review on the PR to pass
                      this flag from Actions. An interactive TTY already
                      offers the size-gate choice as a menu; this flag is
                      the unattended hatch. Does NOT imply --yes — the
                      confirmation prompt still asks. With setup --ci /
                      ci init: overwrite the existing review workflow
                      (.github/workflows/crysk.yml or pr-hero.yml) instead
                      of refusing
  --all               usage only: show every origin's rows instead of just
                      the current checkout's
  --yes               Skip the confirmation prompt
  --help              Show this text

By default the diff runs from the MERGE BASE of base and head (the three-dot
range), so only what this branch adds is reviewed. The plan prints both the
base ref you asked for and the merge-base sha it actually used.

Every run costs real money. --dry-run costs nothing and answers most
questions; use it first.

The size gate is a COST gate, not a quality gate: past its limits a diff bills
several times more with a much wider spread, so Crysk skips it unattended
rather than guess at the bill. An interactive run asks first. It says nothing
about how well a large diff reviews.

Exit codes of a review (findings never change them):
  0  the review is complete, with or without findings
  1  no usable review: every hunter failed, no reviewer ran, or findings
     that should have been posted were dropped
  2  usage error
  3  the review is incomplete: a step failed (a hunter, the refuter,
     verify, adjudicate, or the time ceiling). Run it again.`;

// The scout stage was removed. Its flags, its config key and its model role
// keep being accepted so no existing command line, config file or stored
// profile starts failing; each does nothing and says so, once (S2).
const SCOUT_REMOVED = "is ignored: the scout stage was removed";

// The parity hunter was removed from the product the same way: the config key,
// the `models.hunter.parity` role and a leftover `deep-review-parity.md` in a
// custom prompt directory are still accepted, do nothing, and say so once.
export const PARITY_REMOVED = "is ignored: the parity hunter was removed";

// The four specialist hunters left the product the same way, replaced by the
// one general hunter (single-hunter-integration S3): a `models.hunter.<key>`
// role a stored profile still carries and a leftover prompt in a custom prompt
// directory are accepted, do nothing, and say so once. The platform sends
// stored profiles and `v0` floats, so an error here would fail every review
// of a profile that still names one of them.
export const SPECIALISTS_REPLACED =
  "is ignored: the general hunter replaced the logic, reliability, resilience and security hunters";

// What a removed hunter's leftovers print after their own name, by hunter key.
const REMOVED_HUNTER_NOTES: Readonly<Record<string, string>> = {
  parity: PARITY_REMOVED,
  logic: SPECIALISTS_REPLACED,
  reliability: SPECIALISTS_REPLACED,
  resilience: SPECIALISTS_REPLACED,
  security: SPECIALISTS_REPLACED,
};

// The one warning line for a removed hunter's `models` role (routing.ts,
// removedHunterRoles returns only those roles).
export function removedHunterRoleWarning(role: string): string {
  if (role === `hunter.${SECOND_HUNTER_KEY}`) {
    return `models.${role} is ignored: this review does not run the second hunter (second_hunter)`;
  }
  const note = REMOVED_HUNTER_NOTES[role.slice("hunter.".length)];
  return `models.${role} ${note ?? PARITY_REMOVED}`;
}

// The dollar limits moved to the Crysk platform (platform-owned-cost S7), so
// the flags that set them are retired the same way: `--budget-usd` set a
// ceiling, and `--billing` only chose whether setup wrote one.
const REMOVED_FLAG_NOTES: Readonly<Record<string, string>> = {
  "--budget-usd":
    "is ignored: dollar limits moved to the Crysk platform (Review > Limits in the dashboard)",
  "--billing":
    "is ignored: dollar limits moved to the Crysk platform, so setup no longer asks how the review is paid",
};

// What the shell prints, as `warning: <line>`, for every flag of a removed
// feature a command line carried. Pure: the shells decide where it goes.
export function removedFlagWarnings(
  options: Pick<CliOptions, "removedFlags">,
): string[] {
  return (options.removedFlags ?? []).map(
    (flag) => `${flag} ${REMOVED_FLAG_NOTES[flag] ?? SCOUT_REMOVED}`,
  );
}

function noteRemovedFlag(options: CliOptions, flag: string): void {
  const seen = options.removedFlags ?? [];
  if (!seen.includes(flag)) options.removedFlags = [...seen, flag];
}

const VALUE_FLAGS = new Set([
  "--repo",
  "--base",
  "--head",
  "--agents",
  "--out",
  "--from",
  "--gotchas",
  "--config",
  "--model",
  "--scout-model",
  "--hop-budget",
  "--interval",
  "--max-changed-lines",
  "--max-changed-files",
  "--budget-usd",
  "--ci-mode",
  "--level",
  "--billing",
  "--finding",
  "--tag",
  "--body-file",
  "--verdict",
  "--issue",
  "--since",
  "--proximity-days",
  "--bug-labels",
  "--socket",
  "--db",
  "--kill",
]);

export function parseArgs(argv: string[]): ParsedCli {
  const options: CliOptions = {
    repo: ".",
    head: DEFAULT_HEAD_REF,
    hopBudget: DEFAULT_HOP_BUDGET,
    full: false,
    dryRun: false,
    yes: false,
    twoDot: false,
    onPush: false,
    force: false,
    all: false,
    fixes: false,
    incidents: false,
    issues: false,
    proximity: false,
    threads: false,
  };
  let command:
    | "review"
    | "init"
    | "setup"
    | "doctor"
    | "menu"
    | "activity"
    | "watch"
    | "post"
    | "triage"
    | "status"
    | "gc"
    | "usage"
    | "reverts"
    | "corpus"
    | "config"
    | "mcp"
    | "upgrade"
    | "uninstall"
    | "ci"
    | "skills"
    | "help"
    | undefined;
  // --head carries a baked-in default, so "was it explicitly given" cannot
  // be read off options afterwards — and the --pr exclusion below must fire
  // on an explicit --head even when its value equals that default.
  let headExplicit = false;
  // --once is watch's tick switch; folded into options.watch after the loop
  // so flag order (watch --once vs --once watch) cannot matter.
  let once = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") return { command: "help", options };
    // --pr takes an OPTIONAL value. A digit-LEADING next token is consumed
    // and validated — digit-leading on purpose, not full-match: garbage like
    // "12abc" must still reach the validator and fail loudly, never silently
    // become branch-mode. Anything else (nothing, a flag, a word — including
    // the command token, which the non-digit rule protects) is left alone
    // and the sentinel says "resolve the PR from the current branch".
    if (arg === "--pr") {
      const value = argv[i + 1];
      if (value !== undefined && /^\d/.test(value)) {
        i++;
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new CliUsageError(
            `--pr must be a positive integer, got: ${value}`,
          );
        }
        options.pr = parsed;
      } else {
        options.pr = "current";
      }
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      // A flag swallowing the NEXT flag as its value is the classic way to
      // end up reviewing the wrong tree: `--base --head foo` would otherwise
      // resolve base to "--head".
      if (value === undefined || value.startsWith("--")) {
        throw new CliUsageError(`${arg} needs a value`);
      }
      i++;
      if (arg === "--head") headExplicit = true;
      if (arg === "--repo") options.repoExplicit = true;
      applyValueFlag(options, arg, value);
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--wait") {
      options.wait = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--summary") {
      options.summary = true;
      continue;
    }
    if (arg === "--no-summary") {
      options.summary = false;
      continue;
    }
    if (arg === "--scout" || arg === "--no-scout") {
      noteRemovedFlag(options, arg);
      continue;
    }
    if (arg === "--no-shared-prefix") {
      options.sharedPrefix = false;
      continue;
    }
    if (arg === "--shared-prefix") {
      options.sharedPrefix = true;
      continue;
    }
    if (arg === "--ci") {
      options.ci = true;
      continue;
    }
    if (arg === "--step-summary") {
      options.stepSummary = true;
      continue;
    }
    if (arg === "--no-step-summary") {
      options.stepSummary = false;
      continue;
    }
    if (arg === "--full") {
      options.full = true;
      continue;
    }
    if (arg === "--adjudicate") {
      options.adjudicate = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      options.yes = true;
      continue;
    }
    if (arg === "--post") {
      options.post = true;
      continue;
    }
    if (arg === "--no-post") {
      options.post = false;
      continue;
    }
    if (arg === "--two-dot") {
      options.twoDot = true;
      continue;
    }
    if (arg === "--once") {
      once = true;
      continue;
    }
    if (arg === "--on-push") {
      options.onPush = true;
      continue;
    }
    // NOT folded into --yes: --force overrides the size gate only. See the
    // WHY on CliOptions.force.
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg === "--all") {
      options.all = true;
      continue;
    }
    if (arg === "--purge") {
      options.purge = true;
      continue;
    }
    if (arg === "--check") {
      options.check = true;
      continue;
    }
    if (arg === "--reconcile") {
      options.reconcile = true;
      continue;
    }
    // The five corpus sources, size-gate-style booleans — no values, and the
    // post-loop corpus block owns their cross-command rules (required-set,
    // --proximity implies --fixes, --issues needs a classified-set source).
    if (arg === "--fixes") {
      options.fixes = true;
      continue;
    }
    if (arg === "--incidents") {
      options.incidents = true;
      continue;
    }
    if (arg === "--issues") {
      options.issues = true;
      continue;
    }
    if (arg === "--proximity") {
      options.proximity = true;
      continue;
    }
    if (arg === "--threads") {
      options.threads = true;
      continue;
    }
    if (arg === "--person") {
      options.configLayer = "person";
      continue;
    }
    if (arg === "--team") {
      options.configLayer = "team";
      continue;
    }
    if (arg === "--watch") {
      options.configLayer = "watch";
      continue;
    }
    if (arg === "--edit") {
      options.edit = true;
      options.configSubcommand = "edit";
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`unknown option: ${arg}`);
    }
    // install/uninstall/add/remove/status are watch's sub-words, not
    // commands of their own: they only parse AFTER `watch`, so `pr-hero
    // install` still fails with the unknown-command list instead of
    // silently touching launchd.
    if (
      command === "watch" &&
      options.watch === undefined &&
      (arg === "install" ||
        arg === "uninstall" ||
        arg === "add" ||
        arg === "remove" ||
        arg === "status")
    ) {
      options.watch = arg;
      continue;
    }
    if (command === "config" && options.configSubcommand === undefined) {
      if (arg === "set") {
        options.configSubcommand = "set";
        const key = argv[++i];
        if (!key || key.startsWith("-")) {
          throw new CliUsageError("config set requires <key> and <value>");
        }
        const val = argv[++i];
        if (!val || val.startsWith("--")) {
          throw new CliUsageError("config set requires <key> and <value>");
        }
        options.configKey = key;
        options.configValue = val;
        continue;
      }
      if (arg === "unset") {
        options.configSubcommand = "unset";
        const key = argv[++i];
        if (!key || key.startsWith("-")) {
          throw new CliUsageError("config unset requires <key>");
        }
        options.configKey = key;
        continue;
      }
      if (arg === "edit") {
        options.configSubcommand = "edit";
        continue;
      }
    }
    if (
      command === "gc" &&
      options.gc === undefined &&
      (arg === "install" || arg === "uninstall" || arg === "status")
    ) {
      options.gc = arg;
      continue;
    }
    if (command === "skills" && options.skills === undefined) {
      if (arg === "install" || arg === "load") {
        options.skills = arg;
        continue;
      }
      throw new CliUsageError(
        "crysk skills needs a subcommand: install | load",
      );
    }
    if (command === "skills" && options.skills === "load") {
      if (options.skillName === undefined) {
        options.skillName = arg;
        continue;
      }
      if (options.skillFile === undefined) {
        options.skillFile = arg;
        continue;
      }
    }
    if (
      command === "triage" &&
      options.triage === undefined &&
      arg === "reply"
    ) {
      options.triage = "reply";
      continue;
    }
    // `ci init` — see the CliOptions.ciSubcommand comment. "init" is the
    // only sub-word today; anything else falls through to the
    // `command !== undefined` unexpected-argument guard right below, same
    // as an unrecognized `watch`/`gc` sub-word would.
    if (
      command === "ci" &&
      options.ciSubcommand === undefined &&
      arg === "init"
    ) {
      options.ciSubcommand = "init";
      continue;
    }
    if (command !== undefined) {
      throw new CliUsageError(`unexpected argument: ${arg}`);
    }
    if (
      arg !== "review" &&
      arg !== "init" &&
      arg !== "setup" &&
      arg !== "doctor" &&
      arg !== "menu" &&
      arg !== "activity" &&
      arg !== "watch" &&
      arg !== "post" &&
      arg !== "triage" &&
      arg !== "status" &&
      arg !== "gc" &&
      arg !== "usage" &&
      arg !== "reverts" &&
      arg !== "corpus" &&
      arg !== "config" &&
      arg !== "mcp" &&
      arg !== "upgrade" &&
      arg !== "update" &&
      arg !== "uninstall" &&
      arg !== "ci" &&
      arg !== "skills"
    ) {
      throw new CliUsageError(
        `unknown command: ${arg} (the commands are "menu", "review", "init", "setup", "doctor", ` +
          '"activity", "watch", "post", "triage", "status", "gc", "usage", ' +
          '"reverts", "corpus", "config", "mcp", "upgrade", "uninstall", "ci" and "skills")',
      );
    }
    command = arg === "update" ? "upgrade" : arg;
  }
  if (command === undefined) {
    throw new CliUsageError('no command given (did you mean "crysk review"?)');
  }
  if (command === "skills" && options.skills === undefined) {
    throw new CliUsageError("crysk skills needs a subcommand: install | load");
  }
  if (command === "skills" && options.skills === "load") {
    if (!options.skillName) {
      throw new CliUsageError(
        "crysk skills load requires a skill name: crysk, crysk-loop, crysk-pr, crysk-ci-setup",
      );
    }
    if (options.force) {
      throw new CliUsageError(
        "--force is only valid with crysk skills install",
      );
    }
  }
  // --pr derives the whole range from the PR record — head from GitHub, base
  // from the merge commit's parent or the base branch — so a hand-picked
  // endpoint or range shape beside it would silently contradict what the PR
  // actually contains. Checked after the loop so flag order cannot matter.
  if (options.pr !== undefined) {
    if (options.base !== undefined) {
      throw new CliUsageError(
        "--pr resolves base from the PR itself, so it cannot be combined " +
          "with --base",
      );
    }
    if (headExplicit) {
      throw new CliUsageError(
        "--pr reviews the PR's own head commit, so it cannot be combined " +
          "with --head",
      );
    }
    if (options.twoDot) {
      throw new CliUsageError(
        "--pr always diffs the PR from its merge base, so it cannot be " +
          "combined with --two-dot",
      );
    }
  }
  // Also after the loop, for the same flag-order reason: posting publishes a
  // PR comment, and only --pr names a PR to publish to. `watch` is excused —
  // there --post is `watch add`'s flag, validated in the watch block below.
  // `post` (the command) is ALSO excused: it always targets a PR via its own
  // required --pr, so it needs no --post flag at all — see the "post" block
  // below.
  if (
    options.post &&
    options.pr === undefined &&
    command !== "watch" &&
    command !== "post"
  ) {
    throw new CliUsageError(
      "--post publishes the review as a PR comment, so it requires --pr",
    );
  }
  // ROADMAP Pillar 3 (GitHub Actions CI). `--ci` runs the CI headless shell
  // (skip comments, step summary, structured outputs) against a PR — the
  // official action always passes both together, and nothing else in this
  // CLI has a CI-mode surface to activate. Phase 4 added a SECOND reading on
  // `setup`: scaffold the workflow file instead of running the wizard (see
  // the CliOptions.ci comment) — `setup --ci` never touches --pr.
  if (options.ci && command !== "review" && command !== "setup") {
    throw new CliUsageError("--ci only applies to the review or setup command");
  }
  if (options.ci && command === "review" && options.pr === undefined) {
    throw new CliUsageError(
      "--ci runs the CI headless shell against a PR, so it requires --pr",
    );
  }
  if (options.adjudicate && options.pr === undefined) {
    throw new CliUsageError(
      "--adjudicate runs the CI adjudicator against a PR, so it requires --pr",
    );
  }
  // The adjudicator's verdicts are posted only by the CI shell, so the flag is a
  // no-op anywhere else. Same reasoning as --step-summary below.
  if (options.adjudicate && !(options.ci && command === "review")) {
    throw new CliUsageError("--adjudicate only applies with review --ci");
  }
  // Same "silently dropped intention" reasoning as --post/--pr above: a
  // summary toggle for a mode that never turns on would be a flag the
  // operator believes changed a run it did not. Scoped to `review`'s reading
  // of --ci specifically now that `setup --ci` exists — it means nothing to
  // scaffolding. `setup --ci` and `ci init` read the gate mode too: they
  // write it into the workflow they scaffold.
  const scaffolding = (options.ci && command === "setup") || command === "ci";
  // S4: the gate mode is a review reading of --ci, like stepSummary. Without
  // it the flag would name a mode that never runs.
  if (
    options.ciMode !== undefined &&
    !(options.ci && command === "review") &&
    !scaffolding
  ) {
    throw new CliUsageError(
      "--ci-mode only applies with review --ci, setup --ci or ci init",
    );
  }
  if (options.reviewLevel !== undefined && !scaffolding) {
    throw new CliUsageError("--level only applies with setup --ci or ci init");
  }
  if (
    options.stepSummary !== undefined &&
    !(options.ci && command === "review")
  ) {
    throw new CliUsageError(
      "--step-summary and --no-step-summary only apply with review --ci",
    );
  }
  // `ci` (the command) has exactly one sub-word today: `init`. A bare
  // `pr-hero ci` has no scaffolding action to fall into — same reasoning as
  // watch's `options.watch === undefined` guard below.
  if (command === "ci" && options.ciSubcommand === undefined) {
    throw new CliUsageError(
      'the "ci" command requires a subcommand: "ci init"',
    );
  }
  if (command !== "review" && options.full) {
    throw new CliUsageError("--full only applies to the review command");
  }
  // `status` (ROADMAP S9) reads one PR and writes nothing, so its whole surface is --pr <n>
  // and --json. Every other flag is refused here, not ignored: a flag that parses and then
  // does nothing is an operator believing they changed a read they did not (the --from
  // guard's reasoning below). --json belongs to status alone.
  if (command === "status") {
    if (options.pr === undefined || options.pr === "current") {
      throw new CliUsageError("status requires --pr <n> (a PR number)");
    }
    for (const arg of argv) {
      if (
        arg.startsWith("-") &&
        arg !== "--pr" &&
        arg !== "--json" &&
        arg !== "--wait"
      ) {
        throw new CliUsageError(
          `status takes only --pr <n>, --json, and --wait, not ${arg}`,
        );
      }
    }
  } else {
    if (options.json) {
      throw new CliUsageError("--json only applies to the status command");
    }
    if (options.wait) {
      throw new CliUsageError("--wait only applies to the status command");
    }
  }
  // `post` (ROADMAP B6) and `triage` (ROADMAP B6c) share the same shape:
  // both read a PRIOR run's artifacts, named by --from, and act on the PR
  // named by --pr. Both flags required for either — a command with neither
  // has nothing to read and nowhere to bind it, and guessing either would
  // silently act on the wrong run or the wrong PR.
  if (command === "triage" && options.triage !== "reply") {
    throw new CliUsageError(
      "triage needs a subcommand: use `crysk triage reply` (the bare " +
        "`triage --pr --from` verb was removed with comparison.json)",
    );
  }
  if (command === "post" || command === "triage") {
    if (options.pr === undefined) {
      throw new CliUsageError(`${command} requires --pr <n>`);
    }
    // triage-without-skill S2: triage reply reads the finding off the PR when no run directory is given.
    if (command === "post" && options.from === undefined) {
      throw new CliUsageError(`${command} requires --from <run-dir>`);
    }
  } else if (options.from !== undefined) {
    throw new CliUsageError(
      "--from only applies to the post and triage commands",
    );
  }
  // --since names the `git log` window `reverts` and `corpus` mine, and
  // nothing else reads it. Rejected elsewhere rather than ignored: a flag
  // that parses and then does nothing is an operator believing they scoped a
  // command they did not — the same reasoning as the --from guard above.
  if (
    options.since !== undefined &&
    command !== "reverts" &&
    command !== "corpus"
  ) {
    throw new CliUsageError(
      "--since only applies to the reverts and corpus commands",
    );
  }
  // The corpus source flags and their two value flags are corpus-only, same
  // reasoning as the --since guard: each names the source it enables, and on
  // any other command it would be a silently dropped intention.
  if (command !== "corpus") {
    if (options.fixes) {
      throw new CliUsageError("--fixes only applies to the corpus command");
    }
    if (options.incidents) {
      throw new CliUsageError("--incidents only applies to the corpus command");
    }
    if (options.issues) {
      throw new CliUsageError("--issues only applies to the corpus command");
    }
    if (options.proximity) {
      throw new CliUsageError("--proximity only applies to the corpus command");
    }
    if (options.threads) {
      throw new CliUsageError("--threads only applies to the corpus command");
    }
    if (options.proximityDays !== undefined) {
      throw new CliUsageError(
        "--proximity-days only applies to the corpus command",
      );
    }
    if (options.bugLabels !== undefined) {
      throw new CliUsageError(
        "--bug-labels only applies to the corpus command",
      );
    }
  } else {
    // Checked after the loop, where the whole flag set is visible at once:
    // corpus with NO source would be a $0 no-op that looks like a scan, and
    // the error names all five so the fix is one copy-paste away.
    if (
      !options.fixes &&
      !options.incidents &&
      !options.issues &&
      !options.proximity &&
      !options.threads
    ) {
      throw new CliUsageError(
        "corpus needs at least one source: --fixes, --incidents, " +
          "--issues, --proximity or --threads",
      );
    }
    // Proximity suspects are computed over the fix set, so a --proximity run
    // IS a --fixes run. Applied here rather than in the shell so the
    // implication is one pure, tested rule instead of an I/O re-derivation.
    if (options.proximity) options.fixes = true;
    // --bug-labels is the value flag of --issues. Passing it without the
    // source would silently configure a walk that never consults the labels.
    if (options.bugLabels !== undefined && !options.issues) {
      throw new CliUsageError("--bug-labels requires --issues");
    }
    // Issue refs upgrade a classified set; they do not enter on their own.
    // --proximity has already implied --fixes, so --issues --proximity is
    // valid. --issues --threads is not: threads do not populate `working`.
    if (options.issues && !options.fixes && !options.incidents) {
      throw new CliUsageError(
        "--issues upgrades classified PRs; pass --fixes and/or --incidents",
      );
    }
  }
  // spec "--all misused on another command": --all is usage's own
  // operator-wide escape hatch, and valid on nothing else.
  if (options.all && command !== "usage") {
    throw new CliUsageError("--all only applies to usage");
  }
  if (options.kill !== undefined && command !== "activity") {
    throw new CliUsageError("--kill only applies to the activity command");
  }
  // The watch surface, validated after the loop for the same order-blindness.
  if (command === "watch") {
    if (once && options.watch !== undefined) {
      throw new CliUsageError(
        `--once cannot be combined with "${options.watch}"`,
      );
    }
    if (once) options.watch = "once";
    if (options.watch === undefined) {
      throw new CliUsageError(
        'watch needs an action: --once (one tick), "add", "remove", ' +
          '"status", "install" or "uninstall"',
      );
    }
    if (options.dryRun && options.watch !== "once") {
      throw new CliUsageError(
        `--dry-run only applies to watch --once, not "${options.watch}"`,
      );
    }
    // On watch, --post configures the repo being added — anywhere else in
    // the watch surface it would be a silently dropped intention.
    if (options.post && options.watch !== "add") {
      throw new CliUsageError(
        `--post with watch only applies to "watch add", not "${options.watch}"`,
      );
    }
    // Same rule for --on-push, for the same silently-dropped reason.
    if (options.onPush && options.watch !== "add") {
      throw new CliUsageError(
        `--on-push only applies to "watch add", not "${options.watch}"`,
      );
    }
  } else {
    if (once) {
      throw new CliUsageError("--once only applies to the watch command");
    }
    if (options.onPush) {
      throw new CliUsageError('--on-push only applies to "watch add"');
    }
  }
  if (options.interval !== undefined) {
    const allowed =
      (command === "watch" && options.watch === "install") ||
      (command === "gc" && options.gc === "install");
    if (!allowed) {
      throw new CliUsageError(
        "--interval only applies to watch install and gc install",
      );
    }
  }
  if (command === "gc" && options.gc !== undefined && options.dryRun) {
    throw new CliUsageError(
      `--dry-run only applies to bare gc, not "gc ${options.gc}"`,
    );
  }
  if (options.triage === "reply") {
    if (options.finding === undefined) {
      throw new CliUsageError("triage reply requires --finding <id>");
    }
    if (options.tag === undefined) {
      throw new CliUsageError("triage reply requires --tag <tag>");
    }
    if (options.bodyFile === undefined) {
      throw new CliUsageError("triage reply requires --body-file <path>");
    }
    // deferred and misclassified need --verdict only on a blocking finding,
    // which the command decides once it has read the finding.
    if (
      VERDICT_REQUIRED_TAGS.has(options.tag) &&
      options.verdict === undefined
    ) {
      throw new CliUsageError(
        `triage reply --tag ${options.tag} requires --verdict ` +
          "(upheld, rejected, or inconclusive)",
      );
    }
    if (options.tag === "applied" && options.verdict !== undefined) {
      throw new CliUsageError(
        "triage reply --tag applied cannot take --verdict " +
          "(applied pays no adjudicator)",
      );
    }
    if (options.issue !== undefined && options.tag !== "deferred") {
      throw new CliUsageError(
        "triage reply --issue only applies to --tag deferred",
      );
    }
  } else {
    if (options.finding !== undefined) {
      throw new CliUsageError("--finding only applies to triage reply");
    }
    if (options.tag !== undefined) {
      throw new CliUsageError("--tag only applies to triage reply");
    }
    if (options.bodyFile !== undefined) {
      throw new CliUsageError("--body-file only applies to triage reply");
    }
    if (options.verdict !== undefined) {
      throw new CliUsageError("--verdict only applies to triage reply");
    }
    if (options.issue !== undefined) {
      throw new CliUsageError("--issue only applies to triage reply");
    }
  }
  if (command === "config" && options.configSubcommand !== undefined) {
    options.configLayer = options.configLayer ?? "person";
  }
  return { command, options };
}

function applyValueFlag(
  options: CliOptions,
  flag: string,
  value: string,
): void {
  switch (flag) {
    case "--repo":
      options.repo = value;
      return;
    case "--base":
      options.base = value;
      return;
    case "--head":
      options.head = value;
      return;
    case "--agents":
      options.agents = value;
      return;
    case "--out":
      options.out = value;
      return;
    case "--gotchas":
      options.gotchas = value;
      return;
    case "--config":
      options.config = value;
      return;
    case "--model":
      options.model = value;
      return;
    case "--scout-model":
      noteRemovedFlag(options, flag);
      return;
    case "--from":
      options.from = value;
      return;
    case "--interval": {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(
          `--interval must be a positive integer (minutes), got: ${value}`,
        );
      }
      options.interval = parsed;
      return;
    }
    // >= 0, unlike every other numeric flag here: 0 is the documented
    // "disable this limit" value, not a nonsense input.
    case "--max-changed-lines":
      options.maxChangedLines = parseLimit(flag, value);
      return;
    case "--max-changed-files":
      options.maxChangedFiles = parseLimit(flag, value);
      return;
    // Retired with the dollar limits (platform-owned-cost S7): the value is
    // read and dropped, whatever it is, and the flag is announced once.
    case "--budget-usd":
    case "--billing":
      noteRemovedFlag(options, flag);
      return;
    case "--ci-mode": {
      if (value !== "gate" && value !== "advisory") {
        throw new CliUsageError(
          `--ci-mode must be gate or advisory, got: ${value}`,
        );
      }
      options.ciMode = value;
      return;
    }
    case "--level": {
      if (
        value !== "minimal" &&
        value !== "balanced" &&
        value !== "thorough" &&
        value !== "manual"
      ) {
        throw new CliUsageError(
          `--level must be minimal, balanced, thorough or manual, got: ${value}`,
        );
      }
      options.reviewLevel = value;
      return;
    }
    case "--finding":
      options.finding = value;
      return;
    case "--tag": {
      if (
        value !== "applied" &&
        value !== "dismissed" &&
        value !== "deferred" &&
        value !== "misclassified"
      ) {
        throw new CliUsageError(
          `--tag must be applied, dismissed, deferred or misclassified, ` +
            `got: ${value}`,
        );
      }
      options.tag = value;
      return;
    }
    case "--body-file":
      options.bodyFile = value;
      return;
    case "--verdict": {
      if (
        value !== "upheld" &&
        value !== "rejected" &&
        value !== "inconclusive"
      ) {
        throw new CliUsageError(
          `--verdict must be upheld, rejected or inconclusive, got: ${value}`,
        );
      }
      options.verdict = value;
      return;
    }
    // Kept as a raw string and handed to `git log --since=` verbatim: git's
    // date parser is the authority on what "24 months ago" means, and a
    // validator here could only be a worse second opinion. It MUST have its
    // own case — the switch's `default:` is --hop-budget's integer parser,
    // so a missing case would reject a perfectly good date with an error
    // naming a flag the operator never typed.
    case "--since":
      options.since = value;
      return;
    // Kept verbatim, exactly like --since: the 1..90 range rule belongs to
    // validateProximityDays in corpus/preflight.ts, next to the join that
    // consumes the number — an integer parser HERE would be a second opinion
    // the shell's validator contradicts. Same own-case reasoning as --since
    // (the switch's `default:` is --hop-budget's integer parser).
    case "--proximity-days":
      options.proximityDays = value;
      return;
    // Also verbatim: splitBugLabels owns the trim/dedupe rules, and the csv
    // must survive byte-for-byte so error messages can quote what was typed.
    case "--bug-labels":
      options.bugLabels = value;
      return;
    case "--issue": {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(
          `--issue must be a positive integer, got: ${value}`,
        );
      }
      options.issue = parsed;
      return;
    }
    case "--socket":
      options.socket = value;
      return;
    case "--db":
      options.db = value;
      return;
    case "--kill": {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(
          `--kill must be a positive integer (PID), got: ${value}`,
        );
      }
      options.kill = parsed;
      return;
    }
    default: {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(
          `--hop-budget must be a positive integer, got: ${value}`,
        );
      }
      options.hopBudget = parsed;
    }
  }
}

function parseLimit(flag: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new CliUsageError(
      `${flag} must be a non-negative integer (0 disables the limit), ` +
        `got: ${value}`,
    );
  }
  return parsed;
}

export type BaseRefSource = "flag" | "config" | "remote" | "fallback";

export interface BaseRefResolution {
  ref: string;
  source: BaseRefSource;
}

// C5 §3.6: `"config"` is RETIRED. Two files can carry `agents_dir` now, and
// one label covering both would tell the operator the value came from "the
// config" while leaving them to guess which of two files to open — for the
// single biggest spend lever in the file, whose prompt-set frontmatter picks
// every hunter's model.
export type AgentsDirSource = "flag" | "repo" | "global" | "env" | "default";

// What `dir` MEANS depends on `kind`, and the two cases are not
// interchangeable. A Bun-compiled binary embeds every prompt at a hashed,
// FLATTENED path (`/$bunfs/root/review-refuter-qkhw7k00.md`), and its
// containing "directory" is not one: `existsSync("/$bunfs/root")` is false and
// `Bun.Glob().scan({cwd})` on it THROWS ENOENT rather than yielding nothing.
// Only `Bun.file(<embedded path>)` reads. So in compiled mode there is no
// directory to join a basename onto — there is a MAP, and `dir` degrades to a
// display label for the plan card and the config row.
export interface AgentsDirResolution {
  // A real directory when `kind === "dir"`; a DISPLAY LABEL when `"bundled"`.
  // Never `/$bunfs/root`: that string is actionable to nobody and would name a
  // path that exists on no machine in every artifact it reached.
  dir: string;
  source: AgentsDirSource;
  kind: "dir" | "bundled";
  // Logical filename -> readable path. Present iff `kind === "bundled"`.
  files?: Record<string, string>;
  // The model profile's prompt set merged over the default one
  // (model-profiles S4), present only when that set overrides an agent file.
  // It names the merged set in provenance, as a directory basename names a
  // user set. Absent: the default set itself, exactly as before profiles.
  promptSet?: string;
}

// The label the shipped binary shows wherever a prompt-set path would go.
// A constant rather than a literal per site because `pr-hero init` already
// prints this exact wording for the same concept, and two copies drift the
// first time one of them is edited.
export const BUNDLED_AGENTS_DIR_LABEL = "bundled default (from engine)";

// THE read site for every agent file, and the reason it exists is that
// `path.join(agentsDir, agent.file)` is unfixable under compiled mode: the
// embedded name is hashed, so the logical basename joined onto anything names
// a file that does not exist. Callers ask this instead and never see the
// difference.
export function agentFilePath(
  resolution: Pick<AgentsDirResolution, "kind" | "dir" | "files">,
  file: string,
): string {
  if (resolution.kind === "bundled") {
    const embedded = resolution.files?.[file];
    if (embedded === undefined) {
      // A spec that names a prompt the build never embedded is a BUILD defect,
      // and it has to say so. Falling back to a join would hand the reader
      // "/$bunfs/root/<file>" — a path that reads plausibly, exists nowhere,
      // and sends them hunting a filesystem bug instead of a manifest gap.
      throw new Error(
        `the bundled prompt set has no "${file}" — the review spec references ` +
          "a prompt this build did not embed (asset-manifest.ts and the spec " +
          "have drifted)",
      );
    }
    return embedded;
  }
  return path.join(resolution.dir, file);
}

// The config seat as ONE object rather than three loose optionals. A value,
// the layer that spoke it, and the directory that value is relative TO are a
// single fact: split apart, a caller can hand over the GLOBAL file's
// `agents_dir` with the REPO's `.crysk/` as its base, which resolves a
// relative path against a directory the value never lived in and then labels
// the result `repo`. Grouped, that mistake does not type-check — which is the
// only mitigation available, because the two are both `string` and tsc cannot
// otherwise tell them apart (judgment ledger JD-14).
export interface AgentsDirConfigSeat {
  value: string;
  // Read off mergeConfig's source record by `agentsDirSeat` below: the merge
  // is the only thing that knows which layer won.
  layer: Extract<ConfigSource, "repo" | "global">;
  // The directory the RELATIVE case resolves against — the dirname of the
  // file `layer` names, never cwd and never the other layer's.
  dir: string;
}

// WHY `agents_dir` belongs in the config at all: requiring a flag that points
// into a SIBLING repository is the single thing that stopped this from being a
// one-word command inside the repo being reviewed. Recorded once in
// .crysk/config.json, `pr-hero review` needs no arguments.
//
// The relative case resolves against the CONFIG FILE's directory, not cwd: the
// config is the thing that names the path, so the path travels with it. A
// cwd-relative reading would make the same config mean different prompt sets
// depending on which subdirectory the developer happened to be standing in.
// After C5 "the config file" is whichever LAYER won, which is why the seat
// carries its own directory instead of taking one from the caller's context.
export function resolveAgentsDirSetting(input: {
  flag?: string | undefined;
  config?: AgentsDirConfigSeat | undefined;
  env?: string | undefined;
  cwd: string;
  // The runtime's packaged assets, injected. NOT a convenience: the real
  // `detectAssetMode()` reads `import.meta.dir`, which under `bun test` always
  // reports "dev", so the compiled branch below is unreachable from a test
  // without this seam — which is exactly how a shipped binary that could not
  // load a single prompt kept an entire offline suite green. Resolved lazily
  // inside the default branch so an explicit flag, config or env never pays
  // for asset detection.
  assets?: EngineAssets | undefined;
  // The active model profile (model-profiles S4). Absent: `claude`, whose
  // default set is the bundled one. `promptSets` is injected by tests only:
  // no profile ships a set yet (asset-manifest.ts PROFILE_PROMPT_FILES).
  profile?: ModelProfile | undefined;
  promptSets?: ProfilePromptSets | undefined;
}): AgentsDirResolution {
  if (input.flag) {
    return {
      dir: path.resolve(input.cwd, input.flag),
      source: "flag",
      kind: "dir",
    };
  }
  if (input.config) {
    return {
      dir: path.resolve(input.config.dir, input.config.value),
      source: input.config.layer,
      kind: "dir",
    };
  }
  if (input.env) {
    return {
      dir: path.resolve(input.cwd, input.env),
      source: "env",
      kind: "dir",
    };
  }
  const assets = input.assets ?? resolveEngineAssets();
  // The active profile's prompt set, file by file over the default set (S4).
  // Only here, in the default branch: a person's `--agents`, `agents_dir` or
  // env set above outranks the profile and is never mixed with it. With no
  // agent override (`claude`, or a set that only changes root prompts) the
  // resolution below is today's, byte for byte.
  const overrides = profilePromptSet(
    input.profile ?? FALLBACK_PROFILE,
    Object.keys(assets.bundledAgentFiles),
    input.promptSets,
  ).agents;
  const setName = (input.profile ?? FALLBACK_PROFILE).promptSet;
  if (Object.keys(overrides).length > 0 && setName !== undefined) {
    // A MAP, like the compiled binary's: the files now live in two places, so
    // there is no single directory to join a basename onto.
    return {
      dir: `${BUNDLED_AGENTS_DIR_LABEL}, prompt set ${setName}`,
      source: "default",
      kind: "bundled",
      files: { ...assets.bundledAgentFiles, ...overrides },
      promptSet: setName,
    };
  }
  // The compiled binary's default set is a MAP, never a directory: its
  // `defaultAgentsDir` is `path.dirname(<embedded path>)`, i.e. "/$bunfs/root",
  // which no `existsSync` accepts and no `Bun.Glob` can scan. Handing that
  // string on as a directory is the whole defect — every consumer downstream
  // would join a logical basename onto it and read a file that is not there.
  if (assets.mode === "compiled") {
    return {
      dir: BUNDLED_AGENTS_DIR_LABEL,
      source: "default",
      kind: "bundled",
      files: assets.bundledAgentFiles,
    };
  }
  return {
    dir: assets.defaultAgentsDir,
    source: "default",
    kind: "dir",
  };
}

// The seat, assembled from the merge's own source record. THIS is the one
// place that record is load-bearing at RUNTIME rather than for display
// (judgment ledger JD-14): a relative `"agents_dir": "./prompts"` in the
// global file must resolve under `~/.crysk/`, while the same string in the
// repo file resolves under `<repo>/.crysk/`. They are two different prompt
// sets — one the operator's, one the team's — and resolving the global value
// against the repo's directory picks a set nobody configured, or throws
// "agents dir does not exist" naming a path that appears in neither file.
//
// Pure and here rather than in the shell for CLAUDE.md's split: the FILES are
// the shell's business, the decision of which of them a value belongs to is
// not, and it is the half that has to be provable offline.
export function agentsDirSeat(input: {
  config: Pick<LocalConfig, "agents_dir">;
  sources: Pick<ConfigSources, "agents_dir">;
  repoConfigPath: string;
  globalConfigPath: string;
}): AgentsDirConfigSeat | undefined {
  const value = input.config.agents_dir;
  if (value === undefined) return undefined;
  // `agents_dir` is a `person` key, so `capped` cannot occur, and `default`
  // cannot occur for a value some layer demonstrably spoke. Everything that
  // is not `global` is therefore the repo file — written as the remainder
  // rather than as a second equality so a direction change cannot land the
  // value in a branch that silently drops it.
  const fromGlobal = input.sources.agents_dir === "global";
  return {
    value,
    layer: fromGlobal ? "global" : "repo",
    dir: path.dirname(
      fromGlobal ? input.globalConfigPath : input.repoConfigPath,
    ),
  };
}

export function emptyDiffMessage(
  baseRef: string,
  headRef: string,
  twoDot: boolean,
): string {
  return (
    `the diff ${baseRef}${twoDot ? ".." : "..."}${headRef} is empty; there ` +
    "is nothing to review. The usual cause is that head is already contained " +
    "in base (an already-merged branch), or that the branch's changes were " +
    "reverted."
  );
}

// The other empty diff: the range had changes, but every one of them was in a
// generated file the size gate excludes, so the EFFECTIVE diff — the one the
// hunters would be handed — is empty. Treated exactly like the empty-range
// case above rather than spawning hunters on an empty patch: three sessions
// reading nothing is a bill for no review at all.
export function allExcludedMessage(droppedPaths: string[]): string {
  return (
    `every changed file is excluded from review ` +
    `(${listPaths(droppedPaths)}), so the effective diff is empty and there ` +
    "is nothing to review. Nothing was spawned and nothing was spent."
  );
}

export interface NumstatDiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

export interface NumstatFile {
  // The DESTINATION path — see resolveNumstatPath.
  path: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

// `git diff --numstat` emits `<added>\t<deleted>\t<path>` per file, and for a
// binary file both counters are a literal `-`. A binary file is still a
// changed file (it counts toward `files`) but contributes no lines — reading
// `-` as NaN would poison the whole cost estimate.
export function parseNumstatFiles(raw: string): NumstatFile[] {
  const out: NumstatFile[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    const fields = line.split("\t");
    if (fields.length < 3) continue;
    // The path field may itself contain tabs only in quoted form, which git
    // escapes; joining the remainder keeps such a path whole instead of
    // truncating it at the first tab.
    const rawPath = fields.slice(2).join("\t");
    out.push({
      path: resolveNumstatPath(rawPath),
      insertions: countField(fields[0]),
      deletions: countField(fields[1]),
      binary: fields[0] === "-" && fields[1] === "-",
    });
  }
  return out;
}

// A rename does NOT arrive as a plain path. git renders it either whole
// (`old/name => new/name`) or with the common prefix/suffix factored out
// (`src/{old => new}/file.ts`, and the one-sided `src/{ => sub}/file.ts` /
// `src/{old => }/file.ts`). WHY resolving to the DESTINATION matters: every
// consumer here matches the path against globs, and `src/{a => b}/x.min.js`
// matches no exclusion pattern at all — a renamed lockfile would silently
// stop being excluded and push a small PR over the gate.
//
// The SAME globs also meet git's C-quoting, which `core.quotepath` leaves on by
// default for any non-ASCII path (`"canci\303\263n.min.js"`): the leading quote
// makes every pattern miss. Found by pr-hero reviewing its own PR #1 — the patch
// filter unquoted and this did not, so an excluded file vanished from
// diff.patch while its lines stayed in the count. Unquote LAST: git quotes only
// the side that needs it (`a.min.js => "canci\303\263n.min.js"`), so unquoting
// before resolving is a no-op that leaves the destination still quoted.
function resolveNumstatPath(field: string): string {
  return unquotePath(resolveRenameField(field));
}

function resolveRenameField(field: string): string {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(field);
  if (braced !== null) {
    // The one-sided forms leave an empty segment behind (`src/` + `` +
    // `/file`), so collapse the doubled separator the substitution creates.
    return collapseSeparators(`${braced[1]}${braced[3]}${braced[4]}`);
  }
  const arrow = field.indexOf(" => ");
  return arrow === -1 ? field : field.slice(arrow + 4);
}

function collapseSeparators(p: string): string {
  return p.replace(/\/{2,}/g, "/");
}

// The aggregate view, a pure sum over the per-file one: two parsers of the
// same format would drift, and the cost estimate and the size gate must
// never disagree about how big a diff is.
export function parseNumstat(raw: string): NumstatDiffStat {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const file of parseNumstatFiles(raw)) {
    files++;
    insertions += file.insertions;
    deletions += file.deletions;
  }
  return { files, insertions, deletions };
}

function countField(field: string | undefined): number {
  const parsed = Number(field);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function runDirCandidate(
  root: string,
  headSha: string,
  n: number,
): string {
  return path.join(root, `${headSha.slice(0, 8)}-${n}`);
}

export function assertOutsideRepo(runDir: string, repoRoot: string): void {
  const resolvedRun = path.resolve(runDir);
  const resolvedRepo = path.resolve(repoRoot);
  if (
    resolvedRun === resolvedRepo ||
    resolvedRun.startsWith(`${resolvedRepo}${path.sep}`)
  ) {
    throw new CliUsageError(
      `run dir ${resolvedRun} is inside the reviewed repo ${resolvedRepo}. ` +
        "Prompts and artifacts written inside the tree show up in the " +
        "hunters' own Grep results and contaminate the review — pick a " +
        "--out outside the repo.",
    );
  }
}

// repoId rides along with the run dir so the caller's fail-soft metrics
// ingest (W4 / #23) can reuse the SAME resolveRepoHome call below instead of
// paying for a second gitOriginUrl lookup. --out still skips resolveRepoHome
// itself (an explicit dir needs no ~/.crysk/repos/<id> registry, and must
// never gain the side effect of creating one just to learn an id — W4 Phase
// 6 remediation, GitHub #23 option D) — but it now tries origin via
// tryOriginRepoId (persist:false semantics) so a --out run on a checkout
// WITH a resolvable origin still ingests. repoId is null only when that
// origin lookup itself fails — the same no-origin escape hatch every other
// global-state path already has, never a throw.
export async function createRunDir(
  options: CliOptions,
  repoRoot: string,
  headSha: string,
): Promise<{ runDir: string; repoId: string | null }> {
  if (options.out) {
    const explicit = path.resolve(options.out);
    assertOutsideRepo(explicit, repoRoot);
    await mkdir(explicit, { recursive: true });
    const { tryOriginRepoId } = await import("../home");
    return { runDir: explicit, repoId: await tryOriginRepoId(repoRoot) };
  }
  const { resolveRepoHome } = await import("../home");
  const repoHome = await resolveRepoHome({
    home: os.homedir(),
    operatorRoot: repoRoot,
    persist: true,
  });
  const root = repoHome.paths.runs;
  // Smallest unused integer, so a second review of the same commit never
  // overwrites the first one's artifacts — a run that cost money is evidence.
  for (let n = 1; ; n++) {
    const candidate = runDirCandidate(root, headSha, n);
    if (existsSync(candidate)) continue;
    assertOutsideRepo(candidate, repoRoot);
    await mkdir(candidate, { recursive: true });
    return { runDir: candidate, repoId: repoHome.repoId };
  }
}

// Threat matrix, ported from the lab: a ReviewSpec's `file` values name the
// .md files that become the SYSTEM PROMPTS of spawned sessions. A basename
// that escapes agentsDir (separator, `..`, or an absolute path) must fail
// loud before any spawn, never be silently joined against a location the
// caller did not choose.
export function assertBasenameOnly(file: string, index: number): void {
  if (
    file.includes("/") ||
    file.includes("\\") ||
    file.includes("..") ||
    path.isAbsolute(file)
  ) {
    throw new CliUsageError(
      `spec.agents[${index}].file must be a plain basename (no "/", "\\", ` +
        `"..", or absolute paths), got: ${JSON.stringify(file)}`,
    );
  }
}

export const AGENT_FILE_PATTERNS = ["deep-review-*.md", "review-*.md"];

// BIDIRECTIONAL on purpose, and this is the check that pays for itself. A spec
// that omits a file the dir carries silently drops that hunter — the run
// completes, the artifacts validate, the cost looks normal, and nothing
// downstream notices. So: every file the spec names must exist, AND every
// agent file present must be named.
//
// The lifecycle hunter was retired from the default spec (2026-11-08: on the
// benchmarks it added almost nothing the other hunters missed, for about 37%
// of the cost and wall time). A custom set copied from an older default still
// carries its file, so that one file gets the way out in its message.
const RETIRED_AGENT_HINTS: Record<string, string> = {
  "deep-review-lifecycle.md":
    "; the lifecycle hunter was retired from the default spec: delete the " +
    "file, or keep the hunter with " +
    "CRYSK_EXTRA_HUNTERS=lifecycle:deep-review-lifecycle.md",
};

// A hunter that JOINS the default spec needs no hint here: a custom set copied
// from an older default that lacks the general hunter's file runs the bundled
// one with a warning instead (withBundledGeneralPrompt), so the missing-file
// problem below never names it on a review.

// Prompt files of a removed hunter that a custom set copied from an older
// default may still carry, with the note each one prints. Not a problem and
// never used: the directory check lets them pass and says so once instead
// (ignoredAgentFileWarnings). A spec that names one of them (an old hunter
// kept with CRYSK_EXTRA_HUNTERS and the user's own copy) uses it instead.
const IGNORED_AGENT_FILES: ReadonlyMap<string, string> = new Map([
  ["deep-review-parity.md", PARITY_REMOVED],
  ["deep-review-logic.md", SPECIALISTS_REPLACED],
  ["deep-review-reliability.md", SPECIALISTS_REPLACED],
  ["deep-review-resilience.md", SPECIALISTS_REPLACED],
  ["deep-review-security.md", SPECIALISTS_REPLACED],
]);

// One warning per ignored file that is present and that no agent of the spec
// names, in the order of the set above. A spec that names the file uses it and
// has nothing to say.
function ignoredAgentFileWarnings(
  specFiles: readonly string[],
  presentFiles: readonly string[],
): string[] {
  return [...IGNORED_AGENT_FILES]
    .filter(
      ([file]) => presentFiles.includes(file) && !specFiles.includes(file),
    )
    .map(([file, note]) => `${file} ${note}`);
}

export function agentsDirProblems(
  specFiles: string[],
  presentFiles: string[],
): string[] {
  const problems: string[] = [];
  const present = new Set(presentFiles);
  const named = new Set(specFiles);
  for (const file of named) {
    if (!present.has(file)) {
      problems.push(
        `the spec references "${file}" but the dir does not have it`,
      );
    }
  }
  for (const file of presentFiles) {
    if (!named.has(file) && !IGNORED_AGENT_FILES.has(file)) {
      problems.push(
        `the dir has "${file}" but no agent in the spec references it ` +
          `(it would never run)${RETIRED_AGENT_HINTS[file] ?? ""}`,
      );
    }
  }
  return problems.sort();
}

// The impure half of the agents-dir chain: the seat's `configDir` is the
// dirname of the file the WINNING layer lives in (agentsDirSeat, JD-14), and
// only the existence check below touches the disk.
export function resolveAgentsDir(
  // Narrowed to what it actually reads: `--agents` is the only flag in play,
  // and a wider type would let a caller believe this consults others.
  options: Pick<CliOptions, "agents">,
  loaded: EffectiveConfig,
  // Injected only by tests, which cannot otherwise reach the compiled branch:
  // detectAssetMode() reads `import.meta.dir` and always reports "dev" under
  // `bun test`.
  assets?: EngineAssets,
  // The active model profile and, in tests only, its prompt sets
  // (model-profiles S4). Absent: `claude`, today's resolution.
  prompts: Pick<
    Parameters<typeof resolveAgentsDirSetting>[0],
    "profile" | "promptSets"
  > = {},
): AgentsDirResolution {
  const seat = agentsDirSeat({
    config: loaded.effective,
    sources: loaded.sources,
    repoConfigPath: loaded.repoConfigPath,
    globalConfigPath: loaded.globalConfigPath,
  });
  const resolution = resolveAgentsDirSetting({
    flag: options.agents,
    ...(seat === undefined ? {} : { config: seat }),
    env: readBrandEnv(process.env, "AGENTS_DIR")?.value,
    cwd: process.cwd(),
    ...(assets === undefined ? {} : { assets }),
    ...prompts,
  });
  // Only a DIRECTORY can be checked for existence, and this gate running
  // unconditionally is the whole shipped defect: the compiled binary's bundled
  // set has no directory, `existsSync` on the embedded root is false, and every
  // run of the released binary died here with "agents dir does not exist"
  // before a single step spawned. A bundled set's conformance is checked by
  // preflightAgentsDir over the manifest's keys instead.
  if (resolution.kind === "dir" && !existsSync(resolution.dir)) {
    throw new CliError(`agents dir does not exist: ${resolution.dir}`, {
      cls: { kind: "prompt-set" },
    });
  }
  return resolution;
}

// The agent files a directory holds, by basename.
async function scanAgentFiles(dir: string): Promise<Set<string>> {
  const present = new Set<string>();
  for (const pattern of AGENT_FILE_PATTERNS) {
    for await (const entry of new Bun.Glob(pattern).scan({ cwd: dir })) {
      present.add(entry);
    }
  }
  return present;
}

// The general hunter's prompt file, the one hunter of the product spec.
export const GENERAL_AGENT_FILE = "deep-review-general.md";

// A custom directory copied from a default older than the general hunter has
// no `deep-review-general.md`. Warn, never error (single-hunter-integration
// S3, as the parity retirement did): the platform's stored setups and a
// floating `v0` would otherwise fail every review of such a directory. The
// general hunter runs the bundled prompt; every other agent file still comes
// from the directory, and the two-way check (preflightAgentsDir) still runs
// over everything the directory holds. The resolution becomes a file map, the
// form agentFilePath and the pipeline already read for the bundled set; its
// `source` is unchanged, so the directory's frontmatter still routes its own
// agents, and its prompt set keeps the directory's name.
export async function withBundledGeneralPrompt(
  agents: AgentsDirResolution,
  specFiles: readonly string[],
  bundledGeneralPath: string | undefined,
): Promise<{ agents: AgentsDirResolution; warnings: string[] }> {
  if (
    agents.kind !== "dir" ||
    bundledGeneralPath === undefined ||
    !specFiles.includes(GENERAL_AGENT_FILE)
  ) {
    return { agents, warnings: [] };
  }
  const present = await scanAgentFiles(agents.dir);
  if (present.has(GENERAL_AGENT_FILE)) return { agents, warnings: [] };
  const files: Record<string, string> = {};
  for (const file of present) files[file] = path.join(agents.dir, file);
  files[GENERAL_AGENT_FILE] = bundledGeneralPath;
  return {
    agents: {
      ...agents,
      kind: "bundled",
      files,
      promptSet: agents.promptSet ?? (path.basename(agents.dir) || agents.dir),
    },
    warnings: [
      `${agents.dir} has no ${GENERAL_AGENT_FILE}: the general hunter runs ` +
        "the bundled prompt. To use your own, copy " +
        `prompts/default/${GENERAL_AGENT_FILE} from the crysk package into ` +
        "that directory and edit it",
    ],
  };
}

// The second hunter's prompt is the engine's own (`prompts/whole-change.md`),
// so it joins any prompt set, a person's directory included, without that
// directory having to hold it. The resolution becomes a file map for the same
// reason as above, and keeps its `source` and its name.
export const SECOND_HUNTER_FILE = "whole-change.md";

export async function withSecondHunterPrompt(
  agents: AgentsDirResolution,
  promptPath: string,
): Promise<AgentsDirResolution> {
  const files: Record<string, string> = { ...agents.files };
  if (agents.kind === "dir") {
    for (const file of await scanAgentFiles(agents.dir)) {
      files[file] = path.join(agents.dir, file);
    }
  }
  files[SECOND_HUNTER_FILE] = promptPath;
  const name = agents.promptSet ?? path.basename(agents.dir);
  return {
    ...agents,
    kind: "bundled",
    files,
    ...(agents.kind === "dir" ? { promptSet: name } : {}),
  };
}

// Returns the warnings of the check that passed (ignoredAgentFileWarnings), for
// the caller to print: this function is pure of any output channel.
export async function preflightAgentsDir(
  agents: Pick<AgentsDirResolution, "kind" | "dir" | "files">,
  specFiles: string[],
): Promise<string[]> {
  // A bundled set: the manifest's keys ARE the present set, and there is
  // nothing to scan: Bun.Glob().scan() over the embedded root THROWS ENOENT
  // rather than yielding nothing, so a bundled set reaching the glob is not a
  // degraded check but a crash. Key ORDER is irrelevant here — unlike the
  // fingerprint, agentsDirProblems compares sets bidirectionally.
  const present =
    agents.kind === "bundled"
      ? new Set(Object.keys(agents.files ?? {}))
      : await scanAgentFiles(agents.dir);
  const problems = agentsDirProblems(specFiles, [...present]);
  if (problems.length > 0) {
    throw new CliError(
      `prompt set ${agents.dir} does not match the review spec:\n` +
        problems.map((p) => `  - ${p}`).join("\n"),
      { cls: { kind: "prompt-set" } },
    );
  }
  return ignoredAgentFileWarnings(specFiles, [...present]);
}

// EXPERIMENT (odd/tasks/logic-hunter.md T3): benchmark-only hunter fan-out,
// parsed once at localReviewSpec()'s call site below and INERT when unset —
// no other caller of this env var exists anywhere in production wiring.
// Format: "key:file[,key:file...]", e.g.
// "logic:deep-review-logic.md,reliability-b:deep-review-reliability.md" (a
// second leg on an EXISTING hunter file, distinguished only by key). Strict
// on purpose: a malformed value must fail loud rather than silently run
// fewer hunters than the operator asked for.
function parseExtraHunters(read: BrandEnvValue | undefined): AgentSpec[] {
  if (read === undefined) return [];
  const { value: raw, name } = read;
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  return trimmed.split(",").map((rawEntry, i) => {
    const entry = rawEntry.trim();
    const sep = entry.indexOf(":");
    if (sep <= 0 || sep === entry.length - 1) {
      throw new CliUsageError(
        `${name}[${i}] must be "key:file.md", got: ${JSON.stringify(rawEntry)}`,
      );
    }
    const key = entry.slice(0, sep).trim();
    const file = entry.slice(sep + 1).trim();
    if (!isSafeSlug(key)) {
      throw new CliUsageError(
        `${name}[${i}].key "${key}" is not a safe slug ` +
          "(^[a-z0-9]+(?:-[a-z0-9]+)*$, 1-64 chars)",
      );
    }
    if (!file.endsWith(".md") || file.length <= ".md".length) {
      throw new CliUsageError(
        `${name}[${i}].file "${file}" must be a ".md" basename`,
      );
    }
    assertBasenameOnly(file, i);
    return { key, file, role: "hunter" as const };
  });
}

// Local mode's wiring: the one general hunter and the refuter. It replaced
// the four specialist hunters (logic, reliability, resilience, security) on
// 2026-11-26: on the Martian benchmark it costs about a third and is more
// precise, and catches fewer severe defects (numbers in CHANGELOG.md;
// single-hunter-integration S1). Deliberately NOT
// defaultReviewSpec() — that one keeps the lab's legacy wiring (two of the
// specialists and the conditional parity hunter), no longer part of the
// product. Hunter keys stay inside the findings-schema v1.1.0 specialty set,
// which validateReviewSpec enforces.
//
// `env` is injectable (defaults to `process.env`) so PRHERO_EXTRA_HUNTERS can
// be exercised offline without mutating the real environment — same pattern
// as ui/primitives.ts's styleEnabled(). Unset or empty, this function returns
// byte-identical output to before T3 (test/review/preflight.test.ts pins it).
//
// `secondHunter` (config `second_hunter`): a second hunter with its own prompt
// reads the change as a whole beside the general one. Both then read it
// unsplit unless a batch knob is set: that is how the pair was measured, and
// splitting is what made one hunter cost more than the two.
export function localReviewSpec(
  env: Record<string, string | undefined> = process.env,
  secondHunter = false,
): ReviewSpec {
  // CRYSK_HUNTER_BATCH_LINES / CRYSK_HUNTER_BATCH_FILES: the segment budgets
  // (ReviewSpec.hunterBatchLines/Files). Unset or empty takes the default,
  // 0 turns that budget off. WHY 10 files / 800 lines: on 15 large PRs the
  // re-found applied findings were 13 unsegmented, 15 at 20 files, 21 at 10,
  // 20 at 5 (odd/tasks/segmented-hunter.md L8): recall stops rising at 10.
  const batchLines = withUsageClass(
    { kind: "config-parse", source: "extra-hunters" },
    () =>
      parseHunterBatchLines(readBrandEnv(env, "HUNTER_BATCH_LINES")) ??
      (secondHunter ? 0 : DEFAULT_HUNTER_BATCH_LINES),
  );
  const batchFiles = withUsageClass(
    { kind: "config-parse", source: "extra-hunters" },
    () =>
      parseHunterBatchLines(
        readBrandEnv(env, "HUNTER_BATCH_FILES"),
        "changed files per hunter batch",
      ) ?? (secondHunter ? 0 : DEFAULT_HUNTER_BATCH_FILES),
  );
  return {
    agents: [
      { key: "general", file: GENERAL_AGENT_FILE, role: "hunter" },
      ...(secondHunter
        ? [
            {
              key: SECOND_HUNTER_KEY,
              file: SECOND_HUNTER_FILE,
              role: "hunter" as const,
            },
          ]
        : []),
      // The boundary, not the three throws: assertBasenameOnly inside
      // parseExtraHunters is a fourth usage throw of the same parse (T2d-1).
      ...withUsageClass({ kind: "config-parse", source: "extra-hunters" }, () =>
        parseExtraHunters(readBrandEnv(env, "EXTRA_HUNTERS")),
      ),
      { key: "refuter", file: "review-refuter.md", role: "refuter" },
    ],
    ...(batchLines > 0 ? { hunterBatchLines: batchLines } : {}),
    ...(batchFiles > 0 ? { hunterBatchFiles: batchFiles } : {}),
  };
}

// Strict like parseExtraHunters: a value that is not a plain non-negative
// integer fails loud rather than silently running unbatched.
export const DEFAULT_HUNTER_BATCH_FILES = 10;
export const DEFAULT_HUNTER_BATCH_LINES = 800;

// Undefined when unset or empty, so the caller applies its default.
function parseHunterBatchLines(
  read: BrandEnvValue | undefined,
  unit = "changed lines per hunter batch",
): number | undefined {
  if (read === undefined) return undefined;
  const trimmed = read.value.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(
      `${read.name} must be a non-negative integer (${unit}), got: ${JSON.stringify(read.value)}`,
    );
  }
  return Number.parseInt(trimmed, 10);
}

export type ConfigDirection = "person" | "repo" | "capped";

// Declared per key, and this table IS the known-key set for both parsers and
// the merge — both derive from it below rather than restating it, because a
// second hand-written key list is how the table and the parser drift apart
// with nothing firing. A key added to LocalConfig without a row here fails
// tsc: an undeclared direction is a bug, never a silent default.
//
// The `capped` rows exist because the spend rule the watcher writes down
// (src/watch/preflight.ts:43-47) is DIRECTIONAL: the danger is a committed
// repo file enlarging the OPERATOR's bill, never the reverse. Plain
// specificity cannot express that asymmetry — "repo wins" lets a team raise
// my bill, "person wins" forbids a team from being more frugal.
export const CONFIG_DIRECTION: Record<keyof LocalConfig, ConfigDirection> = {
  agents_dir: "person",
  // `repo`, and this is the one that costs money if it is wrong:
  // resolveBaseRef checks the config value BEFORE the remote head, so a
  // global default_base would sit ahead of an autodetection that already
  // solves the common case for free. Every quiet repo whose default branch
  // differs would review the wrong range with a plausible branch name on the
  // plan card — verbatim the "wrong answer with a plausible face" failure the
  // comment at the top of this file names.
  default_base: "repo",
  suspicion_priors: "repo",
  // Per-field below — the two fields disagree, which is why SUMMARY_DIRECTION
  // exists. This row declares the key for the known-key set; the merge
  // descends into it rather than folding the object whole.
  summary: "capped",
  // Which model runs each role and which Claude credential pays for it are the
  // operator's decisions: a committed file must not move them onto another
  // model or another bill. Both are PERSON_ONLY_KEYS, refused in a repo file.
  models: "person",
  credentials: "person",
  // Which model profile the review runs (openai-profile S1): it picks every
  // step's model and so the bill, like `models`, so it is person-only too.
  profile: "person",
  max_verification_steps: "capped",
  max_concurrent_steps: "capped",
  max_changed_lines: "capped",
  max_changed_files: "capped",
  // `capped`: switching it on adds one judge spawn per blocking finding, so a
  // committed file may turn it off but never on against the operator's global
  // ceiling.
  materiality_gate: "capped",
  // `capped` for the same reason: it adds a model step to every review that
  // finds something.
  check_findings: "capped",
  // `capped`: it adds claims to that step and downloads library source.
  check_suspicions: "capped",
  // `capped`: it can add a second session to that step and downloads too.
  check_libraries: "capped",
  // `capped`: it adds a whole hunter session to every review.
  second_hunter: "capped",
  post: "capped",
  // `person`: a global floor applies to every repo, and a repo file overrides
  // it either way. It changes only what a PR shows, never what a review costs,
  // so the spend asymmetry behind `capped` does not apply.
  post_min_severity: "person",
  ci_review_policy: "repo",
  ci_max_attempts: "repo",
  ci_max_reviews: "repo",
  ci_rereview_min_score: "repo",
  ci_blocking_weight: "repo",
  ci_advisory_weight: "repo",
  ci_trusted_actors: "repo",
  ci_admission_observe_only: "repo",
};

// The ONE nested key, so this is a second table and not a pattern. `enabled`
// takes the cap because it switches spend on. `summary.model` is gone: the
// summary model is the `summary` role under `models` (see parseSummaryConfig).
export const SUMMARY_DIRECTION: Record<keyof SummaryConfig, ConfigDirection> = {
  enabled: "capped",
};

export interface LocalConfig {
  suspicion_priors: SuspicionPrior[];
  // Both optional, and both exist to make `pr-hero review` a zero-flag
  // command: the prompt set lives in a sibling repo, and the default branch is
  // a property of THIS repo that no constant can know.
  agents_dir?: string;
  default_base?: string;
  summary?: SummaryConfig;
  // Role -> model list (S1). A role not listed uses `default`, and with no
  // `default` the step keeps its prompt's model.
  models?: ModelsConfig;
  // Which Claude credential is used, in order (S5).
  credentials?: CredentialsConfig;
  // The model profile id (openai-profile S1). Absent: the fallback profile.
  // `models` still outranks it role by role.
  profile?: string;
  // Item 7: unattended bound on the verify queue. Absent means
  // DEFAULT_MAX_VERIFICATION_STEPS. 0 is legal — every queued prior lands
  // `unconfirmed` (the pause switch, same shape as watch daily_cap).
  max_verification_steps?: number;
  // Admission cap on in-flight steps (hunter, refuter, verify, adjudicate,
  // summarizer attempts). Absent means unlimited: no gate is built.
  // Positive only: 0 would admit nothing and wedge every run.
  max_concurrent_steps?: number;
  max_changed_lines?: number;
  max_changed_files?: number;
  // Opt-in judge that demotes immaterial blocking findings to advisory
  // (review/materiality-gate.ts). Absent means off.
  materiality_gate?: boolean;
  // Opt-in check of every finding about to post, in the refuter's place
  // (review/finding-check.ts). Absent means off.
  check_findings?: boolean;
  // Opt-in: the hunters also hand over what they could not settle, and the
  // finding check settles it (review/suspicions.ts). Needs `check_findings`.
  check_suspicions?: boolean;
  // Opt-in: the finding check reads the published source of a library it has to
  // know to answer (review/finding-check.ts). Needs `check_findings`.
  check_libraries?: boolean;
  // Opt-in: a second hunter on another model reads the change as a whole beside
  // the general one, and neither is split (localReviewSpec). Absent means off.
  second_hunter?: boolean;
  post?: boolean;
  // The lowest finding a PR review posts (pr/post-floor.ts). Absent posts all.
  post_min_severity?: PostMinSeverity;
  // CI admission: when to spend on a synchronize push (see ci/review-admission.ts).
  ci_review_policy?: CiReviewPolicyMode;
  ci_max_attempts?: number;
  ci_max_reviews?: number;
  ci_rereview_min_score?: number;
  ci_blocking_weight?: number;
  ci_advisory_weight?: number;
  ci_trusted_actors?: string[];
  // When true, admission still evaluates and logs the would-be decision but
  // never suppresses a review (Phase 1 rollout — observe-only).
  ci_admission_observe_only?: boolean;
}

export interface SummaryConfig {
  enabled?: boolean;
}

// The Claude credentials a run may use, in the order they are tried (S5).
// A closed vocabulary on purpose: this key is exempt from the credential
// deny-list only because no value it admits can be a secret.
export const CLAUDE_CREDENTIAL_KINDS = ["subscription", "api_key"] as const;
export type ClaudeCredentialKind = (typeof CLAUDE_CREDENTIAL_KINDS)[number];

export interface CredentialsConfig {
  readonly claude?: readonly ClaudeCredentialKind[];
}

export interface SummarySettings {
  enabled: boolean;
  model?: string;
}

export const EMPTY_LOCAL_CONFIG: LocalConfig = {
  suspicion_priors: [],
};

// What a layer SAID, not what the engine will use — every key optional,
// including the array LocalConfig declares required.
//
// WHY the distinction is load-bearing rather than cosmetic: a merge whose
// input cannot represent absence has already destroyed the fact it needs to
// fold on. Under LocalConfig a repo file that omits `suspicion_priors`
// hands the merge a materialised `[]`, the fold sees the repo layer speak,
// and provenance reports `repo` for a value that file never named. That is a
// lie in pipeline.json and in `pr-hero config`, and no amount of care in the
// merge can recover the bit the parser threw away.
//
// LocalConfig itself is unchanged: it is the EFFECTIVE config, the single
// shape the resolvers receive, produced once at the end of mergeConfig.
export type ConfigLayer = Partial<LocalConfig>;

// Derived, never restated: D2's "the table IS the known-key set" is only true
// if the parsers actually read the table. `Object.keys` rather than `in`,
// because `in` would admit `toString` and every other prototype member as a
// known key.
const KNOWN_CONFIG_KEYS = new Set<string>(Object.keys(CONFIG_DIRECTION));

// Keys a committed repo file may never set. Wider than "direction is person":
// `agents_dir` and `post_min_severity` are person-direction keys a repo file
// may still name. These three choose a model or a bill.
const PERSON_ONLY_KEYS = new Set<string>(["models", "credentials", "profile"]);

const LOCAL_CONFIG_KEYS = new Set<string>(
  Object.keys(CONFIG_DIRECTION).filter((key) => !PERSON_ONLY_KEYS.has(key)),
);

const GLOBAL_CONFIG_KEYS = new Set<string>(
  Object.keys(CONFIG_DIRECTION).filter(
    (key) => CONFIG_DIRECTION[key as keyof LocalConfig] !== "repo",
  ),
);

// The two file labels every rejection is templated over. A shared validator
// that hardcodes one file name sends the operator to edit the wrong file the
// moment the other file is the malformed one.
const REPO_CONFIG_LABEL = ".crysk/config.json";
const GLOBAL_CONFIG_LABEL = "~/.crysk/config.json";

// `.crysk/config.json` is optional and every setting inside it is optional —
// an absent config is a legal, complete configuration (summary activation is
// resolved by resolveSummary). What is NOT tolerated is a malformed one: a
// typo'd key silently read as "no priors" is exactly how a setting stops
// applying without anyone noticing, so shape violations throw.
// WHY summary defaults on: it is the first defaulted setting that spends
// money, and a silent opt-out would make a normal review's bill differ from
// the plan. `--no-summary` and `summary.enabled: false` are the explicit exits.
//
// WHY it returns a ConfigLayer and no longer materialises the array: the
// return object used to write `suspicion_priors` (and the removed
// `parity_trigger_paths`) unconditionally, because LocalConfig required them.
// That destroyed the difference between "the file said []" and "the file never mentioned it" —
// and the merge downstream can only report truthful provenance for a key it
// can still see was absent. The `?? []` locals below stay exactly as they
// are: they feed the validators, and validating an absent key against the
// empty array is what keeps every error string byte-identical.
// The repo layer's usage errors carry the repo-config class (T2d-1). The person
// layer's errors carry no class (see parseGlobalConfig).
// `label` is the file name an error should show: a repo still on the legacy
// `.prhero/` passes `.prhero/config.json`, so the message names the file that
// was actually read.
// `warnings` collects what the file says that still works but is on its way
// out (today: `summary.model: "haiku"`). Returned as data, never printed here:
// this module is the pure half, and the shells decide where a warning goes.
export function parseLocalConfig(
  raw: string,
  label: string = REPO_CONFIG_LABEL,
  warnings?: string[],
): ConfigLayer {
  return withUsageClass({ kind: "config-parse", source: "repo-config" }, () =>
    parseConfigLayer(raw, label, LOCAL_CONFIG_KEYS, true, warnings),
  );
}

// The global layer's parser: same JSON dialect, same validators, same strict
// unknown-key rejection — it differs only in which keys it admits and in the
// file it names. It admits every key whose direction is not `repo`, and
// rejects the three that are, because no global answer to them could be
// right: two are lists of paths inside one repository and the third selects a
// commit range ahead of an autodetection that already works.
export function parseGlobalConfig(
  raw: string,
  label: string = GLOBAL_CONFIG_LABEL,
  warnings?: string[],
): ConfigLayer {
  return parseConfigLayer(raw, label, GLOBAL_CONFIG_KEYS, false, warnings);
}

// S2's clean break: `routing` is not read alongside `models`, it is refused
// with the one thing that fixes it. Checked BEFORE the unknown-key and the
// per-person checks, so a repo file gets this message too and not "routing is
// a per-person key", which would send the operator to move a dead key.
export const REMOVED_ROUTING_MESSAGE =
  '`routing` is gone: set models per role, e.g. `"models": {"hunter.general": ["claude:opus-latest"]}`';

// `summary.model` is gone too (L6 item 1), except for the one value `crysk
// init` used to write, which is accepted with a warning (parseSummaryConfig).
const SUMMARY_MODEL_EXAMPLE =
  '`"models": {"summary": ["claude:haiku-latest"]}`';
const SUMMARY_MODEL_INIT_VALUE = "haiku";
const SUMMARY_MODEL_CONVERTED = ["claude:haiku-latest"] as const;

// `??` is what makes an explicit `null` mean "absent" for the two arrays, and
// the returned layer has to agree with it: `{"suspicion_priors": null}`
// validates as the empty array, so it must not claim the layer spoke either.
function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function parseOptionalBoolean(
  value: unknown,
  key: string,
  file: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new CliUsageError(`${file} ${key} must be a boolean`);
  }
  return value;
}

function parseConfigLayer(
  raw: string,
  file: string,
  admitted: ReadonlySet<string>,
  isRepoFile: boolean,
  warnings: string[] | undefined,
): ConfigLayer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliUsageError(
      `${file} is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliUsageError(`${file} must be a JSON object`);
  }
  const config = parsed as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key === "routing") {
      throw new CliUsageError(`${file}: ${REMOVED_ROUTING_MESSAGE}`);
    }
    // The removed stage's key: still admitted in both layers (a stored person
    // profile, a committed repo file), never read, said out loud once per file.
    if (key === "scout") {
      warnings?.push(`${file}: scout ${SCOUT_REMOVED}`);
      continue;
    }
    // The removed hunter's key, in either layer: it used to be refused in a
    // person file as a per-repo key, and telling someone to move a dead key to
    // another file would be wrong. Whatever the value, it is never read.
    if (key === "parity_trigger_paths") {
      warnings?.push(`${file}: parity_trigger_paths ${PARITY_REMOVED}`);
      continue;
    }
    if (!KNOWN_CONFIG_KEYS.has(key)) {
      throw new CliUsageError(`${file} unknown key: ${redactConfigValue(key)}`);
    }
    // Templated over the OFFENDING key, never a fixed example: one hardcoded
    // key name across three rejections sends two operators out of three
    // looking for the wrong line in their config.
    if (!admitted.has(key)) {
      if (isRepoFile) {
        throw new CliUsageError(
          // Both homes are named: the resolver picks ~/.crysk as soon as it exists, so
          // telling a pre-rename install to create it would hide its ~/.prhero data.
          `${file}: ${key} is a per-person key — put it in your person config ` +
            "(~/.crysk/config.json, or ~/.prhero/config.json on an install set up " +
            "before the rename; do not create ~/.crysk while ~/.prhero is in use)",
        );
      }
      throw new CliUsageError(
        `${file}: ${key} is a per-repo key — put it in the repo config ` +
          "(<repo>/.crysk/config.json, or <repo>/.prhero/config.json in a repo set " +
          "up before the rename)",
      );
    }
  }
  const priors = config.suspicion_priors ?? [];
  if (!Array.isArray(priors)) {
    throw new CliUsageError(`${file} suspicion_priors must be an array`);
  }
  for (const [i, entry] of priors.entries()) {
    if (typeof entry !== "object" || entry === null) {
      throw new CliUsageError(`suspicion_priors[${i}] must be an object`);
    }
    const prior = entry as Record<string, unknown>;
    if (typeof prior.path !== "string" || prior.path.length === 0) {
      throw new CliUsageError(`suspicion_priors[${i}].path required`);
    }
    if (typeof prior.weight !== "string" && typeof prior.weight !== "number") {
      throw new CliUsageError(
        `suspicion_priors[${i}].weight must be a string or a number`,
      );
    }
    if (typeof prior.reason !== "string" || prior.reason.length === 0) {
      throw new CliUsageError(`suspicion_priors[${i}].reason required`);
    }
  }
  const profile = parseProfile(config.profile, file);
  const summaryParse = parseSummaryConfig(config.summary, file);
  const summary = summaryParse?.summary;
  let models = parseModels(config.models, file, warnings);
  if (summaryParse?.initModel === true) {
    if (isRepoFile) {
      // L6 item 6: a repo file can no longer pick the summary model, and
      // `models` is person-only, so the init-written value is dropped. It was
      // the summarizer prompt's own model, so dropping it changes nothing.
      warnings?.push(
        `${file}: summary.model is gone and is ignored here: the summary model is set per person, under models.summary in your person config (~/.crysk/config.json). Delete summary.model from this file.`,
      );
    } else if (models?.summary !== undefined) {
      warnings?.push(
        `${file}: summary.model is gone and models.summary already sets the summary model. Delete summary.model.`,
      );
    } else {
      models = { ...models, summary: [...SUMMARY_MODEL_CONVERTED] };
      warnings?.push(
        `${file}: summary.model is gone; "haiku" is read as ${SUMMARY_MODEL_EXAMPLE}. Write that instead of summary.model.`,
      );
    }
  }
  // The judge's list is kept as written (the plan skips what it cannot
  // use), but a model it will never run on is said out loud here, once.
  // Checked against this file's own profile: `profile` and `models` are both
  // person-only, so they are always read from the same file.
  if (models?.judge !== undefined) {
    const active = resolveProfile(profile);
    const { model, dropped } = judgeModelChoice(models, active);
    if (dropped.length > 0) {
      warnings?.push(
        `${file}: models.judge skips ${dropped.join(", ")}: the materiality judge runs only on ${profileJudgeModels(active).join(" or ")}${model === undefined ? ", so it stands down" : ""}.`,
      );
    }
  }
  const credentials = parseCredentialsConfig(config.credentials, file);
  const maxVerificationSteps = parseNonNegativeInteger(
    config.max_verification_steps,
    "max_verification_steps",
    file,
  );
  const maxConcurrentSteps = parsePositiveInteger(
    config.max_concurrent_steps,
    "max_concurrent_steps",
    file,
  );
  const maxChangedLines = parseNonNegativeInteger(
    config.max_changed_lines,
    "max_changed_lines",
    file,
  );
  const maxChangedFiles = parseNonNegativeInteger(
    config.max_changed_files,
    "max_changed_files",
    file,
  );
  const materialityGate = parseOptionalBoolean(
    config.materiality_gate,
    "materiality_gate",
    file,
  );
  const checkFindings = parseOptionalBoolean(
    config.check_findings,
    "check_findings",
    file,
  );
  const checkSuspicions = parseOptionalBoolean(
    config.check_suspicions,
    "check_suspicions",
    file,
  );
  const checkLibraries = parseOptionalBoolean(
    config.check_libraries,
    "check_libraries",
    file,
  );
  const secondHunter = parseOptionalBoolean(
    config.second_hunter,
    "second_hunter",
    file,
  );
  const post = parseOptionalBoolean(config.post, "post", file);
  const postMinSeverity = parsePostMinSeverity(config.post_min_severity, file);
  const ciReviewPolicy = parseCiReviewPolicyMode(config.ci_review_policy, file);
  const ciMaxAttempts = parseCiAdmissionInteger(
    config.ci_max_attempts,
    "ci_max_attempts",
    file,
    1,
  );
  const ciMaxReviews = parseCiAdmissionInteger(
    config.ci_max_reviews,
    "ci_max_reviews",
    file,
    1,
  );
  const ciRereviewMinScore = parseCiAdmissionInteger(
    config.ci_rereview_min_score,
    "ci_rereview_min_score",
    file,
    0,
  );
  const ciBlockingWeight = parseCiAdmissionInteger(
    config.ci_blocking_weight,
    "ci_blocking_weight",
    file,
    1,
  );
  const ciAdvisoryWeight = parseCiAdmissionInteger(
    config.ci_advisory_weight,
    "ci_advisory_weight",
    file,
    1,
  );
  const ciTrustedActors = config.ci_trusted_actors ?? [];
  if (
    !Array.isArray(ciTrustedActors) ||
    !ciTrustedActors.every((a) => typeof a === "string" && a.length > 0)
  ) {
    throw new CliUsageError(
      `${file} ci_trusted_actors must be an array of non-empty strings`,
    );
  }
  const ciAdmissionObserveOnly = parseOptionalBoolean(
    config.ci_admission_observe_only,
    "ci_admission_observe_only",
    file,
  );
  return {
    ...(given(config.suspicion_priors)
      ? { suspicion_priors: priors as SuspicionPrior[] }
      : {}),
    ...optionalString(config, "agents_dir", file),
    ...optionalString(config, "default_base", file),
    ...(summary === undefined ? {} : { summary }),
    ...(models === undefined ? {} : { models }),
    ...(credentials === undefined ? {} : { credentials }),
    ...(profile === undefined ? {} : { profile }),
    ...(maxVerificationSteps === undefined
      ? {}
      : { max_verification_steps: maxVerificationSteps }),
    ...(maxConcurrentSteps === undefined
      ? {}
      : { max_concurrent_steps: maxConcurrentSteps }),
    ...(maxChangedLines === undefined
      ? {}
      : { max_changed_lines: maxChangedLines }),
    ...(maxChangedFiles === undefined
      ? {}
      : { max_changed_files: maxChangedFiles }),
    ...(materialityGate === undefined
      ? {}
      : { materiality_gate: materialityGate }),
    ...(checkFindings === undefined ? {} : { check_findings: checkFindings }),
    ...(checkSuspicions === undefined
      ? {}
      : { check_suspicions: checkSuspicions }),
    ...(checkLibraries === undefined
      ? {}
      : { check_libraries: checkLibraries }),
    ...(secondHunter === undefined ? {} : { second_hunter: secondHunter }),
    ...(post === undefined ? {} : { post }),
    ...(postMinSeverity === undefined
      ? {}
      : { post_min_severity: postMinSeverity }),
    ...(ciReviewPolicy === undefined
      ? {}
      : { ci_review_policy: ciReviewPolicy }),
    ...(ciMaxAttempts === undefined ? {} : { ci_max_attempts: ciMaxAttempts }),
    ...(ciMaxReviews === undefined ? {} : { ci_max_reviews: ciMaxReviews }),
    ...(ciRereviewMinScore === undefined
      ? {}
      : { ci_rereview_min_score: ciRereviewMinScore }),
    ...(ciBlockingWeight === undefined
      ? {}
      : { ci_blocking_weight: ciBlockingWeight }),
    ...(ciAdvisoryWeight === undefined
      ? {}
      : { ci_advisory_weight: ciAdvisoryWeight }),
    ...(ciTrustedActors.length > 0
      ? { ci_trusted_actors: ciTrustedActors as string[] }
      : {}),
    ...(ciAdmissionObserveOnly === undefined
      ? {}
      : { ci_admission_observe_only: ciAdmissionObserveOnly }),
  };
}

// The `profile` id (openai-profile S1): one of the registered profiles.
function parseProfile(value: unknown, file: string): string | undefined {
  if (value === undefined) return undefined;
  const problem = profileIdProblem(value);
  if (problem === undefined) return value as string;
  const got =
    typeof value === "string" ? ` (got "${redactConfigValue(value)}")` : "";
  throw new CliUsageError(`${file} ${problem}${got}`);
}

// The `models` object (S1, S3). Its rules live in model/model-name.ts; this
// adds the file to every message, as every other key's error does.
function parseModels(
  value: unknown,
  file: string,
  warnings: string[] | undefined,
): ModelsConfig | undefined {
  if (value === undefined) return undefined;
  try {
    const removed: string[] = [];
    const models = parseModelsConfig(value, (role) => removed.push(role));
    for (const role of removed) {
      warnings?.push(`${file}: models.${role} ${SCOUT_REMOVED}`);
    }
    // A models object that named only a removed role chose no routing: handing
    // back `{}` would read as "the person chose routing" (routingConfigured).
    return removed.length > 0 && Object.keys(models).length === 0
      ? undefined
      : models;
  } catch (error) {
    if (error instanceof ModelNameError) {
      throw new CliUsageError(`${file} ${error.message}`);
    }
    throw error;
  }
}

const CREDENTIALS_EXAMPLE =
  '`"credentials": {"claude": ["subscription", "api_key"]}`';

// `credentials` (S5): which Claude credential a run uses, in order. Parsed and
// validated here; choosing a credential at run start is not this parser's job.
//
// WHY this key escapes the credential deny-list that used to guard `routing`:
// it names KINDS of credential, never one. The values are a closed set, and
// no message echoes a value, so a secret pasted here is refused unseen.
function parseCredentialsConfig(
  value: unknown,
  file: string,
): CredentialsConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliUsageError(
      `${file} credentials must be an object, e.g. ${CREDENTIALS_EXAMPLE}`,
    );
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "claude") {
      throw new CliUsageError(
        `${file} credentials has an unknown key "${redactConfigValue(key)}": only claude is supported, e.g. ${CREDENTIALS_EXAMPLE}`,
      );
    }
  }
  if (record.claude === undefined) return {};
  const list = record.claude;
  if (!Array.isArray(list) || list.length === 0) {
    throw new CliUsageError(
      `${file} credentials.claude must list subscription, api_key or both, in the order to try them`,
    );
  }
  const seen = new Set<string>();
  for (const [i, entry] of list.entries()) {
    if (
      typeof entry !== "string" ||
      !(CLAUDE_CREDENTIAL_KINDS as readonly string[]).includes(entry)
    ) {
      throw new CliUsageError(
        `${file} credentials.claude[${i}] must be "subscription" or "api_key"`,
      );
    }
    if (seen.has(entry)) {
      throw new CliUsageError(
        `${file} credentials.claude lists "${entry}" twice`,
      );
    }
    seen.add(entry);
  }
  return { claude: list as ClaudeCredentialKind[] };
}

// `initModel` is true when the file said `summary.model: "haiku"`, the value
// `crysk init` wrote into every scaffolded repo file (L6 item 1): accepted with
// a warning so those repos keep working, and turned into `models.summary` by
// the caller where the layer may hold `models`. Any other value is refused with
// the new form.
function parseSummaryConfig(
  value: unknown,
  file: string,
): { summary: SummaryConfig; initModel: boolean } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliUsageError(`${file} summary must be an object`);
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== "enabled" && key !== "model") {
      throw new CliUsageError(`${file} summary unknown key: ${key}`);
    }
  }
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
    throw new CliUsageError(`${file} summary.enabled must be a boolean`);
  }
  if (config.model !== undefined && config.model !== SUMMARY_MODEL_INIT_VALUE) {
    throw new CliUsageError(
      `${file} summary.model is gone: set the summary model per person, under models in your person config, e.g. ${SUMMARY_MODEL_EXAMPLE}`,
    );
  }
  return {
    summary: config.enabled === undefined ? {} : { enabled: config.enabled },
    initModel: config.model !== undefined,
  };
}

export const DEFAULT_MAX_VERIFICATION_STEPS = 8;

function parseNonNegativeInteger(
  value: unknown,
  key: string,
  file: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CliUsageError(`${file} ${key} must be a non-negative integer`);
  }
  return value;
}

function parsePositiveInteger(
  value: unknown,
  key: string,
  file: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new CliUsageError(`${file} ${key} must be a positive integer`);
  }
  return value;
}

function parseCiAdmissionInteger(
  value: unknown,
  key: string,
  file: string,
  min: number,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseNonNegativeInteger(value, key, file);
  if (parsed === undefined) return undefined;
  if (parsed < min) {
    throw new CliUsageError(`${file} ${key} must be an integer >= ${min}`);
  }
  return parsed;
}

function parsePostMinSeverity(
  value: unknown,
  file: string,
): PostMinSeverity | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !(POST_MIN_SEVERITIES as readonly string[]).includes(value)
  ) {
    throw new CliUsageError(
      `${file} post_min_severity must be one of: ${POST_MIN_SEVERITIES.join(", ")}`,
    );
  }
  return value as PostMinSeverity;
}

function parseCiReviewPolicyMode(
  value: unknown,
  file: string,
): CiReviewPolicyMode | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new CliUsageError(
      `${file} ci_review_policy must be one of: ${CI_REVIEW_POLICY_MODES.join(", ")}`,
    );
  }
  if (!(CI_REVIEW_POLICY_MODES as readonly string[]).includes(value)) {
    throw new CliUsageError(
      `${file} ci_review_policy must be one of: ${CI_REVIEW_POLICY_MODES.join(", ")}`,
    );
  }
  return value as CiReviewPolicyMode;
}

// Widened, not weakened. Each of these reads exactly ONE property, so the
// parameter names that property instead of demanding a whole LocalConfig —
// which is what lets a caller hand over a raw parsed layer, before the merge
// has run, without either side lying about what it needs. The precedence each
// resolver applies is untouched.
export function resolveMaxVerificationSteps(
  config: Pick<ConfigLayer, "max_verification_steps">,
): number {
  return config.max_verification_steps ?? DEFAULT_MAX_VERIFICATION_STEPS;
}

// Undefined, not a default: an absent cap means no gate is constructed at all,
// which is today's unlimited behavior byte for byte.
export function resolveMaxConcurrentSteps(
  config: Pick<ConfigLayer, "max_concurrent_steps">,
): number | undefined {
  return config.max_concurrent_steps;
}

export function resolveSummary(
  options: Pick<CliOptions, "summary" | "model">,
  config: Pick<ConfigLayer, "summary">,
): SummarySettings {
  // `--model` only: the configured summary model is `models.summary`, which
  // the route plan reads.
  const model = options.model;
  return {
    enabled: options.summary ?? config.summary?.enabled ?? true,
    ...(model === undefined ? {} : { model }),
  };
}

// On by default since the 2026-10-22 Claude bench (musive 1722/1858/853, R=2,
// one variable): −28% $/review, −27% wall, no recall loss on the known bugs or
// the planted defect. Only an explicit --no-shared-prefix turns it off.
export function resolveSharedPrefix(
  options: Pick<CliOptions, "sharedPrefix">,
): boolean {
  return options.sharedPrefix !== false;
}

// No CLI flag on purpose: the gate is opt-in through config only, so the
// merged config is the whole answer and absent means off.
export function resolveMaterialityGate(
  config: Pick<ConfigLayer, "materiality_gate">,
): boolean {
  return config.materiality_gate ?? false;
}

export function resolveFindingCheck(
  config: Pick<ConfigLayer, "check_findings">,
): boolean {
  return config.check_findings ?? false;
}

export function resolvePost(
  options: Pick<CliOptions, "post">,
  config: Pick<ConfigLayer, "post">,
): boolean {
  return options.post ?? config.post ?? false;
}

// Which layer produced each effective value. `capped` is deliberately NOT the
// same answer as `global`: the operator needs to see that a ceiling BOUND —
// that the team asked for something and was narrowed away — not merely that a
// global file happened to exist. `default` means no layer spoke at all and
// the downstream resolver's own fallback decides.
export type ConfigSource = "global" | "repo" | "capped" | "default";

// `summary` gets a per-field seat rather than one entry, because its two
// fields have DIFFERENT directions and a flat record cannot say
// `{ enabled: "capped", model: "global" }`. It is the only nested key, so this
// is one seat, not a pattern.
export type ConfigSources = Record<
  Exclude<keyof LocalConfig, "summary">,
  ConfigSource
> & {
  summary: Record<keyof SummaryConfig, ConfigSource>;
};

type ConfigLayerName = Exclude<ConfigSource, "capped" | "default">;

interface ConfigLayerEntry {
  name: ConfigLayerName;
  layer: ConfigLayer;
  // WHY a flag and not a name comparison: a `repo`-direction key may only be
  // folded from a layer that IS scoped to one repository. parseGlobalConfig
  // rejects those keys, but a fold that leans on another function's rejection
  // starts reporting `global` for a per-repo key the day that guarantee slips
  // — and D3b's deferred config.local.json is a second repo-scoped entry, so
  // `name === "repo"` would be wrong the moment the list grows.
  repoScoped: boolean;
}

interface FoldedValue<T> {
  value: T | undefined;
  source: ConfigSource;
}

function foldKey<T>(
  layers: readonly ConfigLayerEntry[],
  direction: ConfigDirection,
  read: (layer: ConfigLayer) => T | undefined,
  narrower?: (a: T, b: T) => T,
): FoldedValue<T> {
  let value: T | undefined;
  let source: ConfigSource = "default";
  for (const entry of layers) {
    if (direction === "repo" && !entry.repoScoped) continue;
    const spoken = read(entry.layer);
    if (spoken === undefined) continue;
    if (
      value === undefined ||
      direction !== "capped" ||
      narrower === undefined
    ) {
      value = spoken;
      source = entry.name;
      continue;
    }
    const narrowed = narrower(value, spoken);
    // WHY a tie reports the more specific layer and not `capped`: `capped` has
    // to mean the ceiling actually BOUND, or the operator cannot tell a
    // narrowing from a coincidence — and deleting the global file would change
    // nothing about a value both layers already agree on. (Judgment ledger
    // JD-20 left this label undefined; this is the choice, and it is tested.)
    value = narrowed;
    source = narrowed === spoken ? entry.name : "capped";
  }
  return { value, source };
}

// The merge, pure: two layers in, one effective LocalConfig plus its per-key
// provenance out. The signature names the two layers there are today, but the
// body folds over an ORDERED LIST, least specific first — so D3b's deferred
// third layer is one entry appended here plus a row in the direction table,
// not a rewrite of every rule below.
export function mergeConfig(
  global: ConfigLayer | undefined,
  repo: ConfigLayer,
): { effective: LocalConfig; sources: ConfigSources } {
  const layers: ConfigLayerEntry[] = [
    ...(global === undefined
      ? []
      : [{ name: "global" as const, layer: global, repoScoped: false }]),
    { name: "repo" as const, layer: repo, repoScoped: true },
  ];

  const agentsDir = foldKey(
    layers,
    CONFIG_DIRECTION.agents_dir,
    (layer) => layer.agents_dir,
  );
  const defaultBase = foldKey(
    layers,
    CONFIG_DIRECTION.default_base,
    (layer) => layer.default_base,
  );
  const priors = foldKey(
    layers,
    CONFIG_DIRECTION.suspicion_priors,
    (layer) => layer.suspicion_priors,
  );
  // `summary` is descended into per-field: CONFIG_DIRECTION.summary declares
  // the key for the parsers, SUMMARY_DIRECTION decides each field. Folding the
  // object whole would silently adopt one layer's entire block.
  const summaryEnabled = foldKey(
    layers,
    SUMMARY_DIRECTION.enabled,
    (layer) => layer.summary?.enabled,
    (a, b) => a && b,
  );
  const maxSteps = foldKey(
    layers,
    CONFIG_DIRECTION.max_verification_steps,
    (layer) => layer.max_verification_steps,
    Math.min,
  );
  const maxConcurrentSteps = foldKey(
    layers,
    CONFIG_DIRECTION.max_concurrent_steps,
    (layer) => layer.max_concurrent_steps,
    Math.min,
  );
  const narrowSizeLimit = (a: number, b: number): number => {
    if (a === 0) return b;
    if (b === 0) return a;
    return Math.min(a, b);
  };
  const maxLines = foldKey(
    layers,
    CONFIG_DIRECTION.max_changed_lines,
    (layer) => layer.max_changed_lines,
    narrowSizeLimit,
  );
  const maxFiles = foldKey(
    layers,
    CONFIG_DIRECTION.max_changed_files,
    (layer) => layer.max_changed_files,
    narrowSizeLimit,
  );
  const materialityGate = foldKey(
    layers,
    CONFIG_DIRECTION.materiality_gate,
    (layer) => layer.materiality_gate,
    (a, b) => a && b,
  );
  const checkFindings = foldKey(
    layers,
    CONFIG_DIRECTION.check_findings,
    (layer) => layer.check_findings,
    (a, b) => a && b,
  );
  const checkSuspicions = foldKey(
    layers,
    CONFIG_DIRECTION.check_suspicions,
    (layer) => layer.check_suspicions,
    (a, b) => a && b,
  );
  const checkLibraries = foldKey(
    layers,
    CONFIG_DIRECTION.check_libraries,
    (layer) => layer.check_libraries,
    (a, b) => a && b,
  );
  const secondHunter = foldKey(
    layers,
    CONFIG_DIRECTION.second_hunter,
    (layer) => layer.second_hunter,
    (a, b) => a && b,
  );
  const post = foldKey(
    layers,
    CONFIG_DIRECTION.post,
    (layer) => layer.post,
    (a, b) => a && b,
  );
  const postMinSeverity = foldKey(
    layers,
    CONFIG_DIRECTION.post_min_severity,
    (layer) => layer.post_min_severity,
  );
  // Folded whole, not per role: the person layer is the only one that may
  // hold either, so there is never a second layer to merge roles from.
  const models = foldKey(
    layers,
    CONFIG_DIRECTION.models,
    (layer) => layer.models,
  );
  const credentials = foldKey(
    layers,
    CONFIG_DIRECTION.credentials,
    (layer) => layer.credentials,
  );
  const profile = foldKey(
    layers,
    CONFIG_DIRECTION.profile,
    (layer) => layer.profile,
  );
  const ciReviewPolicy = foldKey(
    layers,
    CONFIG_DIRECTION.ci_review_policy,
    (layer) => layer.ci_review_policy,
  );
  const ciMaxAttempts = foldKey(
    layers,
    CONFIG_DIRECTION.ci_max_attempts,
    (layer) => layer.ci_max_attempts,
  );
  const ciMaxReviews = foldKey(
    layers,
    CONFIG_DIRECTION.ci_max_reviews,
    (layer) => layer.ci_max_reviews,
  );
  const ciRereviewMinScore = foldKey(
    layers,
    CONFIG_DIRECTION.ci_rereview_min_score,
    (layer) => layer.ci_rereview_min_score,
  );
  const ciBlockingWeight = foldKey(
    layers,
    CONFIG_DIRECTION.ci_blocking_weight,
    (layer) => layer.ci_blocking_weight,
  );
  const ciAdvisoryWeight = foldKey(
    layers,
    CONFIG_DIRECTION.ci_advisory_weight,
    (layer) => layer.ci_advisory_weight,
  );
  const ciTrustedActors = foldKey(
    layers,
    CONFIG_DIRECTION.ci_trusted_actors,
    (layer) => layer.ci_trusted_actors,
    (a, b) => [...(a ?? []), ...(b ?? [])],
  );
  const ciAdmissionObserveOnly = foldKey(
    layers,
    CONFIG_DIRECTION.ci_admission_observe_only,
    (layer) => layer.ci_admission_observe_only,
  );

  const summary: SummaryConfig = {
    ...(summaryEnabled.value === undefined
      ? {}
      : { enabled: summaryEnabled.value }),
  };

  const effective: LocalConfig = {
    // The ONE place `[]` is materialised, and it is here on purpose: the fold
    // above ran on absence and has already recorded `source: "default"` for a
    // key nobody named, so the array can be handed to the resolvers without
    // that fact being lost. Materialising it any earlier is what made
    // provenance a lie.
    suspicion_priors: priors.value ?? [],
    ...(agentsDir.value === undefined ? {} : { agents_dir: agentsDir.value }),
    ...(defaultBase.value === undefined
      ? {}
      : { default_base: defaultBase.value }),
    ...(summaryEnabled.value === undefined ? {} : { summary }),
    ...(models.value === undefined ? {} : { models: models.value }),
    ...(credentials.value === undefined
      ? {}
      : { credentials: credentials.value }),
    ...(profile.value === undefined ? {} : { profile: profile.value }),
    ...(maxSteps.value === undefined
      ? {}
      : { max_verification_steps: maxSteps.value }),
    ...(maxConcurrentSteps.value === undefined
      ? {}
      : { max_concurrent_steps: maxConcurrentSteps.value }),
    ...(maxLines.value === undefined
      ? {}
      : { max_changed_lines: maxLines.value }),
    ...(maxFiles.value === undefined
      ? {}
      : { max_changed_files: maxFiles.value }),
    ...(materialityGate.value === undefined
      ? {}
      : { materiality_gate: materialityGate.value }),
    ...(checkFindings.value === undefined
      ? {}
      : { check_findings: checkFindings.value }),
    ...(checkSuspicions.value === undefined
      ? {}
      : { check_suspicions: checkSuspicions.value }),
    ...(checkLibraries.value === undefined
      ? {}
      : { check_libraries: checkLibraries.value }),
    ...(secondHunter.value === undefined
      ? {}
      : { second_hunter: secondHunter.value }),
    ...(post.value === undefined ? {} : { post: post.value }),
    ...(postMinSeverity.value === undefined
      ? {}
      : { post_min_severity: postMinSeverity.value }),
    ...(ciReviewPolicy.value === undefined
      ? {}
      : { ci_review_policy: ciReviewPolicy.value }),
    ...(ciMaxAttempts.value === undefined
      ? {}
      : { ci_max_attempts: ciMaxAttempts.value }),
    ...(ciMaxReviews.value === undefined
      ? {}
      : { ci_max_reviews: ciMaxReviews.value }),
    ...(ciRereviewMinScore.value === undefined
      ? {}
      : { ci_rereview_min_score: ciRereviewMinScore.value }),
    ...(ciBlockingWeight.value === undefined
      ? {}
      : { ci_blocking_weight: ciBlockingWeight.value }),
    ...(ciAdvisoryWeight.value === undefined
      ? {}
      : { ci_advisory_weight: ciAdvisoryWeight.value }),
    ...(ciTrustedActors.value === undefined ||
    ciTrustedActors.value.length === 0
      ? {}
      : { ci_trusted_actors: ciTrustedActors.value }),
    ...(ciAdmissionObserveOnly.value === undefined
      ? {}
      : { ci_admission_observe_only: ciAdmissionObserveOnly.value }),
  };

  const sources: ConfigSources = {
    agents_dir: agentsDir.source,
    default_base: defaultBase.source,
    suspicion_priors: priors.source,
    summary: { enabled: summaryEnabled.source },
    models: models.source,
    credentials: credentials.source,
    profile: profile.source,
    max_verification_steps: maxSteps.source,
    max_concurrent_steps: maxConcurrentSteps.source,
    max_changed_lines: maxLines.source,
    max_changed_files: maxFiles.source,
    materiality_gate: materialityGate.source,
    check_findings: checkFindings.source,
    check_suspicions: checkSuspicions.source,
    check_libraries: checkLibraries.source,
    second_hunter: secondHunter.source,
    post: post.source,
    post_min_severity: postMinSeverity.source,
    ci_review_policy: ciReviewPolicy.source,
    ci_max_attempts: ciMaxAttempts.source,
    ci_max_reviews: ciMaxReviews.source,
    ci_rereview_min_score: ciRereviewMinScore.source,
    ci_blocking_weight: ciBlockingWeight.source,
    ci_advisory_weight: ciAdvisoryWeight.source,
    ci_trusted_actors: ciTrustedActors.source,
    ci_admission_observe_only: ciAdmissionObserveOnly.source,
  };

  return { effective, sources };
}

// Same fail-loud discipline as the two array keys: an `agents_dir` that is a
// number, or an empty `default_base`, must not be read as "absent" — that is
// how a config silently stops configuring anything.
function optionalString(
  config: Record<string, unknown>,
  key: "agents_dir" | "default_base",
  file: string,
): Record<string, string> {
  const value = config[key];
  if (value === undefined || value === null) return {};
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CliUsageError(`${file} ${key} must be a non-empty string`);
  }
  return { [key]: value };
}

export interface InitTemplateInput {
  agentsDir?: string | undefined;
  defaultBase: string;
  // What `~/.crysk/config.json` ALREADY says, or undefined when the operator
  // has no global file. C5 O-9: a scaffold that re-states what the global
  // layer already supplies ships the exact duplication C5 exists to delete —
  // §0.5 measured three byte-identical 212-byte configs on one machine.
  global?: ConfigLayer;
  // True when `--agents` named the prompt set on THIS init. A deliberate
  // narrowing of O-9's letter ("does not write a person key when the global
  // supplies it"), and D5's reasoning one command earlier: a flag is the
  // operator typing an intent, and a flag that parses and then writes nothing
  // is an operator believing they scaffolded a repo they did not. `PRHERO_
  // AGENTS_DIR` gets no such exception — the merged config already beats the
  // env var at review time (judgment ledger JD-9), so writing the env value
  // into the repo file would silently CHANGE which prompt set runs, not
  // preserve it.
  agentsDirFromFlag?: boolean;
}

export interface InitTemplateOmissions {
  agentsDir: boolean;
  summaryEnabled: boolean;
  // The same three facts as config-file key names, for init's log. Derived
  // here rather than rebuilt at the call site, because a scaffold that omits a
  // key and a log that does not mention it is worse than either alone: the
  // operator reads "agents_dir <path>" and never learns the file does not
  // contain that line.
  keys: string[];
}

// Which person/capped keys the repo scaffold LEAVES OUT, decided once and read
// by both the template below and init's own log.
//
// `default_base` is NOT here and must never be: it is a `repo` key (D4),
// `parseGlobalConfig` rejects it by name, so no global file can supply it and
// omitting it would scaffold a repo with no base ref at all. The array key
// (`suspicion_priors`) is `repo` for the same reason. `summary.enabled` IS here even though
// O-9's wording names only the person keys — the template hardcodes `true`,
// which is exactly the value `capped` forbids the team file from raising over
// a global `false` (judgment ledger JD-17), so seeding it against a global
// that already spoke writes a line that is either dead on arrival or pure
// duplication.
export function initTemplateOmissions(
  input: InitTemplateInput,
): InitTemplateOmissions {
  const agentsDir =
    input.agentsDir === undefined ||
    (input.global?.agents_dir !== undefined &&
      input.agentsDirFromFlag !== true);
  const summaryEnabled = input.global?.summary?.enabled !== undefined;
  return {
    agentsDir,
    summaryEnabled,
    keys: [
      ...(agentsDir ? ["agents_dir"] : []),
      ...(summaryEnabled ? ["summary.enabled"] : []),
    ],
  };
}

// The scaffold `pr-hero init` writes. Kept pure and next to parseLocalConfig
// on purpose: a template its own parser would reject is a bug that only shows
// up on someone else's machine, and a round-trip test through parseLocalConfig
// costs nothing.
//
// With no global layer the bytes are exactly what they were before C5 — the
// regression boundary, and the reason `global` is optional rather than
// required.
export function initConfigTemplate(input: InitTemplateInput): string {
  const omit = initTemplateOmissions(input);
  // No `summary.model` any more: the summary model is a person setting
  // (`models.summary`), and a repo file that names it gets a warning.
  const summary: SummaryConfig = {
    ...(omit.summaryEnabled ? {} : { enabled: true }),
  };
  return `${JSON.stringify(
    {
      ...(omit.agentsDir ? {} : { agents_dir: input.agentsDir }),
      // Always written, whatever the global file says.
      default_base: input.defaultBase,
      // Dropped WHOLE when `enabled` hoisted: `"summary": {}` parses fine
      // and configures nothing, which is a line whose only effect is to make
      // the next reader wonder what it does.
      ...(Object.keys(summary).length === 0 ? {} : { summary }),
      suspicion_priors: [],
    },
    null,
    2,
  )}\n`;
}

// WHY init says this out loud: an untracked file under .crysk/ dirties the
// working tree, and the clean-tree gate in cli.ts then refuses to run at all.
// A first-time user who scaffolds and immediately hits "the working tree is
// dirty" has no way to connect the two.
// `dirName` is the directory the command actually wrote into (an existing
// legacy .prhero/ is updated in place), so the advice names a real path.
// `reviewMd`: init also wrote a root REVIEW.md. That one is never offered
// .gitignore — CI reads it from the branch, so an ignored REVIEW.md is one no
// pull request review ever sees.
export function initGitReminder(
  dirName: string = REPO_DIR_NAME,
  reviewMd = false,
): string {
  return (
    `Now either commit ${dirName}/ or add it to .gitignore${reviewMd ? ", and commit REVIEW.md" : ""}. Every review step ` +
    "reads the checkout directly, so Crysk refuses to run on a dirty tree — " +
    `and an untracked ${reviewMd ? `${dirName}/ or REVIEW.md` : `${dirName}/`} is exactly that.`
  );
}

// The token every scaffolded gotchas file carries, and the primary signal
// that distinguishes "nobody has written this yet" from a real file (the
// exact-line rule further down is the only other one). It is not a
// new invention: `pr-hero setup`'s fallback already wrote it (wizard.ts), it
// simply had no reader. `pr-hero init`'s template now carries it too, so both
// scaffolds are detectable by one token instead of by matching their prose.
//
// WHY a marker rather than a heuristic (a `<subsystem>` scan, a length floor):
// a marker is a file DECLARING itself unfinished. Anything inferred from the
// prose would eventually reject somebody's real gotchas for looking generic,
// and the cost of a false positive here is a refused review.
//
// The one inference allowed beside the marker is an EXACT one: a file whose
// every non-blank line is a line one of our own scaffolds wrote. That is not
// a heuristic about prose — no real gotchas file consists solely of our
// template lines — and a real file that keeps one stray template line beside
// real ones still passes. It exists because a scaffold without its marker
// line — deleted by hand, or committed before the marker existed — reached
// every hunter as if it were real.
export const GOTCHAS_PLACEHOLDER_MARKER = "human-attention-required";

export const GOTCHAS_TEMPLATE = `<!-- ${GOTCHAS_PLACEHOLDER_MARKER}: delete THIS line once the gotchas below are real — Crysk refuses to review while it is here. -->
# Repo gotchas

Facts a reviewer cannot infer from the diff alone. Each line is injected
verbatim into every hunter's system prompt, so keep them short and true.

- <subsystem>: <the thing that looks like a bug but is deliberate, and why>
- <subsystem>: <the invariant that is enforced somewhere the diff does not show>
- <subsystem>: <the naming/ownership rule a newcomer would violate>
`;

// What `init` and `setup` scaffold today (odd/tasks/review-md.md S7): a root
// REVIEW.md, the file name Claude Code Review reads. Same marker, same
// `<subsystem>` placeholder lines as GOTCHAS_TEMPLATE, so the gate below
// recognises it by both signals. The facts sections reach the hunters and the
// refuter; the "Not blocking here" section is read by the materiality judge,
// which only runs with `materiality_gate` on, only on blocking findings, and
// only for the bounded classes OWNER_INSTRUCTIONS_RULE names (S5).
export const REVIEW_MD_TEMPLATE = `<!-- ${GOTCHAS_PLACEHOLDER_MARKER}: delete THIS line once the instructions below are real — Crysk refuses to review while it is here. -->
# Review instructions

Facts and rules a reviewer cannot infer from the diff alone. Crysk gives this
file verbatim to every hunter and to the refuter, so keep it short and true.

## Looks wrong, is deliberate

- <subsystem>: <the thing that looks like a bug but is deliberate, and why>

## Always check

- <subsystem>: <the invariant that is enforced somewhere the diff does not show>
- <subsystem>: <the naming/ownership rule a newcomer would violate>

## Not blocking here

- <style, naming, test-hygiene, generated-code or dev-script findings this repository does not want blocking or posted, and why>

(This section is applied by the materiality judge, which runs only with
\`materiality_gate\` on, only to blocking findings, and only to those classes:
it never demotes a logic, correctness, data, contract or security finding.)
`;

// The fallback `pr-hero setup` wrote into `.crysk/gotchas.md` before setup
// scaffolded REVIEW.md. Nothing writes it any more; repos still have it
// committed, so the gate below keeps recognising it.
export const SETUP_GOTCHAS_FALLBACK = `<!-- ${GOTCHAS_PLACEHOLDER_MARKER}: zero invariants defined during onboarding -->\n\n# Repository Gotchas & Invariants\n\n(No invariants defined during onboarding. Replace this with your project's real failure modes, then delete the marker line at the top — Crysk refuses to review while it is there.)\n`;

// Every non-blank line the two scaffolds write, minus the marker line. A file
// made ONLY of these lines is a scaffold nobody filled in, whether its marker
// was deleted or it predates the marker. musive committed the pre-marker
// template, and its three `<subsystem>` lines were injected into every hunter.
//
// RETIRED lines are ones an earlier release's scaffold wrote and today's no
// longer does. A repo may still have them committed, so when a scaffold's
// wording changes, its old lines move here — otherwise that repo's scaffold
// slips past the gate again. (GOTCHAS_TEMPLATE's body has never changed; the
// setup fallback's sentence did, in 60c28c6.)
const RETIRED_SCAFFOLD_LINES = [
  "(No invariants defined during onboarding. Edit this file with project failure modes.)",
  // The first REVIEW_MD_TEMPLATE (b8c35d3), before its policy sections.
  "Facts a reviewer cannot infer from the diff alone. Crysk injects this file",
  "verbatim into every hunter's system prompt, so keep it short and true.",
];

const SCAFFOLD_BODY_LINES = new Set([
  ...[GOTCHAS_TEMPLATE, SETUP_GOTCHAS_FALLBACK, REVIEW_MD_TEMPLATE]
    .flatMap((scaffold) => scaffold.split("\n"))
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !line.includes(GOTCHAS_PLACEHOLDER_MARKER),
    ),
  ...RETIRED_SCAFFOLD_LINES,
]);

export type GotchasUnusableReason = "empty" | "placeholder";

// The one gate every gotchas call site asks — local review, PR review, the
// pipeline's fail-loud abort, and `doctor`. It is a single exported predicate
// on purpose: four copies of `gotchas.trim().length === 0` are four things
// that drift apart, and the one they had already drifted from was the promise
// printed above them ("pr-hero refuses to run without it").
//
// The two arms are disjoint, so their order is NOT observable: a file holding
// the marker holds a non-whitespace token and therefore cannot also trim to
// empty. `empty` goes first only because it is the cheaper test. (The two
// reasons still render different messages — that is about what the caller
// says, not about which branch wins.)
export function gotchasUnusableReason(
  text: string,
): GotchasUnusableReason | undefined {
  if (text.trim().length === 0) return "empty";
  if (text.includes(GOTCHAS_PLACEHOLDER_MARKER)) return "placeholder";
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.every((line) => SCAFFOLD_BODY_LINES.has(line))) {
    return "placeholder";
  }
  return undefined;
}

// The owner text the materiality judge reads as POLICY, or undefined when the
// file holds no line of the owner's own (PR #464 F001, #465). A file that
// passes the gate can still keep template text — the "Not blocking here"
// placeholder above all, which names the demotable classes and would read as
// the owner opting them out. So the `- <…>` placeholder bullets our scaffolds
// wrote are dropped; headings and any other line stay, because a real
// "- style findings" line means nothing without its "## Not blocking here"
// heading. What is left is sent only when at least one line is neither a
// heading nor a scaffold line: a renamed title over an untouched template is
// all template, and sends nothing. A file with no placeholder is sent as
// written, so the measured exam arms are unchanged. Facts-only readers
// (hunters, refuter) still get the file as written.
export function ownerPolicyText(text: string): string | undefined {
  const kept = text.split("\n").filter((line) => {
    const trimmed = line.trim();
    return !(trimmed.startsWith("- <") && SCAFFOLD_BODY_LINES.has(trimmed));
  });
  const ownLine = kept.some((line) => {
    const trimmed = line.trim();
    return (
      trimmed !== "" &&
      !trimmed.startsWith("#") &&
      !SCAFFOLD_BODY_LINES.has(trimmed)
    );
  });
  return ownLine ? kept.join("\n") : undefined;
}

// `pr-hero init`'s closing instruction block, as data.
//
// WHY it is a function of the outcome rather than a constant: `init` never
// overwrites, so the file the block talks about is either the scaffold this
// run just wrote or somebody else's file that was left alone — and those two
// need different sentences. Printed unconditionally, this block told a repo
// with real gotchas to "replace the <subsystem> lines" and "delete the
// marker line", neither of which is in its file. That is the same defect the
// `gotchas.trim().length === 0` gate was: a message asserting a state nobody
// checked.
//
// The KEPT arms therefore assert nothing of their own. They report what
// `gotchasUnusableReason` — the one gate every other call site uses — says
// about the bytes actually on disk, so the block cannot drift from the
// behaviour a following `pr-hero review` will have.
//
// The union is discriminated rather than a pair of optional fields on
// purpose: there is no `{ written: true, contents }` to get wrong, and no
// kept arm that forgot to pass the bytes.
// `file` is the repo-relative path the block is about — `REVIEW.md` when this
// run wrote it, or whichever instructions file `init` found and kept.
export function initGotchasInstructions(
  outcome: { written: true } | { written: false; contents: string },
  file: string,
): string[] {
  if (outcome.written) {
    // Safe ONLY on this arm: the file is REVIEW_MD_TEMPLATE, so it really does
    // carry `<subsystem>` lines and the marker.
    //
    // "refuses to run without it" was true of an ABSENT file and false of the
    // one this command just wrote: the scaffold is non-empty, so it used to
    // sail through the old gate and prime every hunter with `<subsystem>`
    // placeholders. The marker is what makes the old sentence true, so the
    // instruction has to name the marker.
    return [
      `Then edit ${file} — two steps, both required:`,
      "  1. replace the <subsystem> lines with facts about this repo",
      `  2. delete the \`${GOTCHAS_PLACEHOLDER_MARKER}\` marker line at the top`,
      "",
      'The "Not blocking here" section is optional: fill it only if you turn on',
      "`materiality_gate`, otherwise delete it. Its placeholder line is never sent",
      "to the judge as policy.",
      "",
      "Crysk refuses to review while that marker is present. It is not " +
        "pedantry: the file above is non-empty, so without the marker a " +
        "review would bill in full for hunters primed with placeholder text " +
        "and report a clean-LOOKING result. If you would rather not keep " +
        "review instructions, delete the file instead.",
    ];
  }

  const reason = gotchasUnusableReason(outcome.contents);
  if (reason === "placeholder") {
    // NOT "replace the <subsystem> lines": a kept scaffold may be `pr-hero
    // setup`'s old fallback, which carries the marker and has no
    // `<subsystem>` lines at all. Naming them would be this same defect one
    // layer down.
    return [
      `The ${file} already on disk is still a scaffold: it carries ` +
        `the \`${GOTCHAS_PLACEHOLDER_MARKER}\` marker line or nothing but the ` +
        "scaffold's own lines, and Crysk refuses to review it.",
      "",
      "Write facts about THIS repo into it, and delete the marker line if it " +
        "is still there.",
    ];
  }
  if (reason === "empty") {
    // No marker in an empty file, so nothing to delete — saying otherwise
    // would send the reader looking for a line that is not there.
    return [
      `The ${file} already on disk is empty, and Crysk refuses to review ` +
        "with it: an empty file makes the whole review a zero-cost no-op " +
        "that LOOKS like a clean result.",
      "",
      "Write facts about THIS repo into it — the deliberate oddities, the " +
        "invariants enforced somewhere the diff does not show — or delete it " +
        "to review with the default guidance only.",
    ];
  }
  // Deliberately modest wording. The gate proves only that the file is
  // non-empty and marker-free; it does not prove the contents are good, so
  // this line reports the gate and claims nothing beyond it.
  return [
    `The ${file} already on disk passes the review-instructions gate and will ` +
      "be used as-is.",
  ];
}

// What the hunters' gotchas block holds when the repository has neither a
// REVIEW.md nor a gotchas file (odd/tasks/review-md.md S3). Said out loud so
// the block is never an unexplained empty tag a model could read as truncation.
export const NO_REVIEW_INSTRUCTIONS =
  "This repository provides no review instructions (no REVIEW.md or gotchas file).";

// The pipeline treats unusable gotchas as a fail-loud abort and returns a
// zero-cost partial run. Correct, but a bare "partial, 0 findings" tells the
// user nothing — so the CLI checks first and explains. `present` splits the
// "empty" reason: a file that exists (REVIEW.md or gotchas) is told to hold
// real content or go away; only a path naming no file — an explicit
// `--gotchas` typo, since the resolver never returns an absent default — gets
// the template to create one.
export function gotchasErrorMessage(
  gotchasPath: string,
  reason: GotchasUnusableReason,
  present: boolean,
): string {
  const why = [
    "Review instructions (REVIEW.md, or the older gotchas file) are the",
    "repo-specific facts a hunter cannot infer from the diff — deliberate",
    "oddities, invariants enforced elsewhere, conventions worth more than",
    "they look. They are injected verbatim into every hunter's system prompt.",
    "A repo may have no such file at all, but one that exists must hold real",
    "content.",
  ];
  if (reason === "placeholder") {
    return [
      `review instructions file is still the scaffold nobody filled in: ${gotchasPath}`,
      "",
      ...why,
      "",
      `It still carries the \`${GOTCHAS_PLACEHOLDER_MARKER}\` marker line, or`,
      "nothing but the lines `crysk init` and `crysk setup` scaffold.",
      "Reviewing with it would spend real money feeding every hunter",
      "placeholder text, and return a clean-LOOKING result.",
      "",
      "Replace the placeholder lines with facts about THIS repo, and delete",
      "the marker line at the top if it is still there — or delete the file",
      "to review with the default guidance only.",
    ].join("\n");
  }
  if (present) {
    return [
      `empty review instructions file: ${gotchasPath}`,
      "",
      ...why,
      "An empty file makes the whole review a zero-cost no-op that LOOKS like a",
      "clean result.",
      "",
      "Write facts and rules about THIS repo into it, or delete it to review",
      "with the default guidance only.",
    ].join("\n");
  }
  return [
    `missing or empty gotchas file: ${gotchasPath}`,
    "",
    ...why,
    "An empty file makes the whole review a zero-cost no-op that LOOKS like a",
    "clean result.",
    "",
    "Create it with something like:",
    "",
    GOTCHAS_TEMPLATE,
    // The template above ships the marker, and the marker is itself a
    // refusal — so a reader who copies this and stops has produced a file
    // pr-hero still rejects. Saying the last step out loud is not politeness;
    // without it this message hands you the next error.
    `Then replace the <subsystem> lines and delete the \`${GOTCHAS_PLACEHOLDER_MARKER}\``,
    "marker line — Crysk refuses to review while that line is present.",
  ].join("\n");
}
