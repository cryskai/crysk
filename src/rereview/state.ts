// Summary-comment state block for item 7 (`docs/item7-rereview-design.md` §3.6).
// Pure. Second marker family on the summary, disjoint from `pr-hero-report`
// and `pr-hero-finding`. Recovers cross-run identity (including Outside Diff)
// from the PR alone — no ~/.prhero, no run directory (O-4).
//
// Placement is load-bearing (R2-S9): AFTER the report marker and visible
// body. `findMarkedCommentId` requires `body.startsWith(pr-hero-report)`,
// so a leading state block would orphan the summary every run.
//
// `R###` ids are stable and never reused (R2-S1). `claim` is required
// because a `channel:"outside"` finding's only copy lives in this block;
// the next PATCH would otherwise erase it (R2-S3).

import { isFullCommitId } from "#git/refs";
import { claimFingerprint } from "#pr/preflight";
import {
  formatLocs,
  identitiesMatch,
  identityFromFinding,
  identityFromLocs,
} from "#rereview/identity";
import { isConsolidationSplit } from "#review/consolidate";
import { type DedupeLoser, groupEvidenceClass } from "#review/dedupe";
import {
  deriveTier,
  type Finding,
  isCausallyExempt,
  type Severity,
} from "#review/findings";
import { isSafetyProtected } from "#review/materiality-gate";
import { findMarker, MARKER_BRAND_PATTERN, MARKER_OPEN } from "../brand";
import { redactSecrets, wasRedacted } from "../security/published-text";
import {
  type FindingChannel,
  type GateStatus,
  isRecoveredSeverity,
  isRecoveredTier,
  type PhaseBResult,
  type PriorRecord,
  type RecoveredSeverity,
  type RecoveredTier,
  TIER_UNRECOVERABLE,
} from "./classify";

export const PR_STATE_MARKER_PREFIX = `${MARKER_OPEN}state `;
export const GITHUB_ISSUE_COMMENT_MAX = 65536;

export type LiveStatus = "carried" | "unconfirmed" | "suppressed" | "deferred";

export interface StateFinding {
  id: string;
  sev: RecoveredSeverity;
  tier: RecoveredTier;
  channel: FindingChannel;
  locs: string[];
  c: string;
  claim: string;
}

export interface LiveFinding extends StateFinding {
  status: LiveStatus;
}

export interface ParsedStateBlock {
  headSha: string;
  findings: StateFinding[];
  reviews?: number;
  // The highest R### number ever assigned on this PR (see renderStateBlock).
  // An old block without the field reads as the highest id among its rows.
  hw: number;
}

const STATE_HEADER = new RegExp(
  `^<!-- ${MARKER_BRAND_PATTERN}-state v=1 head=([0-9a-f]{40}) -->`,
);
const HTML_COMMENT = /<!--([\s\S]*?)-->/;
const R_ID = /^R(\d{3,})$/;

export function stateMarker(headSha: string): string {
  return `${PR_STATE_MARKER_PREFIX}v=1 head=${headSha} -->`;
}

export function parseStateBlock(body: string): ParsedStateBlock | null {
  const start = findMarker(body, PR_STATE_MARKER_PREFIX)?.index;
  if (start === undefined) return null;
  const fromMarker = body.slice(start);
  const headerLine = fromMarker.split("\n", 1)[0] ?? "";
  const header = STATE_HEADER.exec(headerLine);
  if (header?.[1] === undefined) return null;
  const headSha = header[1];
  if (!isFullCommitId(headSha)) return null;
  const afterHeader = fromMarker.slice(headerLine.length);
  const jsonComment = HTML_COMMENT.exec(afterHeader);
  if (jsonComment?.[1] === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(jsonComment[1].trim());
    const findings = asStateFindings(parsed);
    if (findings === null) return null;
    const reviews = asStateReviews(parsed);
    if (reviews === null) return null;
    const hw = asStateHw(parsed, findings);
    if (hw === null) return null;
    return {
      headSha,
      findings,
      hw,
      ...(reviews === undefined ? {} : { reviews }),
    };
  } catch {
    return null;
  }
}

// WHY hw is written on every block: a retired row leaves the block, and its id
// must not be handed to a new finding on a later run. The merge sees only the
// rows a block still holds, so the high-water mark is the one record that
// outlives the row. It is never below the highest row id, so an absent or
// stale caller value cannot let an id be reused.
export function renderStateBlock(
  headSha: string,
  findings: readonly StateFinding[],
  reviews?: number,
  hw?: number,
): string {
  const payload: Record<string, unknown> = {
    findings: findings.map((f) => ({
      id: f.id,
      sev: f.sev,
      tier: f.tier,
      channel: f.channel,
      // Stays as written, unlike the claim below. A location is the identity the
      // engine compares, and a redacted one never pairs with its finding again,
      // so a blocking row could never be released.
      locs: f.locs,
      c: f.c,
      // The block sits in the comment's raw source, so a secret here is still
      // public. `c` keeps the fingerprint of the original claim.
      claim: redactSecrets(f.claim),
    })),
  };
  if (reviews !== undefined && Number.isInteger(reviews) && reviews >= 1) {
    payload.reviews = reviews;
  }
  payload.hw = Math.max(
    hw ?? 0,
    highestStableNumber(findings.map((f) => f.id)),
  );
  return `${stateMarker(headSha)}\n<!-- ${encodeStateJson(payload)} -->`;
}

