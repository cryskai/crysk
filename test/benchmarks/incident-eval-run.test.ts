import { describe, expect, test } from "bun:test";
import { prTitle } from "../../benchmarks/incident-eval/eval";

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
