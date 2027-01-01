import { describe, expect, test } from "bun:test";
import type { FindingsDocument } from "#review/findings";
import {
  atSite,
  gradeIncident,
  type IncidentSite,
} from "../../benchmarks/incident-eval/grade";

const SITE: IncidentSite = { path: "src/a.ts", start_line: 100, end_line: 110 };
const SITES: IncidentSite[] = [SITE];

function doc(partial: Record<string, unknown>): FindingsDocument {
  return {
    run_status: "complete",
    findings: [],
    debug: { refuted: [] },
    ...partial,
  } as unknown as FindingsDocument;
}

function finding(id: string, path: string, line: number, tier: string) {
  return { id, path, line, tier };
}

describe("gradeIncident", () => {
  test("blocking finding at the site is graded blocking with its id", () => {
    const g = gradeIncident(
      SITES,
      doc({ findings: [finding("F1", "src/a.ts", 105, "blocking")] }),
    );
    expect(g).toEqual({
      outcome: "blocking",
      finding_id: "F1",
      path: "src/a.ts",
      line: 105,
    });
  });

  test("advisory finding at the site is graded advisory", () => {
    const g = gradeIncident(
      SITES,
      doc({ findings: [finding("F2", "src/a.ts", 105, "advisory")] }),
    );
    expect(g.outcome).toBe("advisory");
    expect(g.finding_id).toBe("F2");
  });

  test("blocking at the site beats advisory at the site", () => {
    const g = gradeIncident(
      SITES,
      doc({
        findings: [
          finding("F-adv", "src/a.ts", 104, "advisory"),
          finding("F-blk", "src/a.ts", 106, "blocking"),
        ],
      }),
    );
    expect(g.outcome).toBe("blocking");
    expect(g.finding_id).toBe("F-blk");
  });

  test("a finding at start_line - 25 matches and start_line - 26 is missed", () => {
    const hit = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "src/a.ts", 75, "blocking")] }),
    );
    expect(hit.outcome).toBe("blocking");
    const miss = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "src/a.ts", 74, "blocking")] }),
    );
    expect(miss.outcome).toBe("missed");
  });

  test("a finding at end_line + 25 matches and end_line + 26 does not", () => {
    const hit = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "src/a.ts", 135, "blocking")] }),
    );
    expect(hit.outcome).toBe("blocking");
    const miss = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "src/a.ts", 136, "blocking")] }),
    );
    expect(miss.outcome).toBe("missed");
  });

  test("same line in a different path is missed", () => {
    const g = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "src/b.ts", 105, "blocking")] }),
    );
    expect(g.outcome).toBe("missed");
  });

  test("a path with a leading ./ matches the site path without it", () => {
    const g = gradeIncident(
      SITES,
      doc({ findings: [finding("F", "./src/a.ts", 105, "blocking")] }),
    );
    expect(g.outcome).toBe("blocking");
  });

  test("only a refuted entry at the site is graded refuted", () => {
    const g = gradeIncident(
      SITES,
      doc({ debug: { refuted: [finding("R1", "src/a.ts", 102, "refuted")] } }),
    );
    expect(g).toEqual({
      outcome: "refuted",
      finding_id: "R1",
      path: "src/a.ts",
      line: 102,
    });
  });

  test("only a deduped entry at the site is graded merged-away", () => {
    const g = gradeIncident(
      SITES,
      doc({
        debug: {
          refuted: [],
          deduped: [{ path: "src/a.ts", line: 108, merged_into: "F9" }],
        },
      }),
    );
    expect(g.outcome).toBe("merged-away");
    expect(g.path).toBe("src/a.ts");
    expect(g.line).toBe(108);
    expect("finding_id" in g).toBe(false);
  });

  test("debug.deduped absent does not crash and is missed", () => {
    const g = gradeIncident(SITES, doc({ debug: { refuted: [] } }));
    expect(g.outcome).toBe("missed");
  });

  test("nothing at the site and run_status partial is partial-run", () => {
    const g = gradeIncident(
      SITES,
      doc({ run_status: "partial", findings: [] }),
    );
    expect(g.outcome).toBe("partial-run");
  });

  test("partial run with a blocking finding at the site is blocking", () => {
    const g = gradeIncident(
      SITES,
      doc({
        run_status: "partial",
        findings: [finding("F1", "src/a.ts", 100, "blocking")],
      }),
    );
    expect(g.outcome).toBe("blocking");
  });

  test("a finding near the second site matches", () => {
    const sites: IncidentSite[] = [
      SITE,
      { path: "src/c.ts", start_line: 500, end_line: 520 },
    ];
    const g = gradeIncident(
      sites,
      doc({ findings: [finding("F", "src/c.ts", 480, "blocking")] }),
    );
    expect(g.outcome).toBe("blocking");
  });
});

describe("atSite", () => {
  test("undefined line is never at a site", () => {
    expect(atSite(SITES, "src/a.ts", undefined)).toBe(false);
  });
});