// `claimFingerprint("")` is a REAL constant hash (`e3b0c44298fc`), not an
// absence marker — every claim-less row would otherwise share ONE identity
// on `c` (#206's second-order bug: `resolvePriorTie`/`resolveRowTie` in
// rereview/prepare.ts already refuse to trust that constant for a tie-break,
// but the state block itself still wrote it, and nothing guarantees every
// FUTURE consumer of `c` will re-derive that same caution). `id` is unique
// within one state block by construction (a fresh id is always above the
// high-water mark, so it never reuses one),
// so a claim-less row fingerprints its own id instead of nothing.
function liveFingerprint(id: string, claim: string): string {
  if (claim.trim().length > 0) return claimFingerprint(claim);
  return claimFingerprint(`pr-hero:unrecoverable-claim:${id}`);
}

export function stateFinding(input: {
  id: string;
  sev: RecoveredSeverity;
  tier: RecoveredTier;
  channel: FindingChannel;
  locs: readonly string[];
  claim: string;
}): StateFinding {
  return {
    id: input.id,
    sev: input.sev,
    tier: input.tier,
    channel: input.channel,
    locs: [...input.locs],
    c: liveFingerprint(input.id, input.claim),
    claim: input.claim,
  };
}

function highestStableNumber(ids: readonly string[]): number {
  let max = 0;
  for (const id of ids) {
    const match = R_ID.exec(id);
    if (match?.[1] === undefined) continue;
    const n = Number(match[1]);
    if (n > max) max = n;
  }
  return max;
}

export interface CapResult {
  kept: LiveFinding[];
  droppedUnconfirmed: number;
  droppedCarried: number;
}

export interface CapOptions {
  reviews?: number;
  hw?: number;
  // Ids this run's survivors touched or added. They are never evicted and they
  // still count toward the size, so the block reports what this run found.
  protectedIds?: ReadonlySet<string>;
}

// On overflow, evict unconfirmed first, then carried, and only PRIOR rows of
// tier advisory. Never suppressed (would resurface as fresh), never deferred
// (O-3), and never a blocking row. Round 3 C-R3-1.
// WHY a blocking row is never evicted: the next review's gate counts the rows
// the state block holds. A blocking row dropped here makes that gate read green
// with the finding still open, which is self-grading (S7). When the block is
// still too large after every advisory prior is gone, the caller keeps the
// render as is, and GitHub reports the size failure.
export function capLiveFindings(
  entries: readonly LiveFinding[],
  bodyWithoutState: string,
  headSha: string,
  maxBody: number = GITHUB_ISSUE_COMMENT_MAX,
  options: CapOptions = {},
): CapResult {
  const kept = [...entries];
  let droppedUnconfirmed = 0;
  let droppedCarried = 0;
  const protectedIds = options.protectedIds ?? new Set<string>();
  while (
    kept.length > 0 &&
    !fits(bodyWithoutState, headSha, kept, maxBody, options)
  ) {
    const unconfirmed = lastEvictableIndex(kept, "unconfirmed", protectedIds);
    if (unconfirmed !== -1) {
      kept.splice(unconfirmed, 1);
      droppedUnconfirmed++;
      continue;
    }
    const carried = lastEvictableIndex(kept, "carried", protectedIds);
    if (carried !== -1) {
      kept.splice(carried, 1);
      droppedCarried++;
      continue;
    }
    break;
  }
  return { kept, droppedUnconfirmed, droppedCarried };
}

function fits(
  bodyWithoutState: string,
  headSha: string,
  entries: readonly LiveFinding[],
  maxBody: number,
  options: CapOptions,
): boolean {
  const stored = entries.map(stripStatus);
  const block = renderStateBlock(headSha, stored, options.reviews, options.hw);
  return bodyWithoutState.length + block.length <= maxBody;
}

function stripStatus(entry: LiveFinding): StateFinding {
  const { status: _status, ...stored } = entry;
  return stored;
}

function lastEvictableIndex(
  entries: readonly LiveFinding[],
  status: LiveStatus,
  protectedIds: ReadonlySet<string>,
): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.status !== status) continue;
    if (entry.tier !== "advisory" || protectedIds.has(entry.id)) continue;
    return i;
  }
  return -1;
}

function encodeStateJson(value: unknown): string {
  return (
    JSON.stringify(value)
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029")
      // No angle bracket at all: a claim or path must not spell a marker that a
      // parser finds first, and GitHub also ends a comment at `--!>`, not only
      // at `-->`. JSON.parse reads the escapes back to the same text.
      .replaceAll("<", "\\u003c")
      .replaceAll(">", "\\u003e")
  );
}

function asStateFindings(parsed: unknown): StateFinding[] | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const findings = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return null;
  const out: StateFinding[] = [];
  for (const row of findings) {
    const finding = asStateFinding(row);
    if (finding === null) return null;
    out.push(finding);
  }
  return out;
}

