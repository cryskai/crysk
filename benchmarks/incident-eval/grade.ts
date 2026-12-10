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
  const hit = (path: string, line: number) => atSite(sites, path, line, window);

  // Rule 1: a blocking-tier finding at the site.
  const blocking = doc.findings.find(
    (f) => f.tier === "blocking" && hit(f.path, f.line),
  );
  if (blocking) {
    return {
      outcome: "blocking",
      finding_id: blocking.id,
      path: blocking.path,
      line: blocking.line,
    };
  }

  // Rule 2: any other finding at the site (advisory, or tier missing).
  const advisory = doc.findings.find(
    (f) => f.tier !== "blocking" && hit(f.path, f.line),
  );
  if (advisory) {
    return {
      outcome: "advisory",
      finding_id: advisory.id,
      path: advisory.path,
      line: advisory.line,
    };
  }

  // Rule 3: refuted and kept only in debug output.
  const refuted = (doc.debug?.refuted ?? []).find((r) => hit(r.path, r.line));
  if (refuted) {
    return {
      outcome: "refuted",
      finding_id: refuted.id,
      path: refuted.path,
      line: refuted.line,
    };
  }

  // Rule 4: merged away by dedupe; a loser may carry no id.
  const deduped = (doc.debug?.deduped ?? []).find((d) => hit(d.path, d.line));
  if (deduped) {
    return {
      outcome: "merged-away",
      ...(deduped.id === undefined ? {} : { finding_id: deduped.id }),
      path: deduped.path,
      line: deduped.line,
    };
  }

  // Rule 5: nothing at the site and the run ended early.
  if (doc.run_status === "partial") return { outcome: "partial-run" };

  // Rule 6: nothing at the site.
  return { outcome: "missed" };
}
