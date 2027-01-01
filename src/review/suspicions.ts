// What a hunter suspected and could not settle, kept apart from its findings.
//
// WHY a field of its own: the hunter contract refuses a finding whose proof was
// not read, so a hunter that suspects a defect in a library it cannot open says
// nothing. Asked for its suspicions on 2026-12-25, it named 11 of the 42 severe
// bugs it had missed on 100 public pull requests (lab ledger, bench/METRICS.md).
//
// A suspicion is never posted as it is. The finding check reads it as one more
// claim, and only a confirmed one becomes a finding, always advisory.

import type { DraftFinding } from "#review/drafts";
import type { FindingCheck } from "#review/finding-check";
import type { Finding, Severity } from "#review/findings";
import { type LibraryRef, parseLibraryRef } from "#review/library-source";

export interface Suspicion {
  path: string;
  line: number;
  suspicion: string;
  settles: string;
  libraries: LibraryRef[];
}

export type HunterSuspicion = Suspicion & Pick<DraftFinding, "hunter">;

// Per hunter session. The measured mean was 5.2 and the most 10.
export const MAX_SUSPICIONS = 10;

export const SUSPICIONS_CONTRACT = [
  'The same object also carries "suspicions": the places where something could',
  "go wrong and you could not settle it, or let it go without checking. They",
  "are not findings and need no proof: another reviewer settles each one. Leave",
  "out what you checked and found correct, and what is already in `findings`.",
  "Each suspicion carries: path and line of the changed code it is about;",
  "suspicion (what could go wrong, for whom and in what situation); settles",
  "(the fact that would confirm it or rule it out, and where to read it);",
  "libraries, an array naming the library versions whose source has that fact,",
  'each {"ecosystem":"npm|pypi|go|github","name":"...","version":"..."} with the',
  "exact version this project pins (for an upgrade, the old and the new one;",
  "for github, owner/repository and a tag or a full commit), or []",
  'when none does. Write only real suspicions: "suspicions":[] is a valid',
  "answer.",
].join("\n");

// Lenient on purpose, unlike the findings beside it: a malformed suspicion is
// dropped, because failing the step would throw away findings already paid for.
export function parseSuspicions(raw: unknown): Suspicion[] {
  if (!Array.isArray(raw)) return [];
  const out: Suspicion[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { path, line, suspicion, settles, libraries } = entry as Record<
      string,
      unknown
    >;
    if (
      typeof path !== "string" ||
      path === "" ||
      typeof line !== "number" ||
      !Number.isInteger(line) ||
      line < 1 ||
      typeof suspicion !== "string" ||
      suspicion.trim() === ""
    ) {
      continue;
    }
    out.push({
      path,
      line,
      suspicion: suspicion.trim(),
      settles: typeof settles === "string" ? settles.trim() : "",
      libraries: (Array.isArray(libraries) ? libraries : [])
        .map(parseLibraryRef)
        .filter((ref) => ref !== undefined),
    });
    if (out.length === MAX_SUSPICIONS) break;
  }
  return out;
}

// The claim the check reads, in the wording it was measured on.
export function suspicionClaim(suspicion: Suspicion): string {
  return suspicion.settles === ""
    ? suspicion.suspicion
    : `${suspicion.suspicion}\n\nWhat would settle it: ${suspicion.settles}`;
}

const SEVERITY: Record<FindingCheck["impact"], Severity> = {
  P0: "BLOCKER",
  P1: "CRITICAL",
  P2: "WARNING",
  P3: "SUGGESTION",
};

// Undefined unless the check says it is true, new and worth a comment.
//
// `insufficient` is what keeps it advisory: deriveTier never blocks on that
// class, here or when a re-review recomputes the tier. One reader confirming
// another's doubt is not enough to stop a merge.
export function confirmedSuspicion(
  id: string,
  suspicion: HunterSuspicion,
  check: FindingCheck | undefined,
): Finding | undefined {
  if (check?.holds !== "yes" || !check.from_change || check.impact === "P3") {
    return undefined;
  }
  return {
    id,
    category: 15,
    path: suspicion.path,
    line: suspicion.line,
    severity: SEVERITY[check.impact],
    evidence_class: "insufficient",
    refuter_verdict: "corroborated",
    causal_disposition: "introduced",
    claim: `${suspicion.suspicion} Checked against the code: ${check.reason}`,
    proof_refs: [`${suspicion.path}:${suspicion.line}`],
    hunter: suspicion.hunter,
    tier: "advisory",
    hops_used: 0,
    hop_trail: [],
    dedupe_key: `${suspicion.path}:${suspicion.line}:15`,
    check,
  };
}