// An absent hw reads as the highest id among the block's rows, which is what a
// block written before the mark existed can prove. A present hw must be a
// non-negative integer, or the whole block is rejected like any other malformed
// field.
function asStateHw(
  parsed: unknown,
  findings: readonly StateFinding[],
): number | null {
  const raw = (parsed as { hw?: unknown }).hw;
  if (raw === undefined) return highestStableNumber(findings.map((f) => f.id));
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
  return raw;
}

function asStateReviews(parsed: unknown): number | undefined | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const reviews = (parsed as { reviews?: unknown }).reviews;
  if (reviews === undefined) return undefined;
  if (
    typeof reviews !== "number" ||
    !Number.isInteger(reviews) ||
    reviews < 1
  ) {
    return null;
  }
  return reviews;
}

function asStateFinding(row: unknown): StateFinding | null {
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  if (typeof r.id !== "string" || !R_ID.test(r.id)) return null;
  if (!isRecoveredSeverity(r.sev) || !isRecoveredTier(r.tier)) return null;
  if (r.channel !== "inline" && r.channel !== "outside") return null;
  if (
    !Array.isArray(r.locs) ||
    !r.locs.every((loc) => typeof loc === "string")
  ) {
    return null;
  }
  if (typeof r.c !== "string" || !/^[0-9a-f]{12}$/.test(r.c)) return null;
  if (typeof r.claim !== "string") return null;
  return {
    id: r.id,
    sev: r.sev,
    tier: r.tier,
    channel: r.channel,
    locs: r.locs as string[],
    c: r.c,
    claim: r.claim,
  };
}

function formatR(n: number): string {
  return `R${String(n).padStart(3, "0")}`;
}

export function isLiveStatus(status: GateStatus): status is LiveStatus {
  return (
    status === "carried" ||
    status === "unconfirmed" ||
    status === "suppressed" ||
    status === "deferred"
  );
}

// WHY a triage-driven return or re-tier is persisted as `carried`: the state
// block is the only memory the next run has, and its live rows are the next
// run's priors. The author's triage stays on the thread and is re-read every
// run, so a misclassified prior, or a dismissal the adjudicator rejected,
// settles the same way again. Dropping it here let two pushes clear a blocking
// finding: run N counted it, the block forgot it, and run N+1 read zero. That
// is self-grading (S7). A worsening return is not kept, because this run's own
// stronger survivor is what carries that finding forward.
export function assembleLive(input: {
  settled: readonly PhaseBResult[];
  priors: readonly PriorRecord[];
  verifyVerdicts: ReadonlyMap<string, GateStatus>;
}): {
  live: LiveFinding[];
  // Every prior the re-review did not verify gone, returned and re-tiered rows
  // included. `live` keeps the triage-driven ones (see the WHY above
  // assembleLive) and drops only a worsening return. The gate keeps all of
  // them: see unresolvedBlockingCount below.
  // Written to the in-memory result only, never to the state block or
  // pipeline.json, so the persisted `live[]` contract is unchanged.
  gateRows: GateRow[];
  verifiedGone: number;
  verifiedGoneIds: string[];
  returned: number;
  reTiered: number;
} {
  const priorById = new Map(input.priors.map((prior) => [prior.id, prior]));
  const live: LiveFinding[] = [];
  const gateRows: GateRow[] = [];
  const verifiedGoneIds: string[] = [];
  let returned = 0;
  let reTiered = 0;
  for (const row of input.settled) {
    let status: GateStatus = row.status;
    if (status === "queued" && row.held !== undefined) {
      // WHY a held row settles only on a refutation: the triage it carries is
      // what the gate counted before the push touched the finding. A verifier
      // that finds it still present, or cannot decide, leaves the triage
      // semantics in place (suppressed stays suppressed, deferred stays
      // deferred, the persisted row is the same as before the verify).
      status =
        input.verifyVerdicts.get(row.id) === "verified-gone"
          ? "verified-gone"
          : row.held;
    } else if (status === "queued") {
      status = input.verifyVerdicts.get(row.id) ?? "unconfirmed";
    }
    if (status === "verified-gone") {
      verifiedGoneIds.push(row.id);
      continue;
    }
    const gatePrior = priorById.get(row.id);
    if (gatePrior !== undefined) {
      gateRows.push({
        id: gatePrior.id,
        tier: gatePrior.tier,
        locs: row.locs,
        status,
        claim: gatePrior.claim,
      });
    }
    // Only a triage-driven settlement persists, as `carried`: the author's
    // misclassified tag, or a dismissal the adjudicator rejected. A worsening
    // return stays out, because this run's own stronger survivor carries it.
    let persisted: LiveStatus | undefined;
    if (
      status === "returned" &&
      gatePrior?.triage?.tag === "dismissed" &&
      gatePrior.triage.verdict === "rejected"
    ) {
      persisted = "carried";
    } else if (status === "re-tiered") {
      persisted = "carried";
    } else if (status === "ci-dismissed") {
      persisted = "suppressed";
    } else if (isLiveStatus(status)) {
      persisted = status;
    }
    // WHY a persisted row counts only as carried: the delta line draws carried,
    // re-tiered and returned as disjoint buckets, so a prior also counted here
    // rendered as "1 carried · 1 re-tiered". Only a return or re-tier that stays
    // out of live keeps its own count, which is a worsening return. So
    // `reTiered` is zero for every settlement that has a prior: a re-tier always
    // persists. The field stays because fillRereviewProvenance writes
    // re_tiered to pipeline.json and reads it back when phaseB is absent.
    if (persisted !== undefined && gatePrior !== undefined) {
      live.push({
        id: gatePrior.id,
        sev: gatePrior.sev,
        tier: gatePrior.tier,
        channel: gatePrior.channel,
        locs: row.locs,
        // The stored fingerprint when there is one: the stored claim may be
        // sanitized, and the posted marker hashed the original.
        c: gatePrior.c ?? liveFingerprint(gatePrior.id, gatePrior.claim),
        claim: gatePrior.claim,
        status: persisted,
      });
    } else if (status === "returned") {
      returned++;
    } else if (status === "re-tiered") {
      reTiered++;
    }
  }
  return {
    live,
    gateRows,
    verifiedGone: verifiedGoneIds.length,
    verifiedGoneIds,
    returned,
    reTiered,
  };
}

