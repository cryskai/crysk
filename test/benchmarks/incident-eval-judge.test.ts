import { describe, expect, test } from "bun:test";
import type { FindingsDocument } from "#review/findings";
import { candidatesOf, gradeWith } from "../../benchmarks/incident-eval/grade";
import {
  candidateKey,
  isContextFile,
  JUDGE_SYSTEM,
  judgePrompt,
  parseVerdicts,
} from "../../benchmarks/incident-eval/judge";

function doc(partial: Partial<FindingsDocument>): FindingsDocument {
  return {
    findings: [],
    debug: { refuted: [] },
    run_status: "complete",
    ...partial,
  } as unknown as FindingsDocument;
}

const posted = (id: string, tier: string, line: number) => ({
  id,
  tier,
  path: "a.ts",
  line,
  claim: `claim ${id}`,
});

describe("parseVerdicts", () => {
  test("reads one verdict per claim, sorted", () => {
    const out = parseVerdicts(
      'text {"verdicts":[{"candidate":1,"verdict":"same","reason":"r1"},{"candidate":0,"verdict":"different","reason":"r0"}]} tail',
      2,
    );
    expect(out.map((v) => [v.candidate, v.verdict])).toEqual([
      [0, "different"],
      [1, "same"],
    ]);
  });

  test("a missing verdict is an error, not a silent different", () => {
    expect(() =>
      parseVerdicts('{"verdicts":[{"candidate":0,"verdict":"same"}]}', 2),
    ).toThrow("1 verdicts for 2 claims");
  });

  test("an unknown verdict word does not count", () => {
    expect(() =>
      parseVerdicts('{"verdicts":[{"candidate":0,"verdict":"yes"}]}', 1),
    ).toThrow();
  });

  test("no JSON is an error", () => {
    expect(() => parseVerdicts("I think same", 1)).toThrow("no JSON");
  });
});

describe("judgePrompt", () => {
  test("numbers claims with their location and says when no fix exists", () => {
    const p = judgePrompt("the defect", undefined, [
      { kind: "posted", id: "F001", path: "x.ts", line: 4, claim: "c0" },
      { kind: "refuted", id: "F002", path: "y.ts", line: 9, claim: "c1" },
    ]);
    expect(p).toContain("[0] x.ts:4\nc0");
    expect(p).toContain("[1] y.ts:9\nc1");
    expect(p).toContain("(no fix diff available)");
  });

  test("never tells the judge where the keyed site is", () => {
    expect(JUDGE_SYSTEM).not.toMatch(/window|near|site/i);
  });
});

describe("isContextFile", () => {
  test("drops tests and lockfiles, keeps code and docs", () => {
    expect(isContextFile("src/a.test.ts")).toBe(true);
    expect(isContextFile("pkg/__tests__/a.ts")).toBe(true);
    expect(isContextFile("yarn.lock")).toBe(true);
    expect(isContextFile("src/a.ts")).toBe(false);
    expect(isContextFile("docs/runbook.md")).toBe(false);
  });
});

describe("gradeWith", () => {
  const d = doc({
    findings: [posted("F001", "advisory", 10), posted("F002", "blocking", 90)],
    debug: {
      refuted: [{ id: "F003", path: "b.ts", line: 3, claim: "r" }],
      deduped: [{ id: "F004", path: "c.ts", line: 5, claim: "d" }],
    },
  } as unknown as Partial<FindingsDocument>);

  test("candidatesOf lists posted, refuted and deduped in that order", () => {
    expect(candidatesOf(d).map((c) => `${c.kind}:${c.id}`)).toEqual([
      "posted:F001",
      "posted:F002",
      "refuted:F003",
      "deduped:F004",
    ]);
  });

  test("blocking wins over advisory whatever the order", () => {
    const g = gradeWith(d, (c) => c.id === "F001" || c.id === "F002");
    expect(g).toMatchObject({ outcome: "blocking", finding_id: "F002" });
  });

  test("a refuted or deduped match is reported as such", () => {
    expect(gradeWith(d, (c) => c.id === "F003").outcome).toBe("refuted");
    expect(gradeWith(d, (c) => c.id === "F004").outcome).toBe("merged-away");
  });

  test("no match: partial run when partial, else missed", () => {
    expect(gradeWith(d, () => false).outcome).toBe("missed");
    expect(
      gradeWith(
        doc({ run_status: "partial" } as Partial<FindingsDocument>),
        () => false,
      ).outcome,
    ).toBe("partial-run");
  });

  test("a verdict on one candidate list grades a rebuilt list", () => {
    // gradeWith rebuilds candidates; object identity would match nothing.
    const first = candidatesOf(d);
    const sameKeys = new Set([candidateKey(first[2] as never)]);
    expect(gradeWith(d, (c) => sameKeys.has(candidateKey(c))).outcome).toBe(
      "refuted",
    );
    expect(gradeWith(d, (c) => first.includes(c)).outcome).toBe("missed");
  });
});
