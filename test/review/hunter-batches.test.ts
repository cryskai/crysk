// exp/single-hunter T9 (odd/tasks/single-hunter-experiment.md S7, lever #3):
// with `hunterBatchLines` set (CRYSK_HUNTER_BATCH_LINES), a diff above N changed
// lines runs each hunter once per group of files of <= N lines. Unset, 0, or a
// diff at or below N, the run is byte-identical to today. Driven through
// runPipeline with a recording StepRunner, never the internals.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelsConfig } from "#model/model-name";
import type { DraftFinding, HunterDraft } from "#review/drafts";
import { type PipelineInput, runPipeline } from "#review/pipeline";
import { type ReviewSpec, validateReviewSpec } from "#review/spec";
import type { StepResult, StepRunner, StepSpec } from "#review/step-runner";
import type { SessionUsage } from "../../src/usage";

const NONCE = "nonce-t9-fixed";

interface FileChange {
  path: string;
  // Added lines; `removedDashes` adds that many removed lines whose content
  // starts with "-- " (rendered "--- " inside a hunk), which must still count.
  added: number;
  removedDashes?: number;
}

function fileRecord(change: FileChange): string {
  const removed = change.removedDashes ?? 0;
  const lines = [
    `diff --git a/${change.path} b/${change.path}`,
    `--- a/${change.path}`,
    `+++ b/${change.path}`,
    `@@ -1,${removed} +1,${change.added} @@`,
  ];
  for (let i = 0; i < removed; i++) lines.push(`--- sql comment ${i}`);
  for (let i = 0; i < change.added; i++) lines.push(`+const v${i} = ${i};`);
  return `${lines.join("\n")}\n`;
}

function patchOf(changes: FileChange[]): string {
  return changes.map(fileRecord).join("");
}

function usage(tokens: number): SessionUsage {
  return {
    wall_ms: tokens * 10,
    tokens_in: tokens,
    tokens_out: 1,
    tokens_total: tokens + 1,
  };
}

function draft(overrides: Partial<DraftFinding> = {}): DraftFinding {
  return {
    id: "REL-1",
    category: 1,
    path: "src/a.ts",
    line: 3,
    symbol: "run",
    severity: "WARNING",
    evidence_class: "deterministic",
    causal_disposition: "introduced",
    claim:
      "the width value is scaled by the device pixel ratio twice along the " +
      "cached branch, so the rendered element ends up at double its intended " +
      "size on retina displays",
    proof_refs: ["src/a.ts:3"],
    hunter: "reliability",
    hops_used: 0,
    hop_trail: [],
    dedupe_key: "src/a.ts:run:1",
    ...overrides,
  };
}

type Answer = (spec: StepSpec) => StepResult | Promise<StepResult>;

class RecordingRunner implements StepRunner {
  readonly specs: StepSpec[] = [];
  constructor(private readonly answers: Record<string, Answer> = {}) {}
  async run(spec: StepSpec): Promise<StepResult> {
    this.specs.push(spec);
    const answer = this.answers[spec.name];
    if (answer !== undefined) return answer(spec);
    return ok(spec, { findings: [] }, 10);
  }
}

function ok(spec: StepSpec, output: HunterDraft, tokens: number): StepResult {
  return {
    name: spec.name,
    status: "ok",
    output,
    usage: usage(tokens),
    attempts: 1,
    stderrTail: "",
    resultText: "",
  };
}