// ---------------------------------------------------------------------------
// The gate's unresolved-blocking count (S4, S6, S7). Pure: this run's
// survivors plus the re-review's gate rows in, one number out.
//
// The gate must count what the author still owes, not only what this run
// happened to find. A carried blocking prior that the re-review did not touch
// is still open, and so is a same-head forced re-review, which runs no hunters
// and so has no survivors at all. Before this count existed, both read green.
//
// A prior leaves the count only when something outside the author cleared it:
//   - verified-gone: the verifier refuted the finding, or every file it names
//     was deleted (classifyPrior settles that as verified-gone).
//   - ci-dismissed: the author's latest dismissal, upheld by the CI adjudicator (src/triage/adjudication.ts, D5).
//   - a materiality demotion: this run re-found the finding as blocking and the
//     materiality gate judged it immaterial (review/materiality-gate.ts). The
//     demoted survivor pairs with one blocking row at its spot and releases it,
//     and the state merge re-tiers that row advisory (materialityReleasedIds).
//     This carries the same identity risk a blocking survivor already accepts:
//     the survivor was blocking on its own merits before the judge spoke. The
//     gate tracks the current verdict, so a judge that flips back to material
//     on a later head blocks again. One exception keeps the materiality gate's
//     safety guard whole: the guard reads the survivor's claim, and the window
//     can pair it with a different issue, so a prior whose own claim or path
//     the guard protects (auth, secrets, data loss), or whose claim is unknown,
//     is never released.
// Nothing else this run concludes about a prior lowers it. A plain advisory
// survivor at a blocking prior's spot does not clear that prior: identity
// matching is a 5-line window, so a different issue can sit there, and the
// gate fails closed.
// A real fix leaves the count when the re-review VERIFIES it gone, and
// `/crysk override` covers a team that accepts the finding.
// A self-asserted triage tag never leaves the count (S7). `misclassified`
// lands as `re-tiered` (classifyPrior), and its tier is the author's claim,
// not the pipeline's, so it is not evidence. A dismissal the adjudicator upheld
// is upheld only by the author's LOCAL adjudicator, it is `suppressed`, and it stays counted.
// The next run's count reads the state block, so assembleLive keeps a
// triage-returned prior there as `carried`. Dropping it let two pushes clear it (S7).
//
// Dedupe key. Two rules, both stated so a reader can check them:
//   - a gate row is one prior, keyed by its id (R###). A duplicate row for the
//     same id counts once;
//   - a BLOCKING survivor pairs with at most one gate row, by
//     the identity the worsening step already uses (identityFromLocs of the
//     prior against identityFromFinding of the survivor). It takes the first
//     unpaired match in PAIR_PREFERENCE order: a blocking row, an unrecoverable
//     row, then an advisory row. A paired row is carried by its survivor and not
//     counted again; a blocking survivor counts by its own tier. A
//     materiality-demoted survivor then pairs with at most one still-unpaired
//     blocking row, never an unrecoverable or advisory one, releases it, and
//     counts nothing itself (gatePairing). Any other advisory survivor never
//     pairs, so it cannot remove a blocking prior from the count.
// One-to-one is the fail-closed choice: two priors at one spot and one survivor
// count as two, because the survivor can be only one of them.
//
// Unrecoverable tiers ARE counted, as blocking. A prior whose tier could not be
// read back is unclassified, and the fail-visible rule (classify.ts) and S7 both
// forbid a green gate on a finding we cannot classify. Only a verifier verdict or
// a deleted file lowers such a row, and no advisory survivor at the same spot,
// demoted or not, pairs with it.

export interface GateRow {
  id: string;
  tier: RecoveredTier;
  locs: readonly string[];
  status: GateStatus;
  // The prior's claim, read only by the materiality release: a prior the
  // materiality gate's safety guard protects is never released. Absent fails
  // closed, the prior cannot be released, and so does a blank one.
  claim?: string;
}

