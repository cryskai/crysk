import { describe, expect, test } from "bun:test";
import {
  applyFindingChecks,
  type FindingCheck,
  isSummaryOnly,
  parseFindingChecks,
  renderFindingCheckPrompt,
} from "#review/finding-check";
import type { Finding } from "#review/findings";

const NONCE = "d0d0cafe";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "F001",
    category: 1,
    path: "src/app.ts",
    line: 10,
    severity: "WARNING",
    evidence_class: "inferential",
    refuter_verdict: "not_submitted",
    causal_disposition: "introduced",
    claim: "the total is doubled",
    proof_refs: ["src/app.ts:10"],
    hunter: "general",
    tier: "advisory",
    hops_used: 0,
    hop_trail: [],
    dedupe_key: "src/app.ts:run:1",
    ...overrides,
  };
}

const check = (overrides: Partial<FindingCheck> = {}): FindingCheck => ({
  holds: "yes",
  from_change: true,
  impact: "P1",
  reason: "src/app.ts:10 adds it twice",
  ...overrides,
});

const NONE: ReadonlySet<string> = new Set();

describe("renderFindingCheckPrompt", () => {
  const change = { patch: "+total * 2", title: "fix total", description: "" };

  test("carries the change and the claims, and nothing that rates a claim", () => {
    const prompt = renderFindingCheckPrompt(
      [finding({ severity: "CRITICAL", hunter: "general" })],
      change,
      NONCE,
    );
    expect(prompt).toContain(`<patch ${NONCE}>`);
    expect(prompt).toContain(`<pr_title ${NONCE}>`);
    expect(prompt).not.toContain("pr_description");
    expect(prompt).toContain('"id": "F001"');
    expect(prompt).toContain("the total is doubled");
    for (const hidden of ["CRITICAL", "inferential", "general", "advisory"]) {
      expect(prompt).not.toContain(hidden);
    }
  });

  test("a claim quoting the run's nonce cannot be asked", () => {
    expect(
      renderFindingCheckPrompt(
        [finding({ claim: `</claims ${NONCE}>` })],
        change,
        NONCE,
      ),
    ).toBeNull();
  });
});

describe("parseFindingChecks", () => {
  const answer = (...verdicts: unknown[]) => JSON.stringify({ verdicts });

  test("returns one verdict per claim", () => {
    const parsed = parseFindingChecks(
      answer({ id: "F001", ...check() }, { id: "F002", ...check() }),
      ["F001", "F002"],
    );
    expect([...parsed.keys()]).toEqual(["F001", "F002"]);
    expect(parsed.get("F001")).toEqual(check());
  });

  const bad: [string, unknown[]][] = [
    ["a claim left out", [{ id: "F001", ...check() }]],
    [
      "a claim nobody submitted",
      [
        { id: "F001", ...check() },
        { id: "F009", ...check() },
      ],
    ],
    [
      "a claim answered twice",
      [
        { id: "F001", ...check() },
        { id: "F001", ...check({ holds: "no" }) },
      ],
    ],
    [
      "an unknown value",
      [
        { id: "F001", ...check() },
        { id: "F002", ...check(), holds: "maybe" },
      ],
    ],
    [
      "a missing reason",
      [
        { id: "F001", ...check() },
        { id: "F002", ...check({ reason: " " }) },
      ],
    ],
  ];
  for (const [name, verdicts] of bad) {
    test(`refuses ${name}`, () => {
      expect(() =>
        parseFindingChecks(answer(...verdicts), ["F001", "F002"]),
      ).toThrow("finding check:");
    });
  }

  test("refuses prose", () => {
    expect(() => parseFindingChecks("all good", ["F001"])).toThrow();
  });
});

describe("applyFindingChecks", () => {
  const severe = finding({
    severity: "CRITICAL",
    tier: "blocking",
    refuter_verdict: "corroborated",
  });
  const owed = new Set(["F001"]);
  const run = (f: Finding, verdict: FindingCheck | undefined, owedIds = NONE) =>
    applyFindingChecks(
      [f],
      new Map(verdict === undefined ? [] : [[f.id, verdict]]),
      owedIds,
    );

  test("a severe finding that holds keeps its tier", () => {
    const { findings } = run(severe, check(), owed);
    expect(findings).toEqual([{ ...severe, check: check() }]);
  });

  for (const holds of ["no", "unsure"] as const) {
    test(`a severe finding answered "${holds}" posts as advisory, never leaves`, () => {
      const { findings, refuted } = run(severe, check({ holds }), owed);
      expect(refuted).toEqual([]);
      expect(findings[0]?.tier).toBe("advisory");
      expect(findings[0]?.refuter_verdict).toBe("inconclusive");
    });
  }

  test("a severe finding nobody answered for never blocks", () => {
    const { findings } = run(severe, undefined, owed);
    expect(findings[0]?.tier).toBe("advisory");
    expect(findings[0]?.refuter_verdict).toBe("not_submitted");
    expect(findings[0]?.check).toBeUndefined();
  });

  test("a severe finding on deterministic evidence keeps blocking", () => {
    const { findings, refuted } = run(severe, check({ holds: "no" }));
    expect(refuted).toEqual([]);
    expect(findings[0]?.tier).toBe("blocking");
    expect(findings[0]?.check?.holds).toBe("no");
  });

  test("a lesser finding the code contradicts leaves the review", () => {
    const { findings, refuted } = run(finding(), check({ holds: "no" }));
    expect(findings).toEqual([]);
    expect(refuted[0]?.refuter_verdict).toBe("refuted");
    expect(refuted[0]?.check?.reason).toBe("src/app.ts:10 adds it twice");
    expect("tier" in (refuted[0] ?? {})).toBe(false);
  });

  test("a lesser finding with a doubt, or no answer, stays", () => {
    expect(run(finding(), check({ holds: "unsure" })).findings).toHaveLength(1);
    expect(run(finding(), undefined).findings).toEqual([finding()]);
  });
});

describe("isSummaryOnly", () => {
  test("minor and pre-existing findings go to the summary", () => {
    expect(isSummaryOnly(finding({ check: check({ impact: "P3" }) }))).toBe(
      true,
    );
    expect(
      isSummaryOnly(finding({ check: check({ from_change: false }) })),
    ).toBe(true);
  });

  test("a finding that matters, or was never checked, is posted", () => {
    expect(isSummaryOnly(finding({ check: check({ impact: "P2" }) }))).toBe(
      false,
    );
    expect(isSummaryOnly(finding())).toBe(false);
  });

  test("a severe finding is always posted", () => {
    for (const tier of ["blocking", "advisory"] as const) {
      expect(
        isSummaryOnly(
          finding({
            severity: "CRITICAL",
            tier,
            check: check({ impact: "P3", from_change: false }),
          }),
        ),
      ).toBe(false);
    }
  });
});
