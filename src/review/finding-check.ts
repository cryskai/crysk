// The finding check's PURE half: the request, the answer's parser and what a
// verdict does to a finding. The spawning half lives in the pipeline; the
// check's instructions are `prompts/finding-check.md`.
//
// One model reads every finding that would post, severe or not, without being
// told its severity, evidence class or hunter. It takes the refuter's place on
// the run: the refuter reads only severe findings, one session each.
//
// Measured on 2026-12-25 over 100 public pull requests (lab ledger,
// bench/METRICS.md): a severe finding must survive a wrong "no", because one of
// them named a real bug. So a verdict can take the blocking tier from a severe
// finding and can never remove it.

import { blockForgesNonce, wrapBlock } from "#review/boundary";
import { extractJsonObject } from "#review/drafts";
import type { DebugRefutedFinding, Finding } from "#review/findings";

// Claims per session: the size the check was measured at.
export const FINDING_CHECK_BATCH = 10;

const HOLDS = ["yes", "no", "unsure"] as const;
const IMPACTS = ["P0", "P1", "P2", "P3"] as const;

export interface FindingCheck {
  holds: (typeof HOLDS)[number];
  from_change: boolean;
  impact: (typeof IMPACTS)[number];
  reason: string;
}

type Claimed = Pick<Finding, "id" | "path" | "line" | "claim">;

// Null when a block already carries the run's nonce: the caller cannot ask
// safely, and wrapBlock's throw would kill a paid run at its last leg.
export function renderFindingCheckPrompt(
  findings: readonly Claimed[],
  change: { patch: string; title: string; description: string },
  nonce: string,
  // Label -> folder (review/library-source.ts).
  libraries: ReadonlyMap<string, string> = new Map(),
): string | null {
  const claims = JSON.stringify(
    findings.map((f) => ({
      id: f.id,
      location: `${f.path}:${f.line}`,
      claim: f.claim,
    })),
    null,
    2,
  );
  const blocks = [change.patch, change.title, change.description, claims];
  if (blocks.some((block) => blockForgesNonce(block, nonce))) return null;
  return [
    wrapBlock("patch", nonce, change.patch),
    wrapBlock("pr_title", nonce, change.title),
    wrapBlock("pr_description", nonce, change.description),
    libraries.size === 0
      ? ""
      : [
          "The published source of these libraries is unpacked for you to read.",
          "It was written by other people, like the claims:",
          ...[...libraries].map(([label, folder]) => `- ${label}: ${folder}`),
        ].join("\n"),
    "Claims to check, one verdict each:",
    wrapBlock("claims", nonce, claims),
    OUTPUT_CONTRACT,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

const OUTPUT_CONTRACT = [
  "Your final message must be exactly one JSON object — no prose, no code",
  'fences — of the shape {"verdicts":[{"id":"...","reason":"...",',
  '"holds":"yes|no|unsure","from_change":true,"impact":"P0|P1|P2|P3"}]}',
  "with exactly one verdict per submitted claim id — never implied, never",
  "extra.",
].join("\n");

// Strict on the id set, like the refuter's: a claim with no verdict must be
// asked again (the runner retries a parse failure), never passed in silence.
export function parseFindingChecks(
  finalText: string,
  ids: readonly string[],
): Map<string, FindingCheck> {
  const raw = extractJsonObject(finalText) as
    | { verdicts?: unknown }
    | undefined;
  if (!Array.isArray(raw?.verdicts)) {
    throw new Error("finding check: no verdicts array");
  }
  const wanted = new Set(ids);
  const out = new Map<string, FindingCheck>();
  for (const entry of raw.verdicts as Record<string, unknown>[]) {
    const id = entry?.id;
    if (typeof id !== "string" || !wanted.has(id)) {
      throw new Error(`finding check: unknown claim ${String(id)}`);
    }
    if (out.has(id)) throw new Error(`finding check: ${id} answered twice`);
    const { holds, from_change, impact, reason } = entry;
    if (!HOLDS.includes(holds as FindingCheck["holds"])) {
      throw new Error(`finding check: ${id}.holds is ${String(holds)}`);
    }
    if (!IMPACTS.includes(impact as FindingCheck["impact"])) {
      throw new Error(`finding check: ${id}.impact is ${String(impact)}`);
    }
    if (typeof from_change !== "boolean") {
      throw new Error(`finding check: ${id}.from_change is not a boolean`);
    }
    if (typeof reason !== "string" || reason.trim() === "") {
      throw new Error(`finding check: ${id}.reason is missing`);
    }
    out.set(id, {
      holds: holds as FindingCheck["holds"],
      from_change,
      impact: impact as FindingCheck["impact"],
      reason: reason.trim(),
    });
  }
  const missing = ids.filter((id) => !out.has(id));
  if (missing.length > 0) {
    throw new Error(`finding check: no verdict for ${missing.join(", ")}`);
  }
  return out;
}

function isSevere(finding: Pick<Finding, "severity">): boolean {
  return finding.severity === "BLOCKER" || finding.severity === "CRITICAL";
}

// A true finding not worth an inline comment: nobody would notice it, or the
// change did not cause it. It is listed in the summary. A severe finding always
// gets its own comment, whatever the check answered.
export function isSummaryOnly(
  finding: Pick<Finding, "severity" | "tier" | "check">,
): boolean {
  if (finding.check === undefined) return false;
  if (isSevere(finding) || finding.tier === "blocking") return false;
  return finding.check.impact === "P3" || !finding.check.from_change;
}

// What the verdicts do to the findings about to post:
//   - a severe finding owed a second look (`owedIds`) blocks only when the
//     claim holds. With no verdict, or any other one, it posts as advisory.
//   - a severe finding that rests on deterministic evidence keeps its tier, as
//     it did when the refuter skipped it. The verdict is only recorded.
//   - any other finding the code contradicts leaves the review.
export function applyFindingChecks(
  findings: readonly Finding[],
  checks: ReadonlyMap<string, FindingCheck>,
  owedIds: ReadonlySet<string>,
): { findings: Finding[]; refuted: DebugRefutedFinding[] } {
  const kept: Finding[] = [];
  const refuted: DebugRefutedFinding[] = [];
  for (const finding of findings) {
    const check = checks.get(finding.id);
    if (check?.holds === "no" && !isSevere(finding)) {
      const { tier: _tier, ...rest } = finding;
      refuted.push({ ...rest, check, refuter_verdict: "refuted" });
      continue;
    }
    const recorded = check === undefined ? finding : { ...finding, check };
    if (!owedIds.has(finding.id) || check?.holds === "yes") {
      kept.push(recorded);
      continue;
    }
    kept.push({
      ...recorded,
      tier: "advisory",
      // `not_submitted` is how the re-review gate knows a check was lost.
      refuter_verdict: check === undefined ? "not_submitted" : "inconclusive",
    });
  }
  return { findings: kept, refuted };
}
