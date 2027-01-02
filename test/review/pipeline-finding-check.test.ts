import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveProfile } from "#model/profiles";
import type { DraftFinding, HunterDraft } from "#review/drafts";
import type { FindingCheck } from "#review/finding-check";
import {
  mergeRunEnvelope,
  type Telemetry,
  validateFindingsDocument,
} from "#review/findings";
import {
  type PipelineInput,
  type PipelineProgressEvent,
  runPipeline,
} from "#review/pipeline";
import type { StepResult, StepRunner, StepSpec } from "#review/step-runner";
import type { SessionUsage } from "../../src/usage";

// The finding check's pipeline wiring: it takes the refuter's place, reads the
// consolidated list, and a check that never answered costs a severe finding its
// blocking tier and nothing else. The fake runs the real parser (spec.parse).

type StepScript = Record<string, (spec: StepSpec) => StepResult>;

class FakeStepRunner implements StepRunner {
  readonly specs: StepSpec[] = [];
  constructor(private readonly script: StepScript) {}
  async run(spec: StepSpec): Promise<StepResult> {
    this.specs.push(spec);
    const handler =
      this.script[spec.name] ?? this.script[spec.name.replace(/-(F?\d+)$/, "")];
    if (!handler) throw new Error(`unscripted step ${spec.name}`);
    return handler(spec);
  }
  names(prefix: string): string[] {
    return this.specs.map((s) => s.name).filter((n) => n.startsWith(prefix));
  }
}

function usage(): SessionUsage {
  return {
    wall_ms: 1_000,
    tokens_in: 100,
    tokens_out: 10,
    tokens_total: 110,
  };
}

function ok(spec: StepSpec, output: unknown): StepResult {
  return {
    name: spec.name,
    status: "ok",
    output,
    usage: usage(),
    attempts: 1,
    stderrTail: "",
    resultText: "",
  };
}

function failed(spec: StepSpec): StepResult {
  return {
    name: spec.name,
    status: "failed",
    usage: usage(),
    attempts: 2,
    stderrTail: "API Error: Connection closed mid-response",
    resultText: "",
  };
}

function parsed(spec: StepSpec, finalText: string): StepResult {
  try {
    return ok(spec, spec.parse?.(finalText));
  } catch {
    return failed(spec);
  }
}

const CLAIMS = {
  width:
    "the cached width is scaled by the device pixel ratio twice, so the " +
    "rendered element ends up at double its intended size on retina screens",
  exporter:
    "the exporter writes whatever unit it received into the manifest " +
    "duration field, so downstream consumers read a broken contract",
};

function draft(overrides: Partial<DraftFinding> = {}): DraftFinding {
  return {
    id: "REL-1",
    category: 1,
    path: "src/app.ts",
    line: 10,
    symbol: "run",
    severity: "BLOCKER",
    evidence_class: "deterministic",
    causal_disposition: "introduced",
    claim: CLAIMS.width,
    proof_refs: ["src/app.ts:10"],
    hunter: "reliability",
    hops_used: 0,
    hop_trail: [],
    dedupe_key: "src/app.ts:run:1",
    ...overrides,
  };
}

const HUNTER_TOOLS = "Read, Grep, Glob, mcp__codegraph__codegraph_explore";

async function makeAgentsDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "crysk-finding-check-agents-"));
  const hunterFile = (name: string) =>
    [
      "---",
      `name: ${name}`,
      `description: ${name} hunter`,
      "model: sonnet",
      `tools: ${HUNTER_TOOLS}`,
      "---",
      "",
      `# ${name}`,
      "",
      "{{PRIORS}}",
      "",
      "{{GOTCHAS}}",
      "",
    ].join("\n");
  for (const name of [
    "deep-review-reliability",
    "deep-review-resilience",
    "deep-review-parity",
  ]) {
    await Bun.write(path.join(dir, `${name}.md`), hunterFile(name));
  }
  await Bun.write(
    path.join(dir, "review-refuter.md"),
    [
      "---",
      "name: review-refuter",
      "description: detached refuter",
      "model: sonnet",
      "tools: Read, Grep, Glob",
      "---",
      "",
      "Refute or corroborate.",
      "",
    ].join("\n"),
  );
  return dir;
}

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

const NONCE = "0123456789abcdef0123456789abcdef";

