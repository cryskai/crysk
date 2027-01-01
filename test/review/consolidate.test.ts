import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { BoundaryNonceError } from "#review/boundary";
import {
  applyPlan,
  consolidationPrompt,
  enforcePlanInvariants,
  isConsolidationSplit,
  type MergedDraft,
  type PlanEntry,
  validatePlan,
} from "#review/consolidate";
import type { Finding } from "#review/findings";
import { parseAgentSource } from "#review/prompt-set";

function baseFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "F001",
    category: 1,
    path: "src/review/consolidate.ts",
    line: 42,
    severity: "BLOCKER",
    evidence_class: "deterministic",
    refuter_verdict: "not_submitted",
    causal_disposition: "introduced",
    claim: "stale derived state after mutation",
    proof_refs: ["diff-hunk#1"],
    hunter: "reliability",
    tier: "blocking",
    hops_used: 1,
    hop_trail: [],
    dedupe_key: "consolidate.ts:apply:1",
    ...overrides,
  };
}

const PROMPT_PATH = path.join(
  import.meta.dir,
  "..",
  "..",
  "prompts",
  "consolidate.md",
);

// The body is the prompt the consolidation replay measured, with one rule
// reworded on 2026-11-16: "Never judge whether a claim is correct, likely or
// important" contradicted step 2, which deletes an aside that names no
// distinct defect. The reworded rule was replayed on one stored review, twice
// before and twice after; it has no measurement of its own beyond that.
test("the consolidator prompt body is pinned, byte for byte", async () => {
  const parsed = parseAgentSource(await Bun.file(PROMPT_PATH).text());
  const sha = createHash("sha256").update(parsed.body).digest("hex");
  expect(sha).toBe(
    "2e6e600316313f9d40de2199675e31916c2e0b68ee2cb5d088890f9b9697ff04",
  );
  expect(parsed.model).toBe("sonnet");
  expect(parsed.effort).toBe("high");
});

test("validatePlan accepts a plan covering every id and normalises split to a boolean", () => {
  const plan = validatePlan(
    {
      findings: [
        { primary: "F001", sources: ["F001"], claim: "one defect" },
        { primary: "F002", sources: ["F002"], split: true, claim: "aside" },
      ],
    },
    ["F001", "F002"],
    new Set(),
  );
  expect(plan.map((e) => e.split)).toEqual([false, true]);
});

test("validatePlan throws when an input id is dropped", () => {
  expect(() =>
    validatePlan(
      { findings: [{ primary: "F001", sources: ["F001"], claim: "x" }] },
      ["F001", "F002"],
      new Set(),
    ),
  ).toThrow("dropped F002");
});

test("validatePlan rejects an unknown primary", () => {
  expect(() =>
    validatePlan(
      { findings: [{ primary: "F999", sources: ["F999"], claim: "x" }] },
      ["F001"],
      new Set(),
    ),
  ).toThrow("unknown primary F999");
});

test("validatePlan rejects a primary missing from its sources", () => {
  expect(() =>
    validatePlan(
      { findings: [{ primary: "F001", sources: ["F002"], claim: "x" }] },
      ["F001", "F002"],
      new Set(),
    ),
  ).toThrow("F001: primary missing from sources");
});

test("validatePlan rejects an empty claim", () => {
  expect(() =>
    validatePlan(
      { findings: [{ primary: "F001", sources: ["F001"], claim: "   " }] },
      ["F001"],
      new Set(),
    ),
  ).toThrow("F001: empty claim");
});

test("validatePlan rejects an unknown source", () => {
  expect(() =>
    validatePlan(
      {
        findings: [{ primary: "F001", sources: ["F001", "F404"], claim: "x" }],
      },
      ["F001"],
      new Set(),
    ),
  ).toThrow("unknown source F404");
});

