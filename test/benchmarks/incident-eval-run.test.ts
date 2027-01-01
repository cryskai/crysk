import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prTitle } from "../../benchmarks/hunter-exam/run-case";
import {
  type IncidentCase,
  parseReplicates,
  selectCases,
  UsageError,
} from "../../benchmarks/incident-eval/cases";
import { storedRun } from "../../benchmarks/incident-eval/stored";

const CASE: IncidentCase = {
  id: "some-case",
  repo: "https://example.com/a/b.git",
  pr: 1,
  merge: "a".repeat(40),
  sites: [{ path: "a/b.ts", start_line: 1, end_line: 1, contains: "x" }],
  proof: "m6",
  stratum: "pre-crysk",
  what: "x",
};
const PINNED: IncidentCase = { ...CASE, head: "b".repeat(40) };

describe("storedRun", () => {
  async function stateOf(
    files: Record<string, unknown>,
    c: IncidentCase,
  ): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "incident-stored-"));
    try {
      for (const [name, value] of Object.entries(files)) {
        await writeFile(path.join(dir, name), JSON.stringify(value));
      }
      return await storedRun(dir, c);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("no findings is absent, and an unrecorded commit is stale", async () => {
    expect(await stateOf({}, CASE)).toBe("absent");
    expect(await stateOf({ "findings.json": {} }, CASE)).toBe("stale");
  });

  test("a run of the merge stops counting once the case pins a head", async () => {
    const old = {
      "findings.json": {},
      "incident-run.json": { merge: CASE.merge },
    };
    expect(await stateOf(old, CASE)).toBe("current");
    expect(await stateOf(old, PINNED)).toBe("stale");
  });

  test("the recorded head decides, not the merge beside it", async () => {
    const run = {
      "findings.json": {},
      "incident-run.json": { merge: CASE.merge, head: PINNED.head },
    };
    expect(await stateOf(run, PINNED)).toBe("current");
    expect(await stateOf(run, CASE)).toBe("stale");
  });
});

describe("command line values", () => {
  test("replicates must be a positive integer", () => {
    expect(parseReplicates("2")).toBe(2);
    for (const bad of ["0", "-1", "1.5", "two"]) {
      expect(() => parseReplicates(bad)).toThrow(UsageError);
    }
  });

  test("an unknown case id is refused, not silently dropped", () => {
    expect(selectCases([CASE], undefined)).toEqual([CASE]);
    expect(selectCases([CASE], ["some-case"])).toEqual([CASE]);
    expect(() => selectCases([CASE], ["some-csae"])).toThrow(UsageError);
  });
});

describe("prTitle", () => {
  test("takes the first non-empty line after a merge subject", () => {
    expect(prTitle("Merge pull request #12 from a/b\n\nfix the thing\n")).toBe(
      "fix the thing",
    );
  });

  test("returns empty for a merge subject with no body", () => {
    expect(prTitle("Merge pull request #12 from a/b\n")).toBe("");
  });

  test("strips a trailing PR number from a squash subject", () => {
    expect(prTitle("feat(x): add y (#1248)")).toBe("feat(x): add y");
  });

  test("keeps a plain subject and ignores the body", () => {
    expect(prTitle("fix: plain subject\n\nbody")).toBe("fix: plain subject");
  });
});