async function makeInput(
  overrides: Partial<PipelineInput> = {},
): Promise<PipelineInput> {
  const runDir = await mkdtemp(path.join(tmpdir(), "crysk-finding-check-run-"));
  const diffPath = path.join(runDir, "diff.patch");
  await Bun.write(diffPath, PATCH);
  const gotchasPath = path.join(runDir, "gotchas.md");
  await Bun.write(
    gotchasPath,
    "G-01: seeded fixture values carry unit contracts.",
  );
  return {
    pr: 1539,
    baseSha: "06e857b3",
    headSha: "4609456d",
    worktree: "/worktrees/dr-1539",
    diffPath,
    gotchasPath,
    agentsDir: await makeAgentsDir(),
    runDir,
    outPath: path.join(runDir, "findings.json"),
    mcpConfigPath: "/runs/mcp.json",
    hopBudget: 12,
    parityTriggerPaths: [],
    suspicionPriors: [],
    boundaryNonce: NONCE,
    ...overrides,
  };
}

const CHECK_ON = {
  findingCheck: {
    promptPath: path.join(
      import.meta.dir,
      "..",
      "..",
      "prompts",
      "finding-check.md",
    ),
  },
};

const yes: FindingCheck = {
  holds: "yes",
  from_change: true,
  impact: "P1",
  reason: "src/app.ts:10 does it",
};

// Answers every claim the prompt carries; `answers` overrides by claim text.
function checker(answers: Record<string, Partial<FindingCheck>> = {}) {
  return (spec: StepSpec): StepResult => {
    const block = /<claims [0-9a-f]+>\n([\s\S]*?)\n<\/claims/.exec(spec.prompt);
    const claims = JSON.parse(block?.[1] ?? "[]") as {
      id: string;
      claim: string;
    }[];
    return parsed(
      spec,
      JSON.stringify({
        verdicts: claims.map((c) => ({
          id: c.id,
          ...yes,
          ...answers[c.claim],
        })),
      }),
    );
  };
}

function hunters(findings: DraftFinding[]): StepScript {
  const empty: HunterDraft = { findings: [] };
  return {
    "hunter-reliability": (spec) => ok(spec, { findings }),
    "hunter-resilience": (spec) => ok(spec, empty),
  };
}

const severe = (overrides: Partial<DraftFinding> = {}) =>
  draft({ evidence_class: "inferential", ...overrides });
const lesser = (overrides: Partial<DraftFinding> = {}) =>
  draft({
    id: "REL-2",
    line: 40,
    symbol: "export",
    severity: "WARNING",
    claim: CLAIMS.exporter,
    dedupe_key: "src/app.ts:export:1",
    ...overrides,
  });

async function recordOf(runDir: string): Promise<Record<string, unknown>> {
  const plan = JSON.parse(
    await Bun.file(path.join(runDir, "pipeline.json")).text(),
  ) as { finding_check: Record<string, unknown> };
  return plan.finding_check;
}

describe("finding check: it stands in for the refuter", () => {
  test("every finding is checked in one session and no refuter runs", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([severe(), lesser()]),
      "finding-check": checker(),
    });

    const { skillOutput, perAgent } = await runPipeline(input, { runner });

    expect(runner.names("refuter-")).toEqual([]);
    expect(runner.names("finding-check-")).toEqual(["finding-check-1"]);
    const spec = runner.specs.find((s) => s.name === "finding-check-1");
    expect(spec?.model).toBe("sonnet");
    expect(spec?.effort).toBe("medium");
    expect(spec?.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(
      skillOutput.findings.map((f) => [f.severity, f.tier, f.refuter_verdict]),
    ).toEqual([
      ["BLOCKER", "blocking", "corroborated"],
      ["WARNING", "advisory", "not_submitted"],
    ]);
    expect(skillOutput.findings.every((f) => f.check?.holds === "yes")).toBe(
      true,
    );
    expect(skillOutput.run_status).toBe("complete");
    expect(perAgent["finding-check"]?.status).toBe("ok");
    expect(await recordOf(input.runDir)).toMatchObject({
      enabled: true,
      status: "ran",
      checked: 2,
      unanswered: 0,
      model: "sonnet",
    });
  });

  test("--model does not move it", async () => {
    const input = await makeInput({ ...CHECK_ON, model: "opus" });
    const runner = new FakeStepRunner({
      ...hunters([severe()]),
      "finding-check": checker(),
    });
    await runPipeline(input, { runner });
    expect(runner.specs.find((s) => s.name === "finding-check-1")?.model).toBe(
      "sonnet",
    );
  });

  test("more claims than one session holds are split, each asked once", async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      lesser({
        id: `REL-${i + 1}`,
        line: 100 * (i + 1),
        symbol: `fn${i}`,
        claim: `function ${i} drops its last element`,
        dedupe_key: `src/app.ts:fn${i}:1`,
      }),
    );
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters(many),
      "finding-check": checker(),
    });
    const { skillOutput } = await runPipeline(input, { runner });
    expect(runner.names("finding-check-")).toHaveLength(2);
    expect(skillOutput.findings.filter((f) => f.check)).toHaveLength(12);
  });

  test("off, or on a profile with no measured route, the refuter runs as before", async () => {
    const refuter = (spec: StepSpec) =>
      ok(spec, {
        results: [
          {
            finding_id: spec.name.slice("refuter-".length),
            outcome: "corroborated",
            proof_refs: [],
          },
        ],
      });
    for (const [overrides, status] of [
      [{}, "skipped"],
      [{ ...CHECK_ON, modelProfile: resolveProfile("openai") }, "refuter"],
    ] as const) {
      const input = await makeInput(overrides);
      const runner = new FakeStepRunner({ ...hunters([severe()]), refuter });
      const { skillOutput } = await runPipeline(input, { runner });
      expect(runner.names("refuter-")).toEqual(["refuter-F001"]);
      expect(runner.names("finding-check-")).toEqual([]);
      expect(skillOutput.findings[0]?.tier).toBe("blocking");
      expect("check" in (skillOutput.findings[0] ?? {})).toBe(false);
      expect((await recordOf(input.runDir)).status).toBe(status);
    }
  });
});