// The causal fields are optional so a caller that only has identity and tier
// still counts correctly: a survivor without them is never causally demoted, so
// it releases nothing (fail closed). doc.findings carries all of them.
export type GateSurvivor = Pick<
  Finding,
  "path" | "line" | "proof_refs" | "tier" | "materiality"
> &
  Partial<
    Pick<
      Finding,
      | "id"
      | "severity"
      | "evidence_class"
      | "refuter_verdict"
      | "causal_disposition"
      | "claim"
    >
  >;

// What the gate needs from debug.deduped[]: each folded draft's class and the
// survivor id it merged into (groupEvidenceClass in review/dedupe.ts). Absent
// means the caller did not say what was folded.
export type GateFolded = readonly Pick<
  DedupeLoser,
  "merged_into" | "evidence_class"
>[];

// Whether a survivor's whole folded group is known to be `deterministic`,
// read through the pipeline's own groupEvidenceClass so the gate and the
// refuter's admission cannot disagree. Unknown (no folded drafts, no id) is
// not unanimous.
function isUnanimouslyDeterministic(
  id: string | undefined,
  evidence_class: Finding["evidence_class"],
  folded: GateFolded | undefined,
): boolean {
  if (folded === undefined || id === undefined) return false;
  // A consolidation split names no folded draft and copies its primary's
  // class, so it would read as unanimous; it is not the group's proof.
  if (isConsolidationSplit(id)) return false;
  return groupEvidenceClass({ id, evidence_class }, folded) === "deterministic";
}

// A survivor demoted from blocking: advisory now, and blocking but for one
// rule. Either the materiality gate's immaterial verdict
// (review/materiality-gate.ts), or #457's causal rule: the PR did not cause it.
// These are the only advisory survivors that pair, and only with a blocking row
// (see the note above GateRow). The causal case asks deriveTier what the
// finding would be as `introduced`, so a pre-existing finding that would have
// been advisory anyway (an unrefuted inferential one) releases nothing. A
// `not_submitted` survivor counts as demoted only when its whole folded group
// is known to be `deterministic`. Since lever D such a group is never owed a
// refuter check, so `not_submitted` is its normal verdict, no ceiling demoted
// it, and the recompute below is exact: a pre-existing one releases its prior
// as a refuter-checked one did. Any other `not_submitted` survivor fails
// closed. It may have been owed the check and demoted for losing it on a run
// the ceiling cut short (refuterCutShort), which this row cannot see. That
// includes a survivor stored as `deterministic` (a finding keeps only its
// dedupe winner's class) whose group folded in an inferential draft (PR #610,
// R003): the pipeline submits by the GROUP's class, so the gate must read it
// the same way, from the run's debug.deduped[] via groupEvidenceClass. A
// caller that passes no folded drafts, or a survivor with no id, cannot vouch
// for the group, and fails closed too, as does a consolidation split
// (isConsolidationSplit), which is forced `not_submitted` whatever its class. (An inferential `not_submitted` one is
// advisory as introduced anyway.)
function isDemotedFromBlocking(
  survivor: GateSurvivor,
  folded: GateFolded | undefined,
): boolean {
  if (survivor.tier !== "advisory") return false;
  if (survivor.materiality?.label === "immaterial") return true;
  const {
    severity,
    evidence_class,
    refuter_verdict,
    causal_disposition,
    claim,
  } = survivor;
  if (
    severity === undefined ||
    evidence_class === undefined ||
    refuter_verdict === undefined ||
    (refuter_verdict === "not_submitted" &&
      !isUnanimouslyDeterministic(survivor.id, evidence_class, folded)) ||
    causal_disposition === undefined ||
    claim === undefined
  )
    return false;
  const finding = {
    severity,
    evidence_class,
    refuter_verdict,
    causal_disposition,
    claim,
    path: survivor.path,
  };
  return (
    isCausallyExempt(finding) &&
    deriveTier({ ...finding, causal_disposition: "introduced" }) === "blocking"
  );
}

// The order a blocking survivor pairs with a prior: its own tier first, then the
// unclassified tier, then advisory. The advisory row never changes the count,
// so it is only ever a last resort and never takes a row the count reads.
const PAIR_PREFERENCE: readonly RecoveredTier[] = [
  "blocking",
  TIER_UNRECOVERABLE,
  "advisory",
];

export interface SurvivorPair {
  survivor: number;
  row: number;
}

// The one pairing rule, shared by the gate count and the state merge. Each
// blocking survivor takes the first unpaired row in PAIR_PREFERENCE order whose
// identity matches it; one-to-one; an advisory survivor never pairs.
export function pairBlockingSurvivors(
  survivors: readonly GateSurvivor[],
  rows: readonly { tier: RecoveredTier; locs: readonly string[] }[],
): SurvivorPair[] {
  return pairInto(survivors, rows, new Set<number>(), (survivor) =>
    survivor.tier === "blocking" ? PAIR_PREFERENCE : null,
  );
}

