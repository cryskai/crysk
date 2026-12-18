// The incident eval's case-file parser and hash-fixed split (benchmarks/incident-eval/cases.ts).

import { describe, expect, test } from "bun:test";
import {
  casesDigest,
  IncidentCaseError,
  parseIncidentCases,
  siteHolds,
  splitOf,
} from "../../benchmarks/incident-eval/cases";

const MERGE_A = "a".repeat(40);
const MERGE_B = "0123456789abcdef0123456789abcdef01234567";

function caseOf(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "cal-com-timezone",
    repo: "https://github.com/calcom/cal.com.git",
    pr: 1234,
    merge: MERGE_A,
    sites: [
      {
        path: "packages/lib/date.ts",
        start_line: 10,
        end_line: 24,
        contains: "x",
      },
    ],
    proof: "test",
    stratum: "pre-crysk",
    what: "timezone offset dropped on recurring bookings",
    ...overrides,
  };
}

function fileOf(cases: unknown[], version = "1"): string {
  return JSON.stringify({ version, cases });
}

describe("parseIncidentCases", () => {
  test("a valid file with two cases parses and returns them", () => {
    const second = caseOf({
      id: "app-store-cache",
      pr: 99,
      merge: MERGE_B,
      sites: [
        {
          path: "src/cache/store.ts",
          start_line: 5,
          end_line: 5,
          contains: "x",
        },
        {
          path: "src/cache/keys.ts",
          start_line: 1,
          end_line: 3,
          contains: "x",
        },
      ],
      proof: "adjudicated",
      stratum: "post-crysk",
      what: "cache key ignores tenant",
    });
    const parsed = parseIncidentCases(fileOf([caseOf(), second]));
    expect(parsed.version).toBe("1");
    expect(parsed.cases).toHaveLength(2);
    expect(parsed.cases[0]).toEqual({
      id: "cal-com-timezone",
      repo: "https://github.com/calcom/cal.com.git",
      pr: 1234,
      merge: MERGE_A,
      sites: [
        {
          path: "packages/lib/date.ts",
          start_line: 10,
          end_line: 24,
          contains: "x",
        },
      ],
      proof: "test",
      stratum: "pre-crysk",
      what: "timezone offset dropped on recurring bookings",
    });
    expect(parsed.cases[1]?.sites).toHaveLength(2);
    expect(parsed.cases[1]?.stratum).toBe("post-crysk");
  });

  test("invalid JSON throws IncidentCaseError", () => {
    expect(() => parseIncidentCases("{not json")).toThrow(IncidentCaseError);
  });

  test("a missing version throws", () => {
    expect(() =>
      parseIncidentCases(JSON.stringify({ cases: [caseOf()] })),
    ).toThrow(IncidentCaseError);
  });

  test("an empty cases array throws", () => {
    expect(() => parseIncidentCases(fileOf([]))).toThrow(IncidentCaseError);
  });

  test("a bad id (uppercase) throws", () => {
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ id: "Bad-Id" })])),
    ).toThrow(IncidentCaseError);
  });

  test("duplicate ids throw", () => {
    expect(() => parseIncidentCases(fileOf([caseOf(), caseOf()]))).toThrow(
      IncidentCaseError,
    );
  });

  test("a merge that is not 40 lowercase hex throws", () => {
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ merge: "a".repeat(39) })])),
    ).toThrow(IncidentCaseError);
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ merge: "A".repeat(40) })])),
    ).toThrow(IncidentCaseError);
  });

  test("pr 0 throws", () => {
    expect(() => parseIncidentCases(fileOf([caseOf({ pr: 0 })]))).toThrow(
      IncidentCaseError,
    );
  });

  test("a site path without a slash throws", () => {
    const sites = [
      { path: "date.ts", start_line: 1, end_line: 2, contains: "x" },
    ];
    expect(() => parseIncidentCases(fileOf([caseOf({ sites })]))).toThrow(
      IncidentCaseError,
    );
  });

  test("a site path starting with a slash throws", () => {
    const sites = [
      { path: "/abs/path/date.ts", start_line: 1, end_line: 2, contains: "x" },
    ];
    expect(() => parseIncidentCases(fileOf([caseOf({ sites })]))).toThrow(
      IncidentCaseError,
    );
  });

  test("end_line before start_line throws", () => {
    const sites = [
      { path: "a/b.ts", start_line: 9, end_line: 3, contains: "x" },
    ];
    expect(() => parseIncidentCases(fileOf([caseOf({ sites })]))).toThrow(
      IncidentCaseError,
    );
  });

  test("an unknown proof throws", () => {
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ proof: "guess" })])),
    ).toThrow(IncidentCaseError);
  });

  test("an unknown stratum throws", () => {
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ stratum: "x" })])),
    ).toThrow(IncidentCaseError);
  });
});

describe("head and contains", () => {
  test("a case keeps its head, and a malformed one throws", () => {
    const parsed = parseIncidentCases(fileOf([caseOf({ head: MERGE_B })]));
    expect(parsed.cases[0]?.head).toBe(MERGE_B);
    expect(() =>
      parseIncidentCases(fileOf([caseOf({ head: "abc123" })])),
    ).toThrow(IncidentCaseError);
  });

  test("a site without its defect text throws", () => {
    const sites = [{ path: "a/b.ts", start_line: 1, end_line: 2 }];
    expect(() => parseIncidentCases(fileOf([caseOf({ sites })]))).toThrow(
      /contains required/,
    );
  });

  test("siteHolds reads only the site's own lines", () => {
    const site = {
      path: "a/b.ts",
      start_line: 2,
      end_line: 3,
      contains: "bug",
    };
    expect(siteHolds(site, "one\ntwo\nthe bug\nfour")).toBe(true);
    expect(siteHolds(site, "the bug\ntwo\nthree\nthe bug")).toBe(false);
  });
});

describe("splitOf", () => {
  test("is deterministic and returns only dev or holdout", () => {
    for (let i = 0; i < 200; i++) {
      const id = `case-${i}`;
      expect(splitOf(id)).toBe(splitOf(id));
      expect(["dev", "holdout"]).toContain(splitOf(id));
    }
  });

  test("over case-0..case-199 both values occur and dev is about 75%", () => {
    const splits = Array.from({ length: 200 }, (_, i) => splitOf(`case-${i}`));
    const dev = splits.filter((s) => s === "dev").length;
    expect(dev).toBeGreaterThanOrEqual(120);
    expect(dev).toBeLessThanOrEqual(180);
    expect(splits).toContain("holdout");
  });
});

describe("casesDigest", () => {
  test("returns 16 hex characters and changes when the raw text changes", () => {
    const a = casesDigest(fileOf([caseOf()]));
    const b = casesDigest(fileOf([caseOf({ what: "different" })]));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(b).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
  });
});