describe("finding check: what an answer does", () => {
  test("a contradicted severe finding is demoted, a contradicted lesser one leaves", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([severe(), lesser()]),
      "finding-check": checker({
        [CLAIMS.width]: { holds: "no" },
        [CLAIMS.exporter]: { holds: "no" },
      }),
    });

    const { skillOutput } = await runPipeline(input, { runner });

    expect(
      skillOutput.findings.map((f) => [f.claim, f.tier, f.refuter_verdict]),
    ).toEqual([[CLAIMS.width, "advisory", "inconclusive"]]);
    expect(skillOutput.debug.refuted.map((f) => f.claim)).toEqual([
      CLAIMS.exporter,
    ]);
    const telemetry: Telemetry = {
      index_ms: 0,
      index_mode: "fresh",
      index_disk_mb: 0,
      wall_ms: 1,
      tokens_in: 1,
      tokens_out: 1,
      tokens_total: 2,
    };
    expect(() =>
      validateFindingsDocument(
        mergeRunEnvelope({
          skillOutput,
          pr: 1,
          base_sha: "06e857b3",
          head_sha: "4609456d",
          model: "sonnet",
          iteration: 0,
          engine: { name: "crysk", version: "0.0.0", revision: "abc" },
          sessionFailed: false,
          telemetry,
        }),
      ),
    ).not.toThrow();
  });

  test("a severe finding on deterministic evidence is checked and keeps blocking", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([draft()]),
      "finding-check": checker({ [CLAIMS.width]: { holds: "no" } }),
    });
    const { skillOutput } = await runPipeline(input, { runner });
    expect(skillOutput.findings[0]?.tier).toBe("blocking");
    expect(skillOutput.findings[0]?.check?.holds).toBe("no");
  });
});

describe("finding check: when it does not answer", () => {
  test("a severe finding posts as advisory and the run is partial", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([severe(), lesser()]),
      "finding-check": failed,
    });

    const { skillOutput, perAgent } = await runPipeline(input, { runner });

    expect(
      skillOutput.findings.map((f) => [f.severity, f.tier, f.refuter_verdict]),
    ).toEqual([
      ["BLOCKER", "advisory", "not_submitted"],
      ["WARNING", "advisory", "not_submitted"],
    ]);
    expect(skillOutput.run_status).toBe("partial");
    expect(perAgent["finding-check"]?.status).toBe("failed");
    expect(await recordOf(input.runDir)).toMatchObject({
      checked: 0,
      unanswered: 2,
    });
  });

  test("a lost check on lesser findings alone keeps the run complete", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([lesser()]),
      "finding-check": () => {
        throw new Error("spawn failed");
      },
    });
    const { skillOutput, perAgent } = await runPipeline(input, { runner });
    expect(skillOutput.findings).toHaveLength(1);
    expect(skillOutput.run_status).toBe("complete");
    expect(perAgent["finding-check"]?.status).toBe("failed");
  });
});