async function run(options: {
  changes: FileChange[];
  batchLines?: number;
  hunters?: string[];
  models?: ModelsConfig;
  answers?: Record<string, Answer>;
}) {
  const tmp = await mkdtemp(path.join(tmpdir(), "crysk-hunter-batches-"));
  const runDir = path.join(tmp, "run");
  const agentsDir = path.join(tmp, "agents");
  const worktree = path.join(tmp, "worktree");
  await mkdir(runDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(worktree, { recursive: true });
  const hunters = options.hunters ?? ["reliability"];
  for (const key of hunters) {
    await Bun.write(
      path.join(agentsDir, `${key}.md`),
      `---\nname: ${key}\nmodel: sonnet\ntools: [Read, Grep]\n---\nYou are the ${key} hunter.`,
    );
  }
  const patch = patchOf(options.changes);
  const diffPath = path.join(runDir, "diff.patch");
  await Bun.write(diffPath, patch);
  await Bun.write(path.join(runDir, "gotchas.json"), "[]");
  await Bun.write(path.join(runDir, "mcp.json"), "{}");
  const spec: ReviewSpec = {
    agents: hunters.map((key) => ({
      key,
      file: `${key}.md`,
      role: "hunter" as const,
    })),
    ...(options.batchLines === undefined
      ? {}
      : { hunterBatchLines: options.batchLines }),
  };
  const input: PipelineInput = {
    pr: 7,
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "2222222222222222222222222222222222222222",
    worktree,
    diffPath,
    gotchasPath: path.join(runDir, "gotchas.json"),
    agentsDir,
    runDir,
    outPath: path.join(runDir, "findings.json"),
    mcpConfigPath: path.join(runDir, "mcp.json"),
    hopBudget: 2,
    parityTriggerPaths: [],
    suspicionPriors: [],
    boundaryNonce: NONCE,
    spec,
    ...(options.models === undefined ? {} : { models: options.models }),
  };
  const runner = new RecordingRunner(options.answers);
  try {
    const result = await runPipeline(input, { runner });
    const pipeline = JSON.parse(
      await Bun.file(path.join(runDir, "pipeline.json")).text(),
    ) as Record<string, unknown> & { steps: Array<{ name: string }> };
    const stepsDir = path.join(runDir, "steps");
    const systemFiles: Record<string, string> = {};
    for (const name of (await readdir(stepsDir)).sort()) {
      if (name.endsWith(".system.md")) {
        systemFiles[name] = await Bun.file(path.join(stepsDir, name)).text();
      }
    }
    return { result, pipeline, specs: runner.specs, systemFiles, patch };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function hunterSpecs(specs: StepSpec[]): StepSpec[] {
  return specs.filter((s) => s.name.startsWith("hunter-"));
}

// x: 6 changed lines; y: 4, one of them a removed "--- " line. Total 10.
const SMALL: FileChange[] = [
  { path: "src/x.ts", added: 6 },
  { path: "src/y.ts", added: 3, removedDashes: 1 },
];

// a 400 + b 500 = 900; c 300 would make 1200 > 1000 → new group; d 1500 is
// larger than N, alone; e 50 starts the last group. Total 2750.
const LARGE: FileChange[] = [
  { path: "src/a.ts", added: 400 },
  { path: "src/b.ts", added: 500 },
  { path: "src/c.ts", added: 300 },
  { path: "src/d.ts", added: 1500 },
  { path: "src/e.ts", added: 49, removedDashes: 1 },
];
const LARGE_GROUPS = [
  ["src/a.ts", "src/b.ts"],
  ["src/c.ts"],
  ["src/d.ts"],
  ["src/e.ts"],
];

function headerPaths(prompt: string): string[] {
  return [...prompt.matchAll(/^diff --git a\/(\S+) b\//gm)].map(
    (m) => m[1] as string,
  );
}

describe("CRYSK_HUNTER_BATCH_LINES inert paths", () => {
  test("unset, 0 and a diff at exactly N give today's steps, prompts and system files", async () => {
    const today = await run({
      changes: SMALL,
      hunters: ["reliability", "logic"],
    });
    for (const batchLines of [0, 10, 5000]) {
      const same = await run({
        changes: SMALL,
        hunters: ["reliability", "logic"],
        batchLines,
      });
      expect(hunterSpecs(same.specs).map((s) => s.name)).toEqual([
        "hunter-reliability",
        "hunter-logic",
      ]);
      expect(hunterSpecs(same.specs).map((s) => s.prompt)).toEqual(
        hunterSpecs(today.specs).map((s) => s.prompt),
      );
      expect(same.systemFiles).toEqual(today.systemFiles);
      expect(same.pipeline).not.toHaveProperty("hunter_batches");
      expect(same.pipeline.steps.map((s) => s.name)).toEqual(
        today.pipeline.steps.map((s) => s.name),
      );
    }
    expect(today.pipeline).not.toHaveProperty("hunter_batches");
    expect(hunterSpecs(today.specs)[0]?.prompt).not.toContain(
      "This change is reviewed in",
    );
  });

  test("one line above N fires, and the removed '--- ' line is counted", async () => {
    const fired = await run({ changes: SMALL, batchLines: 9 });
    expect(hunterSpecs(fired.specs).map((s) => s.name)).toEqual([
      "hunter-reliability-b1",
      "hunter-reliability-b2",
    ]);
    expect(fired.pipeline.hunter_batches).toEqual({
      max_lines: 9,
      groups: [["src/x.ts"], ["src/y.ts"]],
    });
  });

  test("a diff above N that is one file gives one group: today's single step", async () => {
    const today = await run({ changes: [{ path: "src/big.ts", added: 50 }] });
    const one = await run({
      changes: [{ path: "src/big.ts", added: 50 }],
      batchLines: 10,
    });
    expect(hunterSpecs(one.specs).map((s) => s.name)).toEqual([
      "hunter-reliability",
    ]);
    expect(hunterSpecs(one.specs)[0]?.prompt).toBe(
      hunterSpecs(today.specs)[0]?.prompt,
    );
    expect(one.pipeline).not.toHaveProperty("hunter_batches");
  });
});

describe("CRYSK_HUNTER_BATCH_LINES above N", () => {
  test("K steps per hunter, each prompt holding only its group and the parts line", async () => {
    const { specs, pipeline, systemFiles, patch } = await run({
      changes: LARGE,
      hunters: ["reliability", "logic"],
      batchLines: 1000,
    });
    const names = hunterSpecs(specs).map((s) => s.name);
    expect(names.sort()).toEqual(
      [
        "hunter-logic-b1",
        "hunter-logic-b2",
        "hunter-logic-b3",
        "hunter-logic-b4",
        "hunter-reliability-b1",
        "hunter-reliability-b2",
        "hunter-reliability-b3",
        "hunter-reliability-b4",
      ].sort(),
    );
    const allPaths = LARGE.map((c) => c.path);
    for (const key of ["reliability", "logic"]) {
      const seen: string[] = [];
      let rebuilt = "";
      for (const [index, group] of LARGE_GROUPS.entries()) {
        const step = specs.find(
          (s) => s.name === `hunter-${key}-b${index + 1}`,
        );
        if (step === undefined) throw new Error("missing batch step");
        expect(headerPaths(step.prompt)).toEqual(group);
        seen.push(...headerPaths(step.prompt));
        const others = allPaths.filter((p) => !group.includes(p));
        expect(step.prompt).toContain(
          `This change is reviewed in 4 parts; this part holds ${index + 1} of 4. ` +
            `The other changed files are reviewed separately: ${others.join(", ")}. ` +
            "You may read them for context.",
        );
        // The sub-patch keeps the nonce boundary, and the parts line sits
        // after the patch block.
        const open = `<patch ${NONCE}>\n`;
        const close = `\n</patch ${NONCE}>`;
        const start = step.prompt.indexOf(open) + open.length;
        const end = step.prompt.indexOf(close);
        expect(start).toBeGreaterThan(open.length - 1);
        rebuilt += step.prompt.slice(start, end);
        expect(
          step.prompt.indexOf("This change is reviewed in"),
        ).toBeGreaterThan(end);
        expect(
          step.outPath.endsWith(`hunter-${key}-b${index + 1}.draft.json`),
        ).toBe(true);
        // toHaveProperty would read the dots in the name as a key path.
        expect(Object.keys(systemFiles)).toContain(
          `hunter-${key}-b${index + 1}.system.md`,
        );
      }
      // Every file in exactly one group, and the groups rebuild the patch.
      expect(seen.sort()).toEqual([...allPaths].sort());
      expect(rebuilt).toBe(patch);
    }
    expect(pipeline.hunter_batches).toEqual({
      max_lines: 1000,
      groups: LARGE_GROUPS,
    });
    const stepRows = pipeline.steps.map((s) => s.name);
    expect(stepRows).toContain("hunter-reliability-b3");
    expect(stepRows).not.toContain("hunter-reliability");
  });

  test("a batch step resolves the base hunter's route, model, effort and fallbacks", async () => {
    const models: ModelsConfig = {
      "hunter.reliability": [
        { model: "claude:sonnet-latest", effort: "low" },
        "claude:opus-latest",
      ],
    };
    const base = await run({ changes: LARGE, models });
    const batched = await run({ changes: LARGE, models, batchLines: 1000 });
    const baseSpec = hunterSpecs(base.specs)[0];
    if (baseSpec === undefined) throw new Error("no base hunter spec");
    expect(baseSpec.route).toBeDefined();
    expect(baseSpec.effort).toBe("low");
    expect(baseSpec.fallbackRoutes?.length).toBe(1);
    const batches = hunterSpecs(batched.specs);
    expect(batches).toHaveLength(4);
    for (const spec of batches) {
      expect(spec.route).toEqual(baseSpec.route);
      expect(spec.fallbackRoutes).toEqual(baseSpec.fallbackRoutes);
      expect(spec.fallbackEfforts).toEqual(baseSpec.fallbackEfforts);
      expect(spec.model).toBe(baseSpec.model);
      expect(spec.effort).toBe(baseSpec.effort);
      expect(spec.tools).toEqual(baseSpec.tools);
    }
  });

  test("per-agent usage adds every batch; a failed batch marks the agent failed and keeps the others' drafts", async () => {
    const twin = draft();
    const { result } = await run({
      changes: LARGE,
      batchLines: 1000,
      answers: {
        "hunter-reliability-b1": (spec) => ({
          name: spec.name,
          status: "failed",
          usage: usage(100),
          attempts: 2,
          stderrTail: "API Error: Connection closed mid-response",
          resultText: "",
        }),
        // b2 and b3 report the same defect: the existing dedupe merges it.
        "hunter-reliability-b2": (spec) => ok(spec, { findings: [twin] }, 200),
        "hunter-reliability-b3": (spec) =>
          ok(spec, { findings: [{ ...twin, id: "REL-2" }] }, 300),
        "hunter-reliability-b4": () => {
          throw new Error("spawn exploded");
        },
      },
    });
    const entry = result.perAgent.reliability;
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("failed");
    expect(entry?.tokens_in).toBe(100 + 200 + 300);
    expect(entry?.tokens_total).toBe(101 + 201 + 301);
    expect(entry?.duration_ms).toBe(1000 + 2000 + 3000);
    expect(entry?.attempts).toBe(2 + 1 + 1);
    expect(result.skillOutput.findings).toHaveLength(1);
    expect(result.skillOutput.findings[0]?.hunter).toBe("reliability");
  });

  test("all batches ok: the agent row is ok and sums their usage", async () => {
    const { result } = await run({
      changes: SMALL,
      batchLines: 9,
      answers: {
        "hunter-reliability-b1": (spec) => ok(spec, { findings: [] }, 40),
        "hunter-reliability-b2": (spec) => ok(spec, { findings: [] }, 60),
      },
    });
    expect(result.perAgent.reliability).toEqual({
      tokens_total: 41 + 61,
      duration_ms: 400 + 600,
      tokens_in: 100,
      tokens_out: 2,
      attempts: 2,
      status: "ok",
    });
  });
});

describe("hunterBatchLines in the review spec", () => {
  test("must be a non-negative integer", () => {
    for (const bad of [-1, 1.5, "10"]) {
      expect(() =>
        validateReviewSpec({
          agents: [{ key: "logic", file: "logic.md", role: "hunter" }],
          hunterBatchLines: bad,
        }),
      ).toThrow("hunterBatchLines");
    }
  });

  test("does not combine with multi-model diversity", () => {
    expect(() =>
      validateReviewSpec({
        agents: [
          {
            key: "logic",
            file: "logic.md",
            role: "hunter",
            models: ["claude:sonnet-latest"],
          },
        ],
        multiModelDiversity: { enabled: true, armId: "arm", maxLegs: 2 },
        hunterBatchLines: 1000,
      }),
    ).toThrow("hunterBatchLines");
  });
});