// Pairs each survivor that `preferenceOf` admits with the first row, in its
// preference order, that is not in `paired`, that `rowAllowed` admits, and
// whose identity matches. Adds every row it takes to `paired`.
function pairInto(
  survivors: readonly GateSurvivor[],
  rows: readonly { tier: RecoveredTier; locs: readonly string[] }[],
  paired: Set<number>,
  preferenceOf: (survivor: GateSurvivor) => readonly RecoveredTier[] | null,
  rowAllowed: (row: number) => boolean = () => true,
): SurvivorPair[] {
  const identities = rows.map((row) => identityFromLocs(row.locs));
  const pairs: SurvivorPair[] = [];
  survivors.forEach((survivor, s) => {
    const preference = preferenceOf(survivor);
    if (preference === null) return;
    const survivorIdentity = identityFromFinding({
      path: survivor.path,
      line: survivor.line,
      proof_refs: survivor.proof_refs,
    });
    for (const tier of preference) {
      const pick = rows.findIndex(
        (row, i) =>
          !paired.has(i) &&
          row.tier === tier &&
          rowAllowed(i) &&
          identitiesMatch(identities[i] ?? new Map(), survivorIdentity),
      );
      if (pick !== -1) {
        paired.add(pick);
        pairs.push({ survivor: s, row: pick });
        return;
      }
    }
  });
  return pairs;
}

interface GatePairing {
  open: GateRow[];
  // Open rows a blocking survivor carries: counted once, by the survivor.
  carried: Set<number>;
  // Open blocking rows a materiality-demoted survivor released: not counted.
  released: Set<number>;
}