describe("finding check: it reads the consolidated list", () => {
  const plan = (sources: string[], primary: string, claim: string) =>
    JSON.stringify({ findings: [{ primary, sources, claim }] });
  const consolidate = {
    promptPath: path.join(
      import.meta.dir,
      "..",
      "..",
      "prompts",
      "consolidate.md",
    ),
  };

  // The severe finding has no verdict yet when the plan is applied. Read as
  // advisory it would lose the lead to the warning it was merged with, and the
  // blocker would post as one.
  test("a severe finding merged under a lesser one still leads and is asked once", async () => {
    const input = await makeInput({ ...CHECK_ON, consolidate });
    const merged = "the width is scaled twice and exported in the wrong unit";
    const runner = new FakeStepRunner({
      ...hunters([severe(), lesser()]),
      consolidate: (spec) =>
        parsed(spec, plan(["F002", "F001"], "F002", merged)),
      "finding-check": checker(),
    });

    const { skillOutput } = await runPipeline(input, { runner });

    expect(
      skillOutput.findings.map((f) => [f.id, f.severity, f.tier, f.claim]),
    ).toEqual([["F001", "BLOCKER", "blocking", merged]]);
    const asked = runner.specs.find((s) => s.name === "finding-check-1");
    expect(asked?.prompt).toContain(merged);
    expect(asked?.prompt).not.toContain(CLAIMS.exporter);
  });
});

describe("finding check: a merge never costs proven evidence its tier", () => {
  test("a deterministic blocker merged under an inferential one keeps blocking", async () => {
    for (const answer of [{ holds: "unsure" }, { holds: "no" }, undefined]) {
      const input = await makeInput({
        ...CHECK_ON,
        consolidate: {
          promptPath: path.join(
            import.meta.dir,
            "..",
            "..",
            "prompts",
            "consolidate.md",
          ),
        },
      });
      const merged = "the width is scaled twice and then exported";
      const runner = new FakeStepRunner({
        ...hunters([
          severe(),
          draft({
            id: "REL-2",
            line: 400,
            symbol: "export",
            claim: CLAIMS.exporter,
            dedupe_key: "src/app.ts:export:1",
          }),
        ]),
        consolidate: (spec) =>
          parsed(
            spec,
            JSON.stringify({
              findings: [
                { primary: "F001", sources: ["F001", "F002"], claim: merged },
              ],
            }),
          ),
        "finding-check":
          answer === undefined
            ? failed
            : checker({ [merged]: answer as Partial<FindingCheck> }),
      });
      const { skillOutput } = await runPipeline(input, { runner });
      expect(skillOutput.findings.map((f) => [f.claim, f.tier])).toEqual([
        [merged, "blocking"],
      ]);
    }
  });
});

describe("finding check: a merge that rests on proven evidence", () => {
  test("keeps the plan's lead, and a plan that repeats it still posts once", async () => {
    const input = await makeInput({
      ...CHECK_ON,
      consolidate: {
        promptPath: path.join(
          import.meta.dir,
          "..",
          "..",
          "prompts",
          "consolidate.md",
        ),
      },
    });
    const merged = "the width is scaled twice and then exported";
    const runner = new FakeStepRunner({
      ...hunters([
        severe(),
        draft({
          id: "REL-2",
          line: 400,
          symbol: "export",
          severity: "CRITICAL",
          claim: CLAIMS.exporter,
          dedupe_key: "src/app.ts:export:1",
        }),
      ]),
      consolidate: (spec) =>
        parsed(
          spec,
          JSON.stringify({
            findings: [
              { primary: "F001", sources: ["F001", "F002"], claim: merged },
              { primary: "F001", sources: ["F001"], claim: CLAIMS.width },
            ],
          }),
        ),
      "finding-check": checker({ [merged]: { holds: "unsure" } }),
    });
    const { skillOutput } = await runPipeline(input, { runner });
    expect(
      skillOutput.findings.map((f) => [
        f.severity,
        f.line,
        f.tier,
        f.evidence_class,
      ]),
    ).toEqual([["BLOCKER", 10, "blocking", "deterministic"]]);
  });
});

describe("finding check: one claim it cannot ask about", () => {
  test("a claim quoting the nonce is left out alone", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([
        severe(),
        lesser({ claim: `the exporter echoes ${NONCE} into its own manifest` }),
      ]),
      "finding-check": checker(),
    });
    const { skillOutput } = await runPipeline(input, { runner });
    expect(skillOutput.findings.map((f) => [f.tier, f.check?.holds])).toEqual([
      ["blocking", "yes"],
      ["advisory", undefined],
    ]);
  });
});