test("applyPlan merge keeps the primary's location, tier and verdict and pools proof refs in sources order", () => {
  const findings = [
    baseFinding({
      id: "F001",
      severity: "WARNING",
      tier: "advisory",
      refuter_verdict: "not_submitted",
      proof_refs: ["diff-hunk#1", "diff-hunk#2"],
    }),
    baseFinding({
      id: "F002",
      severity: "BLOCKER",
      tier: "blocking",
      refuter_verdict: "corroborated",
      path: "src/review/boundary.ts",
      line: 7,
      proof_refs: ["diff-hunk#2", "diff-hunk#3"],
    }),
  ];
  const plan: PlanEntry[] = [
    {
      primary: "F002",
      sources: ["F001", "F002"],
      split: false,
      claim: "merged claim",
    },
  ];
  const [out] = applyPlan(findings, plan, []);
  expect(out).toEqual({
    ...(findings[1] as Finding),
    claim: "merged claim",
    proof_refs: ["diff-hunk#1", "diff-hunk#2", "diff-hunk#3"],
  });
});

test("applyPlan split posts advisory, not_submitted, with the primary's location", () => {
  const primary = baseFinding({
    id: "F001",
    path: "src/a.ts",
    line: 10,
    proof_refs: ["diff-hunk#9"],
  });
  const plan: PlanEntry[] = [
    { primary: "F001", sources: ["F001"], claim: "main defect" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside one" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside two" },
  ];
  const out = applyPlan([primary], plan, []);
  const splits = out.slice(1);
  expect(splits.map((f) => f.id)).toEqual(["F001s1", "F001s2"]);
  // The re-review gate fails closed on a split (rereview/state.ts), so the
  // helper must recognise exactly the ids applyPlan writes, and no primary.
  expect(out.map((f) => isConsolidationSplit(f.id))).toEqual([
    false,
    true,
    true,
  ]);
  for (const f of splits) {
    expect(f.tier).toBe("advisory");
    expect(f.refuter_verdict).toBe("not_submitted");
    expect(f.path).toBe("src/a.ts");
    expect(f.line).toBe(10);
    expect(f.proof_refs).toEqual(["diff-hunk#9"]);
  }
});

test("applyPlan never raises the blocking count for a merge and split over a BLOCKER primary", () => {
  const findings = [
    baseFinding({ id: "F001", severity: "BLOCKER", tier: "blocking" }),
    baseFinding({
      id: "F002",
      severity: "WARNING",
      tier: "advisory",
      refuter_verdict: "not_submitted",
    }),
  ];
  const plan: PlanEntry[] = [
    { primary: "F001", sources: ["F001", "F002"], claim: "merged" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
  ];
  const blockingBefore = findings.filter((f) => f.tier === "blocking").length;
  const out = applyPlan(findings, plan, [] as MergedDraft[]);
  const blockingAfter = out.filter((f) => f.tier === "blocking").length;
  expect(blockingAfter).toBeLessThanOrEqual(blockingBefore);
});

test("consolidationPrompt wraps the input JSON in the nonce boundary with exactly the consolidator's keys", () => {
  const findings = [
    baseFinding({ id: "F001" }),
    baseFinding({ id: "F002", hunter: "resilience", line: 99 }),
  ];
  const prompt = consolidationPrompt(findings, "abcd1234");
  const prefix = "Findings:\n<findings abcd1234>\n";
  const suffix = "\n</findings abcd1234>";
  expect(prompt.startsWith(prefix)).toBe(true);
  expect(prompt.endsWith(suffix)).toBe(true);
  const parsed = JSON.parse(
    prompt.slice(prefix.length, prompt.length - suffix.length),
  ) as Record<string, unknown>[];
  expect(parsed.length).toBe(2);
  for (const obj of parsed) {
    expect(Object.keys(obj).sort()).toEqual(
      ["claim", "hunter", "id", "line", "path", "severity"].sort(),
    );
  }
});

test("consolidationPrompt throws BoundaryNonceError when a claim carries the nonce", () => {
  const findings = [
    baseFinding({ claim: "a claim that mentions abcd1234 by accident" }),
  ];
  expect(() => consolidationPrompt(findings, "abcd1234")).toThrow(
    BoundaryNonceError,
  );
});

// enforcePlanInvariants: the engine-side guard finish() runs between
// validatePlan and applyPlan, where tiers are known.
const blockingF = (id: string) =>
  baseFinding({ id, tier: "blocking", claim: `blocking ${id}` });
const advisoryF = (id: string) =>
  baseFinding({
    id,
    severity: "WARNING",
    tier: "advisory",
    claim: `advisory ${id}`,
  });

test("enforcePlanInvariants rule 1: a WARNING primary absorbing a blocking source hands it the lead", () => {
  const findings = [advisoryF("F001"), blockingF("F002")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [{ primary: "F001", sources: ["F001", "F002"], split: false, claim: "m" }],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F002", sources: ["F002", "F001"], split: false, claim: "m" },
  ]);
  expect(stats.repairs).toBe(1);
});