// The count's pairing, shared by the gate count and the ids handed to the
// state merge (materialityReleasedIds), so the two cannot disagree.
//
// WHY blocking survivors pair first: a blocking survivor that matches both a
// blocking and an unrecoverable row takes the blocking one. A demoted survivor
// that went first could take that row, push the blocking survivor onto the
// unrecoverable row, and lower the count by one.
function gatePairing(
  survivors: readonly GateSurvivor[],
  rows: readonly GateRow[],
  folded: GateFolded | undefined,
): GatePairing {
  // One entry per prior id, and verified-gone never enters the count.
  const seen = new Set<string>();
  const open: GateRow[] = [];
  for (const row of rows) {
    if (row.status === "verified-gone" || row.status === "ci-dismissed") {
      continue;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    open.push(row);
  }
  const taken = new Set<number>();
  const carried = new Set(
    pairInto(survivors, open, taken, (survivor) =>
      survivor.tier === "blocking" ? PAIR_PREFERENCE : null,
    ).map((p) => p.row),
  );
  const released = new Set(
    pairInto(
      survivors,
      open,
      taken,
      (survivor) =>
        isDemotedFromBlocking(survivor, folded) ? ["blocking"] : null,
      (i) => isReleasable(open[i]),
    ).map((p) => p.row),
  );
  return { open, carried, released };
}

// WHY the guard runs on the prior too: applyMaterialityVerdicts never demotes a
// safety-protected finding, but it reads only the survivor. The 5-line window
// can pair that survivor with a different, protected prior, and releasing it
// would turn the gate green on a finding the guard exists to keep blocking.
// A blank claim counts as unknown: the badge reader writes an unrecovered
// claim as "" (rereview/prepare.ts), and the guard cannot read safety content
// that is not there. A redacted claim counts the same way, since the word that
// made it a safety finding may be the part that was removed.
function isReleasable(row: GateRow | undefined): boolean {
  const claim = row?.claim;
  if (
    row === undefined ||
    claim === undefined ||
    claim.trim().length === 0 ||
    wasRedacted(claim)
  ) {
    return false;
  }
  const paths = [...identityFromLocs(row.locs).keys()];
  if (paths.length === 0) return !isSafetyProtected({ claim, path: "" });
  return paths.every((path) => !isSafetyProtected({ claim, path }));
}

// `folded` is the run's debug.deduped[]. Optional only because a caller with
// no record of what dedupe folded exists in tests; without it a deterministic
// `not_submitted` survivor releases nothing (fail closed, isDemotedFromBlocking).
export function unresolvedBlockingCount(
  survivors: readonly GateSurvivor[],
  rows: readonly GateRow[],
  folded?: GateFolded,
): number {
  const blockingSurvivors = survivors.filter(
    (survivor) => survivor.tier === "blocking",
  ).length;
  const { open, carried, released } = gatePairing(survivors, rows, folded);

  // WHY unrecoverable counts: fail closed, see the note above the GateRow type.
  // Counting only "blocking" would let an unreadable tier turn the gate green.
  let unpairedBlocking = 0;
  for (let i = 0; i < open.length; i++) {
    if (carried.has(i) || released.has(i)) continue;
    const tier = open[i]?.tier;
    if (tier === "blocking" || tier === TIER_UNRECOVERABLE) unpairedBlocking++;
  }
  return blockingSurvivors + unpairedBlocking;
}

// The prior ids a materiality demotion released from the count above. The
// state merge re-tiers exactly these rows to advisory (MergeStateInput's
// `releasedIds`), so the state block the next run reads agrees with this
// run's count. WHY ids, not a second pairing in the merge: the merge sees other
// rows (live, not gate rows) and other survivors (posted only, after the
// posting floor), so pairing again there can release a different row.
// `folded` must be the same debug.deduped[] the count read, or the two can
// disagree on a deterministic `not_submitted` survivor (fail closed without it).
export function materialityReleasedIds(
  survivors: readonly GateSurvivor[],
  rows: readonly GateRow[],
  folded?: GateFolded,
): string[] {
  const { open, released } = gatePairing(survivors, rows, folded);
  return [...released].flatMap((i) => {
    const row = open[i];
    return row === undefined ? [] : [row.id];
  });
}

// The state merge (S1, S2, S6, S7). Pure. The live priors of this run, plus the
// previous block's rows and high-water mark, plus this run's survivors, in; the
// rows the state block should hold out, the new high-water mark, and how many
// prior advisory identities the size cap dropped.
//
// WHY the POST and the PATCH of one run call this with the same inputs: the
// create-first POST and the closing PATCH must write the same state block, or a
// PATCH that re-renders the state can drop or renumber rows the POST recorded.

export interface FreshStateFinding extends GateSurvivor {
  severity: Severity;
  claim: string;
  channel: FindingChannel;
}

export interface MergeStateInput {
  headSha: string;
  reviews: number;
  live: readonly LiveFinding[];
  previous: { findings: readonly StateFinding[]; hw: number } | null;
  // Ids this run retired (verified gone, or returned by worsening) that `live` no
  // longer holds. On review 2 no state block exists yet, so they are the only record
  // that those ids were ever issued.
  retiredIds?: readonly string[];
  // The head the previous block was written for. WHY it is an input: a re-post
  // of the same head (a retried PATCH, a re-run of the post step) must find the
  // rows it already wrote, or each retry appends them again with a new id.
  previousHead?: string | null;
  // The prior ids this run's gate count released through a materiality
  // demotion (materialityReleasedIds). Each such blocking row is re-tiered to
  // advisory before pairing, so the next run's count agrees with this one.
  // Absent releases nothing: the rows stay blocking, the fail-closed side.
  releasedIds?: readonly string[];
  fresh: readonly FreshStateFinding[];
  stateBudget: number;
}

export interface MergedState {
  rows: LiveFinding[];
  hw: number;
  dropped: number;
  // The stable id each `fresh` finding ended up with, by index.
  freshIds: (string | undefined)[];
}

// Visible body the state block must leave room for. The PATCH body is longer
// than the POST body (review links, a moved head line) and the drop note is one
// line, so a fixed reserve covers both and keeps the state block a function of
// the POST inputs alone.
const VISIBLE_BODY_RESERVE = 4096;

export function stateBlockBudget(referenceBodyLength: number): number {
  return Math.max(
    0,
    GITHUB_ISSUE_COMMENT_MAX - referenceBodyLength - VISIBLE_BODY_RESERVE,
  );
}

type PairingInput = Omit<
  MergeStateInput,
  "reviews" | "stateBudget" | "fresh"
> & { fresh: readonly GateSurvivor[] };

// Which row each fresh finding takes over, by index: the candidate rows (this
// run's live rows, plus the previous block's rows on a same-head re-post, with
// released rows re-tiered) and the row index per paired fresh index. An
// unpaired fresh finding gets a new row. Pure, and independent of the state
// budget, so the post plan can ask it before the merge runs (pr/thread-owners.ts):
// the thread a finding may keep is decided by the row it will hold.
export function pairFreshWithRows(input: PairingInput): {
  rows: LiveFinding[];
  rowOfSurvivor: Map<number, number>;
} {
  const rows: LiveFinding[] = input.live.map((row) => ({ ...row }));
  // S2 — same-head re-post: the previous block's rows join the candidates
  // BEFORE pairing, so a fresh survivor re-pairs to its earlier id instead of
  // appending a new one (no new id, no hw increment). A row this run already
  // holds (live) or retired is not repeated. The status is "unconfirmed",
  // the status every appended fresh row gets, because the block never
  // persists status and that is the only value a re-read row can carry.
  if (input.previousHead != null && input.previousHead === input.headSha) {
    const held = new Set([
      ...input.live.map((row) => row.id),
      ...(input.retiredIds ?? []),
    ]);
    for (const row of input.previous?.findings ?? []) {
      if (held.has(row.id)) continue;
      rows.push({ ...row, status: "unconfirmed" });
    }
  }
  // The release lands BEFORE pairing, so the demoted survivor (advisory now)
  // re-pairs with its re-tiered row in the advisory pass below and updates its
  // locs and claim, instead of appending beside it. Only the tier changes here:
  // a released row the posting floor hid keeps the rest of what it said.
  const released = new Set(input.releasedIds ?? []);
  for (const [i, row] of rows.entries()) {
    if (row.tier === "blocking" && released.has(row.id)) {
      rows[i] = { ...row, tier: "advisory" };
    }
  }
  const pairs = pairBlockingSurvivors(
    input.fresh,
    rows.map((row) => ({ tier: row.tier, locs: row.locs })),
  );
  const rowOfSurvivor = new Map(pairs.map((p) => [p.survivor, p.row]));
  // WHY a second, advisory-only pass: without it a re-found advisory appends a
  // new row every review, and the state grows until the cap evicts it. Pairing
  // an advisory survivor with an advisory row is safe, because neither side is
  // a row the gate count reads. It never takes a blocking or unrecoverable row,
  // so the fail-closed rule of pairBlockingSurvivors still holds.
  const takenRows = new Set(pairs.map((p) => p.row));
  const rowIdentities = rows.map((row) => identityFromLocs(row.locs));
  for (const [s, finding] of input.fresh.entries()) {
    if (finding.tier !== "advisory" || rowOfSurvivor.has(s)) continue;
    const identity = identityFromFinding(finding);
    const pick = rows.findIndex(
      (row, i) =>
        !takenRows.has(i) &&
        row.tier === "advisory" &&
        identitiesMatch(rowIdentities[i] ?? new Map(), identity),
    );
    if (pick === -1) continue;
    takenRows.add(pick);
    rowOfSurvivor.set(s, pick);
  }
  return { rows, rowOfSurvivor };
}

export function mergeStateFindings(input: MergeStateInput): MergedState {
  const priorIds = [
    ...(input.previous?.findings ?? []).map((f) => f.id),
    ...input.live.map((row) => row.id),
    ...(input.retiredIds ?? []),
  ];
  let hw = Math.max(input.previous?.hw ?? 0, highestStableNumber(priorIds));
  const { rows, rowOfSurvivor } = pairFreshWithRows(input);
  const touched = new Set<string>();
  const freshIds: (string | undefined)[] = input.fresh.map(() => undefined);
  for (const [s, finding] of input.fresh.entries()) {
    const locs = formatLocs(identityFromFinding(finding));
    const rowIndex = rowOfSurvivor.get(s);
    if (rowIndex !== undefined) {
      // A suppressed prior keeps its severity and tier: the adjudicator's
      // upheld dismissal is the record, and this run's survivor only moves
      // where the finding sits and what it says.
      const prior = rows[rowIndex];
      if (prior === undefined) continue;
      const keepsRating = prior.status === "suppressed";
      rows[rowIndex] = {
        ...stateFinding({
          id: prior.id,
          sev: keepsRating ? prior.sev : finding.severity,
          tier: keepsRating ? prior.tier : finding.tier,
          channel: finding.channel,
          locs,
          claim: finding.claim,
        }),
        status: prior.status,
      };
      touched.add(prior.id);
      freshIds[s] = prior.id;
      continue;
    }
    // WHY an unpaired survivor appends: a blocking survivor with no matching row
    // is new, and an advisory one matched no advisory row. An advisory never
    // takes a blocking row (see pairBlockingSurvivors), so it cannot clear a
    // blocking prior that sits at its spot. Appending is the fail-closed choice.
    hw += 1;
    const id = formatR(hw);
    rows.push({
      ...stateFinding({
        id,
        sev: finding.severity,
        tier: finding.tier,
        channel: finding.channel,
        locs,
        claim: finding.claim,
      }),
      status: "unconfirmed",
    });
    touched.add(id);
    freshIds[s] = id;
  }

  const size = { reviews: input.reviews, hw, protectedIds: touched };
  // WHY shorter claims before dropping rows: a shortened row is still a finding the next review knows,
  // and a dropped one is not. Rows with a comment go first, because the comment keeps the full text.
  let sized = rows;
  for (const which of ["inline", "all"] as const) {
    if (fits("", input.headSha, sized, input.stateBudget, size)) break;
    sized = shortenAdvisoryClaims(rows, which);
  }
  const capped = capLiveFindings(
    sized,
    "",
    input.headSha,
    input.stateBudget,
    size,
  );
  return {
    rows: capped.kept,
    hw,
    dropped: capped.droppedUnconfirmed + capped.droppedCarried,
    freshIds,
  };
}

const SHORT_CLAIM_MAX = 160;

// The same rows with a shorter claim on the advisory ones, for a summary that is over GitHub's limit.
// The row keeps its id, its locations and `c`, the fingerprint of the full claim, so it still binds
// to its finding. "inline" shortens only the rows whose comment carries the full text; "all" also
// shortens the ones that have no comment.
// WHY never a blocking row: isReleasable reads its claim to keep a safety finding blocking, and the
// word that makes it one may sit in the part that is cut.
// WHY redaction comes first: half a secret no longer looks like one, so the block would show it.
export function shortenAdvisoryClaims(
  rows: readonly LiveFinding[],
  which: "inline" | "all",
): LiveFinding[] {
  return rows.map((row) => {
    if (row.tier !== "advisory") return row;
    if (which === "inline" && row.channel !== "inline") return row;
    const claim = redactSecrets(row.claim);
    return claim.length <= SHORT_CLAIM_MAX
      ? row
      : { ...row, claim: `${claim.slice(0, SHORT_CLAIM_MAX - 1)}…` };
  });
}

// One visible line, placed next to the state block, saying the size cap dropped
// identities from the state. Empty when nothing was dropped.
export function droppedStateNote(count: number): string {
  if (count <= 0) return "";
  const noun = count === 1 ? "finding identity was" : "finding identities were";
  return `_${count} ${noun} dropped from the state block to keep this comment within GitHub's size limit._`;
}