describe("suspicions: what a hunter could not settle", () => {
  const SUSPICIONS_ON = {
    findingCheck: { ...CHECK_ON.findingCheck, suspicions: true },
  };
  const doubt = {
    path: "src/app.ts",
    line: 70,
    suspicion: "the list call may follow every page",
    settles: "whether the second argument is a page size",
    libraries: [{ ecosystem: "npm", name: "lister", version: "2.1.0" }],
  };
  const claimOf = `${doubt.suspicion}\n\nWhat would settle it: ${doubt.settles}`;
  const withDoubts = (findings: DraftFinding[], suspicions: unknown) => ({
    ...hunters([]),
    "hunter-reliability": (spec: StepSpec) =>
      parsed(spec, JSON.stringify({ findings, suspicions })),
  });
  const offline = async (): Promise<Response> =>
    new Response("", { status: 404 });

  test("a confirmed one posts as advisory, however bad it is", async () => {
    const input = await makeInput(SUSPICIONS_ON);
    const runner = new FakeStepRunner({
      ...withDoubts([severe()], [doubt]),
      "finding-check": checker({ [claimOf]: { impact: "P0" } }),
    });
    const { skillOutput } = await runPipeline(input, {
      runner,
      fetchLibrary: offline,
    });
    expect(
      skillOutput.findings.map((f) => [f.id, f.severity, f.tier, f.line]),
    ).toEqual([
      ["F001", "BLOCKER", "blocking", 10],
      ["F002", "BLOCKER", "advisory", 70],
    ]);
    expect(skillOutput.findings[1]?.claim).toBe(
      `${doubt.suspicion} Checked against the code: ${yes.reason}`,
    );
    expect(skillOutput.run_status).toBe("complete");
    expect((await recordOf(input.runDir)).suspicions).toEqual({
      asked: 1,
      confirmed: 1,
      repeated: 0,
      libraries: [],
    });
    expect(
      runner.specs.find((s) => s.name === "hunter-reliability")?.prompt,
    ).toContain('"suspicions"');
  });

  test("one the check does not confirm is never posted, nor makes the run partial", async () => {
    for (const answer of [
      { holds: "no" },
      { holds: "unsure" },
      { from_change: false },
      { impact: "P3" },
      undefined,
    ] as const) {
      const input = await makeInput(SUSPICIONS_ON);
      const runner = new FakeStepRunner({
        ...withDoubts([], [doubt]),
        "finding-check":
          answer === undefined ? failed : checker({ [claimOf]: answer }),
      });
      const { skillOutput } = await runPipeline(input, {
        runner,
        fetchLibrary: offline,
      });
      expect(skillOutput.findings).toEqual([]);
      expect(skillOutput.debug.refuted).toEqual([]);
      expect(skillOutput.run_status).toBe("complete");
    }
  });

  test("the library it names is there for the check to read, and gone afterwards", async () => {
    const input = await makeInput(SUSPICIONS_ON);
    const archive = Bun.gzipSync(
      await new Bun.Archive({ "package/index.js": "paginate()" }).bytes(),
    );
    const urls: string[] = [];
    let seen = "";
    let named = "none";
    let readable: readonly string[] = [];
    const runner = new FakeStepRunner({
      ...withDoubts([], [doubt]),
      "finding-check": (spec) => {
        const folder = /npm lister@2\.1\.0: (\S+)/.exec(spec.prompt)?.[1] ?? "";
        seen = readFileSync(path.join(folder, "package/index.js"), "utf8");
        // The agent can read nothing outside the tree but what is named here,
        // and the package's own root must not be named.
        readable = spec.readDirs ?? [];
        named = folder;
        return checker()(spec);
      },
    });
    await runPipeline(input, {
      runner,
      fetchLibrary: async (url) => {
        urls.push(url);
        return new Response(archive);
      },
    });
    expect(urls).toEqual([
      "https://registry.npmjs.org/lister/-/lister-2.1.0.tgz",
    ]);
    expect(seen).toBe("paginate()");
    expect(readable).toEqual([path.dirname(named)]);
    expect(existsSync(path.join(input.runDir, "libraries"))).toBe(false);
  });

  const told = {
    ...doubt,
    line: 14,
    suspicion:
      "the cached width may be scaled by the device pixel ratio twice and " +
      "end up at double its size on retina screens",
  };
  // One hunter reports, the other one only doubts.
  const twoHunters = (findings: DraftFinding[], suspicions: unknown) => ({
    ...hunters(findings),
    "hunter-resilience": (spec: StepSpec) =>
      parsed(spec, JSON.stringify({ findings: [], suspicions })),
  });

  test("a doubt another hunter reported is checked, and posted once", async () => {
    const input = await makeInput(SUSPICIONS_ON);
    const events: PipelineProgressEvent[] = [];
    const urls: string[] = [];
    const runner = new FakeStepRunner({
      ...twoHunters([severe()], [told, doubt]),
      "finding-check": checker(),
    });
    const { skillOutput } = await runPipeline(input, {
      runner,
      fetchLibrary: async (url) => {
        urls.push(url);
        return offline();
      },
      onProgress: (event) => events.push(event),
    });
    expect(skillOutput.findings.map((f) => f.line)).toEqual([10, 70]);
    // Its library still serves the finding it repeats.
    expect(urls).toHaveLength(1);
    // The progress lines count the same claims at both ends.
    expect(
      events.filter((e) => e.kind.startsWith("finding-check-")),
    ).toMatchObject([{ findings: 3 }, { checked: 3, unanswered: 0 }]);
    expect((await recordOf(input.runDir)).suspicions).toMatchObject({
      asked: 2,
      confirmed: 1,
      repeated: 1,
    });
  });

  test("a doubt is not a repeat of its own hunter's finding, nor of one the check contradicted", async () => {
    const own = await makeInput(SUSPICIONS_ON);
    const first = await runPipeline(own, {
      runner: new FakeStepRunner({
        ...withDoubts([severe()], [told]),
        "finding-check": checker(),
      }),
      fetchLibrary: offline,
    });
    expect(first.skillOutput.findings.map((f) => f.line)).toEqual([10, 14]);

    const contradicted = await makeInput(SUSPICIONS_ON);
    const second = await runPipeline(contradicted, {
      runner: new FakeStepRunner({
        ...twoHunters([severe({ severity: "WARNING" })], [told]),
        "finding-check": checker({ [CLAIMS.width]: { holds: "no" } }),
      }),
      fetchLibrary: offline,
    });
    expect(second.skillOutput.findings.map((f) => f.line)).toEqual([14]);
  });

  test("only a finding worth its comment can stand for a confirmed doubt", async () => {
    for (const answer of [
      { holds: "unsure" },
      { impact: "P3" },
      { from_change: false },
    ] as const) {
      const input = await makeInput(SUSPICIONS_ON);
      const { skillOutput } = await runPipeline(input, {
        runner: new FakeStepRunner({
          ...twoHunters([severe({ severity: "WARNING" })], [told]),
          "finding-check": checker({ [CLAIMS.width]: answer }),
        }),
        fetchLibrary: offline,
      });
      expect(skillOutput.findings.map((f) => f.line)).toEqual([10, 14]);
    }
  });

  test("a similar doubt further down the file is another defect", async () => {
    const input = await makeInput(SUSPICIONS_ON);
    const { skillOutput } = await runPipeline(input, {
      runner: new FakeStepRunner({
        ...twoHunters([severe()], [{ ...told, line: 60 }]),
        "finding-check": checker(),
      }),
      fetchLibrary: offline,
    });
    expect(skillOutput.findings.map((f) => f.line)).toEqual([10, 60]);
  });

  test("two hunters with one doubt post it once", async () => {
    const input = await makeInput(SUSPICIONS_ON);
    const doubting = (suspicion: unknown) => (spec: StepSpec) =>
      parsed(spec, JSON.stringify({ findings: [], suspicions: [suspicion] }));
    const { skillOutput } = await runPipeline(input, {
      runner: new FakeStepRunner({
        "hunter-reliability": doubting(told),
        "hunter-resilience": doubting({ ...told, line: 16 }),
        "finding-check": checker(),
      }),
      fetchLibrary: offline,
    });
    expect(skillOutput.findings.map((f) => f.line)).toEqual([14]);
  });

  test("off: the hunter is not asked and a volunteered one is ignored", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...withDoubts([], [doubt]),
      "finding-check": checker(),
    });
    const { skillOutput } = await runPipeline(input, { runner });
    expect(skillOutput.findings).toEqual([]);
    expect(runner.names("finding-check-")).toEqual([]);
    expect(runner.specs[0]?.prompt).not.toContain("suspicions");
  });
});