test("enforcePlanInvariants rule 1: a blocking source that owes no check leads over one that does", () => {
  const findings = [blockingF("F001"), blockingF("F002")];
  const plan = [
    { primary: "F001", sources: ["F001", "F002"], split: false, claim: "m" },
  ];
  const [entry] = enforcePlanInvariants(
    plan,
    findings,
    undefined,
    new Set(["F001"]),
  );
  expect(entry?.primary).toBe("F002");
  // Both owe one, or neither does: the plan's own lead stands.
  for (const awaiting of [new Set(["F001", "F002"]), new Set<string>()]) {
    expect(
      enforcePlanInvariants(plan, findings, undefined, awaiting)[0]?.primary,
    ).toBe("F001");
  }
});

test("enforcePlanInvariants rule 2: an entry repeating a primary but carrying its own source is led by that source", () => {
  // The second entry names F001 again but brings F003, which no other entry
  // carries: it describes F003's defect under the wrong primary. Folding it
  // would discard its claim, so F003 leads it.
  const findings = [blockingF("F001"), advisoryF("F002"), advisoryF("F003")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      {
        primary: "F001",
        sources: ["F001", "F002"],
        split: false,
        claim: "one",
      },
      {
        primary: "F001",
        sources: ["F001", "F003"],
        split: false,
        claim: "two",
      },
      { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
    ],
    findings,
    stats,
  );
  expect(out).toEqual([
    {
      primary: "F001",
      sources: ["F001", "F002"],
      split: false,
      claim: "one",
    },
    { primary: "F003", sources: ["F003"], split: false, claim: "two" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
  ]);
  expect(stats.repairs).toBe(1);
});

test("enforcePlanInvariants rule 2: an entry repeating a primary with nothing of its own folds into the first", () => {
  const findings = [blockingF("F001"), advisoryF("F002")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      {
        primary: "F001",
        sources: ["F001", "F002"],
        split: false,
        claim: "one",
      },
      {
        primary: "F001",
        sources: ["F001", "F002"],
        split: false,
        claim: "two",
      },
    ],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F001", sources: ["F001", "F002"], split: false, claim: "one" },
  ]);
  // One home per source drops the repeated F002, then the fold: two repairs.
  expect(stats.repairs).toBe(2);
});

// Martian 50 follow-up, 2026-11-22, cal-7232: two entries led by blocking F003,
// the second describing F004's defect (the immediate delete keeps the row)
// while F004 also had its own aside. Rule 2 folded the second entry and its
// claim was posted nowhere.
test("enforcePlanInvariants rule 2: a second entry under a taken primary keeps its claim when it carries a finding with only an aside", () => {
  const findings = [blockingF("F001"), blockingF("F003"), advisoryF("F004")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      {
        primary: "F003",
        sources: ["F001", "F003"],
        split: false,
        claim: "cron loop",
      },
      {
        primary: "F003",
        sources: ["F001", "F003", "F004"],
        split: false,
        claim: "immediate delete keeps the row",
      },
      {
        primary: "F004",
        sources: ["F004"],
        split: true,
        claim: "no retry marker",
      },
    ],
    findings,
    stats,
  );
  expect(out).toContainEqual({
    primary: "F004",
    sources: ["F004"],
    split: false,
    claim: "immediate delete keeps the row",
  });
  expect(out.filter((e) => !e.split && e.primary === "F003")).toHaveLength(1);
});

