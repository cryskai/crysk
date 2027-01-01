// Grades one incident case: where, if anywhere, a review run put a finding at the known defect site. Pure: the harness reads files and hands parsed objects in.

import { DEFAULT_LINE_WINDOW, normalizePath } from "#compare/compare";
import type { FindingsDocument } from "#review/findings";

export interface IncidentSite {
  path: string;
  start_line: number;
  end_line: number;
}

export type IncidentOutcome =
  | "blocking"
  | "advisory"
  | "refuted"
  | "merged-away"
  | "partial-run"
  | "missed";

export interface IncidentGrade {
  outcome: IncidentOutcome;
  finding_id?: string;
  path?: string;
  line?: number;
}

export function atSite(
  sites: readonly IncidentSite[],
  path: string | undefined,
  line: number | undefined,
  window: number = DEFAULT_LINE_WINDOW,
): boolean {
  if (path === undefined || line === undefined || !Number.isFinite(line))
    return false;
  const wanted = normalizePath(path);
  return sites.some(
    (site) =>
      normalizePath(site.path) === wanted &&
      site.start_line - window <= line &&
      line <= site.end_line + window,
  );
}

// Precedence: blocking > advisory > refuted > merged-away > partial-run > missed.
export function gradeIncident(
  sites: readonly IncidentSite[],
  doc: FindingsDocument,
  window: number = DEFAULT_LINE_WINDOW,
): IncidentGrade {
  return gradeWith(doc, (c) => atSite(sites, c.path, c.line, window));
}

// One candidate the run produced, wherever it ended up: posted, refuted by the
// refuter, or merged into a sibling by dedupe.
export interface IncidentCandidate {
  kind: "posted" | "refuted" | "deduped";
  id?: string;
  path: string;
  line: number;
  claim: string;
  tier?: string;
}

export function candidatesOf(doc: FindingsDocument): IncidentCandidate[] {
  return [
    ...doc.findings.map((f) => ({
      kind: "posted" as const,
      id: f.id,
      path: f.path,
      line: f.line,
      claim: f.claim,
      tier: f.tier,
    })),
    ...(doc.debug?.refuted ?? []).map((r) => ({
      kind: "refuted" as const,
      id: r.id,
      path: r.path,
      line: r.line,
      claim: r.claim,
    })),
    ...(doc.debug?.deduped ?? []).map((d) => ({
      kind: "deduped" as const,
      ...(d.id === undefined ? {} : { id: d.id }),
      path: d.path,
      line: d.line,
      claim: d.claim,
    })),
  ];
}

// The outcome under any notion of "this candidate is the keyed defect": the
// site window above, or a same-defect judge. Precedence is fixed here, in code:
// blocking > advisory > refuted > merged-away > partial-run > missed.
export function gradeWith(
  doc: FindingsDocument,
  matches: (candidate: IncidentCandidate) => boolean,
): IncidentGrade {
  const hits = candidatesOf(doc).filter(matches);
  const pick = (
    outcome: IncidentOutcome,
    test: (c: IncidentCandidate) => boolean,
  ): IncidentGrade | undefined => {
    const c = hits.find(test);
    if (c === undefined) return undefined;
    return {
      outcome,
      ...(c.id === undefined ? {} : { finding_id: c.id }),
      path: c.path,
      line: c.line,
    };
  };
  return (
    pick("blocking", (c) => c.kind === "posted" && c.tier === "blocking") ??
    pick("advisory", (c) => c.kind === "posted" && c.tier !== "blocking") ??
    pick("refuted", (c) => c.kind === "refuted") ??
    pick("merged-away", (c) => c.kind === "deduped") ??
    (doc.run_status === "partial"
      ? { outcome: "partial-run" }
      : { outcome: "missed" })
  );
}
