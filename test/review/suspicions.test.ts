import { describe, expect, test } from "bun:test";
import { deriveTier } from "#review/findings";
import {
  confirmedSuspicion,
  MAX_SUSPICIONS,
  parseSuspicions,
} from "#review/suspicions";

const good = {
  path: "src/a.ts",
  line: 3,
  suspicion: "it may loop",
  settles: "the callee",
  libraries: [],
};

describe("parseSuspicions", () => {
  test("drops what it cannot use and keeps the rest", () => {
    expect(
      parseSuspicions([
        good,
        null,
        { ...good, line: 0 },
        { ...good, path: 7 },
        { ...good, suspicion: " " },
        { path: "src/b.ts", line: 1, suspicion: "bare" },
      ]),
    ).toEqual([
      good,
      {
        path: "src/b.ts",
        line: 1,
        suspicion: "bare",
        settles: "",
        libraries: [],
      },
    ]);
    expect(parseSuspicions(undefined)).toEqual([]);
  });

  test("keeps the suspicion when a library reference is unusable", () => {
    const npm = { ecosystem: "npm", name: "swr", version: "2.1.5" };
    const [parsed] = parseSuspicions([
      { ...good, libraries: [npm, { ...npm, version: "^2.1.5" }, "swr"] },
    ]);
    expect(parsed?.libraries).toEqual([npm] as never);
  });

  test("is capped", () => {
    expect(parseSuspicions(Array(40).fill(good))).toHaveLength(MAX_SUSPICIONS);
  });
});

test("a confirmed suspicion never blocks, even when a re-review recomputes its tier", () => {
  const finding = confirmedSuspicion(
    "F009",
    { ...good, libraries: [], hunter: "general" as never },
    { holds: "yes", from_change: true, impact: "P0", reason: "it does" },
  );
  expect(finding?.severity).toBe("BLOCKER");
  expect(finding && deriveTier(finding)).toBe("advisory");
});