// A model plan can list one finding as a source of two entries: its own, and
// another defect's (Martian 50, 2026-11-22, cal-8330: F001 blocking in its own
// entry and again in F003's). Rule 1 then promoted F003's entry to F001 and
// Rule 2 folded it into F001's entry, so F003's distinct defect and its claim
// were posted nowhere. A source has one home: the entry it leads.
test("enforcePlanInvariants: a source listed in another defect's entry stays in its own, and both defects post", () => {
  const findings = [blockingF("F001"), advisoryF("F003")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      { primary: "F001", sources: ["F001"], split: false, claim: "gate" },
      {
        primary: "F003",
        sources: ["F003", "F001"],
        split: false,
        claim: "end bound",
      },
    ],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F001", sources: ["F001"], split: false, claim: "gate" },
    { primary: "F003", sources: ["F003"], split: false, claim: "end bound" },
  ]);
  expect(stats.repairs).toBe(1);
});

test("enforcePlanInvariants: a source two entries share but neither leads stays in the first", () => {
  const findings = [advisoryF("F001"), advisoryF("F002"), advisoryF("F003")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      { primary: "F001", sources: ["F001", "F003"], split: false, claim: "a" },
      { primary: "F002", sources: ["F002", "F003"], split: false, claim: "b" },
    ],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F001", sources: ["F001", "F003"], split: false, claim: "a" },
    { primary: "F002", sources: ["F002"], split: false, claim: "b" },
  ]);
  expect(stats.repairs).toBe(1);
});

test("enforcePlanInvariants rule 3: a blocking finding carried only by a split is appended", () => {
  const findings = [blockingF("F001"), advisoryF("F002")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      { primary: "F002", sources: ["F002"], split: false, claim: "w" },
      { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
    ],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F002", sources: ["F002"], split: false, claim: "w" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
    {
      primary: "F001",
      sources: ["F001"],
      split: false,
      claim: "blocking F001",
    },
  ]);
  expect(stats.repairs).toBe(1);
});

test("enforcePlanInvariants: a plan that keeps every rule comes back deep-equal, 0 repairs", () => {
  const findings = [blockingF("F001"), advisoryF("F002"), advisoryF("F003")];
  const plan: PlanEntry[] = [
    { primary: "F001", sources: ["F001", "F002"], split: false, claim: "m" },
    { primary: "F001", sources: ["F001"], split: true, claim: "aside" },
    { primary: "F003", sources: ["F003"], split: false, claim: "c" },
  ];
  const stats = { repairs: -1 };
  expect(enforcePlanInvariants(plan, findings, stats)).toEqual(plan);
  expect(stats.repairs).toBe(0);
});

test("rule 0: a merge's sources are reordered primary-first", () => {
  const findings = [advisoryF("F001"), advisoryF("F002")];
  const stats = { repairs: -1 };
  const out = enforcePlanInvariants(
    [{ primary: "F002", sources: ["F001", "F002"], split: false, claim: "x" }],
    findings,
    stats,
  );
  expect(out).toEqual([
    { primary: "F002", sources: ["F002", "F001"], split: false, claim: "x" },
  ]);
  expect(stats.repairs).toBe(0);
});

test("rule 4: a finding named only in a split's sources gets its own entry", () => {
  const findings = [advisoryF("F001"), advisoryF("F002")];
  const stats = { repairs: 0 };
  const out = enforcePlanInvariants(
    [
      { primary: "F001", sources: ["F001"], split: false, claim: "a" },
      { primary: "F001", sources: ["F001", "F002"], split: true, claim: "b" },
    ],
    findings,
    stats,
  );
  expect(out).toContainEqual({
    primary: "F002",
    sources: ["F002"],
    split: false,
    claim: "advisory F002",
  });
  expect(stats.repairs).toBe(1);
});

test("applyPlan over the repaired plan posts every input finding", () => {
  const findings = [advisoryF("F001"), advisoryF("F002")];
  const repaired = enforcePlanInvariants(
    [
      { primary: "F001", sources: ["F001"], split: false, claim: "a" },
      { primary: "F001", sources: ["F001", "F002"], split: true, claim: "b" },
    ],
    findings,
  );
  const out = applyPlan(findings, repaired, []);
  expect(out.map((f) => f.id)).toContain("F002");
});

test("isConsolidationSplit names split ids only, never a survivor id", () => {
  for (const id of ["F001s1", "F012s3", "F1000s12"]) {
    expect(isConsolidationSplit(id)).toBe(true);
  }
  for (const id of ["F001", "F1000", "F001s", "s1", "REL-1", "F001x1"]) {
    expect(isConsolidationSplit(id)).toBe(false);
  }
});