describe("libraries: what the check has to read to answer", () => {
  const LIBRARIES_ON = {
    findingCheck: { ...CHECK_ON.findingCheck, libraries: true },
  };
  const named = [{ ecosystem: "npm", name: "lister", version: "2.1.0" }];
  const source = async () =>
    new Response(
      Bun.gzipSync(
        await new Bun.Archive({ "package/index.js": "// pages" }).bytes(),
      ) as BodyInit,
    );
  // The first session doubts the width claim and names its library; the next
  // one, with the source, answers `second`.
  const twoLooks =
    (second: (spec: StepSpec) => StepResult) => (spec: StepSpec) =>
      spec.name === "finding-check-1"
        ? checker({
            [CLAIMS.width]: {
              holds: "unsure",
              libraries: named,
            } as Partial<FindingCheck>,
          })(spec)
        : second(spec);

  test("a doubt about a library is asked again with its source and can block", async () => {
    const input = await makeInput(LIBRARIES_ON);
    const runner = new FakeStepRunner({
      ...hunters([severe(), lesser()]),
      "finding-check": twoLooks(checker()),
    });
    const { skillOutput } = await runPipeline(input, {
      runner,
      fetchLibrary: source,
    });

    const [first, second] = runner.specs.filter((s) =>
      s.name.startsWith("finding-check-"),
    );
    expect(first?.prompt).toContain('"libraries"');
    // Only the doubted claim, with the folder to read and no third round.
    expect(second?.prompt).toContain(CLAIMS.width);
    expect(second?.prompt).not.toContain(CLAIMS.exporter);
    expect(second?.prompt).toContain("npm lister@2.1.0: ");
    expect(second?.prompt).not.toContain('add to\nthat verdict "libraries"');
    expect(runner.names("finding-check-")).toHaveLength(2);
    expect(skillOutput.findings[0]?.tier).toBe("blocking");
    expect(skillOutput.findings[0]?.check).toEqual(yes);
    expect((await recordOf(input.runDir)).libraries).toEqual({
      doubted: 1,
      settled: 1,
      read: ["npm lister@2.1.0"],
    });
    expect(existsSync(path.join(input.runDir, "libraries"))).toBe(false);
  });

  test("a library that cannot be fetched, or a second look that dies, keeps the first answer", async () => {
    const missing = async () => new Response("", { status: 404 });
    for (const [fetchLibrary, sessions] of [
      [missing, 1],
      [source, 2],
    ] as const) {
      const input = await makeInput(LIBRARIES_ON);
      const runner = new FakeStepRunner({
        ...hunters([severe()]),
        "finding-check": twoLooks(failed),
      });
      const { skillOutput } = await runPipeline(input, {
        runner,
        fetchLibrary,
      });
      expect(runner.names("finding-check-")).toHaveLength(sessions);
      expect(skillOutput.findings[0]?.tier).toBe("advisory");
      // The question never reaches the finding, only the verdict does.
      expect(skillOutput.findings[0]?.check).toEqual({
        ...yes,
        holds: "unsure",
      });
      expect(skillOutput.run_status).toBe("complete");
    }
  });

  const other = severe({
    id: "REL-3",
    line: 400,
    symbol: "export",
    claim: CLAIMS.exporter,
    dedupe_key: "src/app.ts:export:1",
  });
  const unpacked = () =>
    readdirSync(tmpdir()).filter((f) => f.startsWith("crysk-libraries-"));
  const BOTH_ON = {
    findingCheck: { ...LIBRARIES_ON.findingCheck, suspicions: true },
  };
  const withSuspicions = (findings: DraftFinding[], suspicions: unknown) => ({
    ...hunters(findings),
    "hunter-resilience": (spec: StepSpec) =>
      parsed(spec, JSON.stringify({ findings: [], suspicions })),
  });
  const suspicion = (libraries: unknown[]) => ({
    path: "src/app.ts",
    line: 900,
    suspicion: "the retry loop may never stop when the server answers 429",
    settles: "whether the client caps retries",
    libraries,
  });

  test("a ceiling during the download keeps every answer already in", async () => {
    const input = await makeInput({
      ...BOTH_ON,
      pipelineTimeoutMs: 150,
      ceilingGraceMs: 20,
    });
    const runner = new FakeStepRunner({
      ...withSuspicions([severe(), other], [suspicion([])]),
      "finding-check": twoLooks(checker()),
    });
    const before = unpacked();
    const { skillOutput, perAgent } = await runPipeline(input, {
      runner,
      fetchLibrary: () => new Promise(() => {}),
    });
    expect(skillOutput.run_status).toBe("partial");
    expect(
      skillOutput.findings.map((f) => [f.line, f.tier, f.check?.holds]),
    ).toEqual([
      [10, "advisory", "unsure"],
      [400, "blocking", "yes"],
      [900, "advisory", "yes"],
    ]);
    expect(await recordOf(input.runDir)).toMatchObject({
      checked: 2,
      unanswered: 0,
      suspicions: { asked: 1, confirmed: 1 },
    });
    expect(perAgent["finding-check"]?.tokens_total).toBeGreaterThan(0);
    // The download that never ended leaves nothing behind.
    expect(unpacked()).toEqual(before);
  });

  test("a ceiling before the first answer records what was left unanswered", async () => {
    const input = await makeInput({
      ...BOTH_ON,
      pipelineTimeoutMs: 150,
      ceilingGraceMs: 20,
    });
    const { skillOutput } = await runPipeline(input, {
      runner: new FakeStepRunner({
        ...withSuspicions([severe()], [suspicion(named)]),
      }),
      fetchLibrary: () => new Promise(() => {}),
    });
    expect(skillOutput.findings[0]?.tier).toBe("advisory");
    expect(await recordOf(input.runDir)).toMatchObject({
      checked: 0,
      unanswered: 1,
      suspicions: { asked: 1, confirmed: 0 },
    });
  });

  test("a download that outlives the ceiling starts no session and leaves no folder", async () => {
    const input = await makeInput({
      ...BOTH_ON,
      pipelineTimeoutMs: 60,
      ceilingGraceMs: 20,
    });
    const before = unpacked();
    const runner = new FakeStepRunner({
      ...withSuspicions([severe()], [suspicion(named)]),
      "finding-check": checker(),
    });
    await runPipeline(input, {
      runner,
      fetchLibrary: async () => {
        await Bun.sleep(150);
        return source();
      },
    });
    await Bun.sleep(200);
    expect(runner.names("finding-check-")).toEqual([]);
    expect(unpacked()).toEqual(before);
  });

  test("with nowhere to unpack, the check answers without the source", async () => {
    const input = await makeInput(LIBRARIES_ON);
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = "/nonexistent-crysk";
    try {
      const { skillOutput } = await runPipeline(input, {
        runner: new FakeStepRunner({
          ...hunters([severe()]),
          "finding-check": twoLooks(checker()),
        }),
        fetchLibrary: source,
      });
      expect(skillOutput.findings[0]?.check?.holds).toBe("unsure");
      expect(skillOutput.run_status).toBe("complete");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  test("a library the hunters already had is not downloaded again", async () => {
    const input = await makeInput(BOTH_ON);
    let downloads = 0;
    await runPipeline(input, {
      runner: new FakeStepRunner({
        ...withSuspicions([severe()], [suspicion(named)]),
        "finding-check": twoLooks(checker()),
      }),
      fetchLibrary: async () => {
        downloads += 1;
        return source();
      },
    });
    expect(downloads).toBe(1);
    expect((await recordOf(input.runDir)).libraries).toMatchObject({
      settled: 1,
      read: ["npm lister@2.1.0"],
    });
  });

  test("the hunters' libraries and the check's share one budget, and one copy", async () => {
    const input = await makeInput(BOTH_ON);
    const urls: string[] = [];
    const eight = Array.from({ length: 8 }, (_, i) => ({
      ecosystem: "npm",
      name: i === 0 ? "lister" : `lib-${i}`,
      version: "2.1.0",
    }));
    const runner = new FakeStepRunner({
      ...withSuspicions([severe()], [suspicion(eight)]),
      "finding-check": (spec: StepSpec) =>
        spec.name === "finding-check-1"
          ? checker({
              [CLAIMS.width]: {
                holds: "unsure",
                libraries: [
                  ...named,
                  { ecosystem: "npm", name: "ninth", version: "1.0.0" },
                ],
              } as Partial<FindingCheck>,
            })(spec)
          : checker()(spec),
    });
    await runPipeline(input, {
      runner,
      fetchLibrary: async (url) => {
        urls.push(url);
        return source();
      },
    });
    expect(urls).toHaveLength(8);
    expect(urls.join()).not.toContain("ninth");
    // The one it already had is read again without a second download.
    expect((await recordOf(input.runDir)).libraries).toMatchObject({
      read: ["npm lister@2.1.0"],
    });
  });

  test("the source is unpacked outside the run folder and gone when the check ends", async () => {
    const input = await makeInput(LIBRARIES_ON);
    let folder = "";
    const runner = new FakeStepRunner({
      ...hunters([severe()]),
      "finding-check": twoLooks((spec) => {
        folder = /npm lister@2\.1\.0: (\S+)/.exec(spec.prompt)?.[1] ?? "";
        expect(existsSync(path.join(folder, "package/index.js"))).toBe(true);
        return checker()(spec);
      }),
    });
    await runPipeline(input, { runner, fetchLibrary: source });
    expect(folder).not.toBe("");
    expect(folder.startsWith(realpathSync(input.runDir))).toBe(false);
    expect(existsSync(folder)).toBe(false);
  });

  test("off, the check is not told it may ask, and a volunteered name fetches nothing", async () => {
    const input = await makeInput(CHECK_ON);
    const runner = new FakeStepRunner({
      ...hunters([severe()]),
      "finding-check": twoLooks(checker()),
    });
    let fetched = 0;
    await runPipeline(input, {
      runner,
      fetchLibrary: async () => {
        fetched += 1;
        return source();
      },
    });
    expect(runner.names("finding-check-")).toEqual(["finding-check-1"]);
    expect(runner.specs.at(-1)?.prompt).not.toContain("npm|pypi|go|github");
    expect(fetched).toBe(0);
    expect("libraries" in (await recordOf(input.runDir))).toBe(false);
  });
});
