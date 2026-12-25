import { describe, expect, test } from "bun:test";
import { FALLBACK_PROFILE } from "#model/profiles";
import { buildResolvedRoutePlan, MATERIALITY_STEP_KEY } from "#model/routing";
import {
  type AgentsDirSource,
  type CliOptions,
  resolveAgentsDirSetting,
} from "#review/preflight";
import { parseAgentSource } from "#review/prompt-set";
import {
  buildCliRoutePlan,
  claudeAuthorityRequired,
  isBundledAgentsDir,
  pipelineFindingCheckInput,
  pipelineMaterialityInput,
} from "#review/route-preflight";
import { defaultReviewSpec } from "#review/spec";
import { resolveEngineAssets } from "../../src/assets";

const RUN_PROMPTS = { profile: FALLBACK_PROFILE };

describe("pipelineMaterialityInput (odd/tasks/materiality-gate.md S2)", () => {
  test("absent or false: no materiality input, today's pipeline", () => {
    expect(pipelineMaterialityInput({}, RUN_PROMPTS)).toEqual({});
    expect(
      pipelineMaterialityInput({ materiality_gate: false }, RUN_PROMPTS),
    ).toEqual({});
  });

  test("true: the engine-owned prompt path and nothing else", () => {
    expect(
      pipelineMaterialityInput({ materiality_gate: true }, RUN_PROMPTS),
    ).toEqual({
      materiality: { promptPath: resolveEngineAssets().materialityPromptPath },
    });
  });
});

test("pipelineFindingCheckInput: the prompt path when on, nothing when off", () => {
  for (const config of [{}, { check_findings: false }]) {
    expect(pipelineFindingCheckInput(config, RUN_PROMPTS)).toEqual({});
  }
  expect(
    pipelineFindingCheckInput({ check_findings: true }, RUN_PROMPTS),
  ).toEqual({
    findingCheck: { promptPath: resolveEngineAssets().findingCheckPromptPath },
  });
  expect(
    pipelineFindingCheckInput(
      { check_findings: true, check_suspicions: true },
      RUN_PROMPTS,
    ),
  ).toMatchObject({ findingCheck: { suspicions: true } });
  expect(
    pipelineFindingCheckInput({ check_suspicions: true }, RUN_PROMPTS),
  ).toEqual({});
});

describe("buildCliRoutePlan: the materiality judge key (S14)", () => {
  const params = {
    spec: defaultReviewSpec(),
    options: { model: "opus" } as CliOptions,
    agentFiles: new Map(),
    bundledAgents: false,
    summary: { enabled: false },
    profile: FALLBACK_PROFILE,
  };
  const keys = (plan: { steps: readonly { stepKey: string }[] }) =>
    plan.steps.map((s) => s.stepKey);

  test("defaults OFF: no judge key and an unchanged fingerprint", async () => {
    const off = await buildCliRoutePlan(params);
    const explicitOff = await buildCliRoutePlan({
      ...params,
      materialityEnabled: false,
    });
    expect(keys(off)).not.toContain(MATERIALITY_STEP_KEY);
    expect(explicitOff.routeFingerprint).toBe(off.routeFingerprint);
    // Consolidation still defaults ON, exactly as before.
    expect(keys(off)).toContain("consolidate");
  });

  test("enabled: the judge key on claude-code, sonnet despite --model opus", async () => {
    const plan = await buildCliRoutePlan({
      ...params,
      materialityEnabled: true,
    });
    const judge = plan.steps.find((s) => s.stepKey === MATERIALITY_STEP_KEY);
    expect(judge?.route.backend).toBe("claude-code");
    expect(judge?.route.modelSnapshot).toBe("sonnet");
  });
});

// model-profiles S3 in production: only the bundled set (source "default")
// routes by the profile; every set a person points at keeps its frontmatter.
// The agents' frontmatter says haiku, which the `claude` profile never does,
// so the plan shows which of the two decided.
describe("the bundled-agents flag on the production plan (model-profiles S3)", () => {
  const seat = {
    value: "./prompts",
    layer: "repo" as const,
    dir: "/repo/.crysk",
  };
  const resolutions: Record<
    AgentsDirSource,
    Parameters<typeof resolveAgentsDirSetting>[0]
  > = {
    default: { cwd: "/work" },
    flag: { flag: "/custom/agents", cwd: "/work" },
    repo: { config: seat, cwd: "/work" },
    global: { config: { ...seat, layer: "global" }, cwd: "/work" },
    env: { env: "/env/agents", cwd: "/work" },
  };
  const spec = defaultReviewSpec();
  const haiku = new Map(
    spec.agents.map((a) => [
      a.key,
      parseAgentSource(
        `---\nname: ${a.key}\nmodel: haiku\neffort: low\n---\nbody\n`,
      ),
    ]),
  );

  for (const [source, input] of Object.entries(resolutions)) {
    test(`source ${source}`, async () => {
      const agents = resolveAgentsDirSetting(input);
      expect(agents.source).toBe(source as AgentsDirSource);
      const bundled = isBundledAgentsDir(agents);
      expect(bundled).toBe(source === "default");
      const plan = await buildCliRoutePlan({
        spec,
        options: {} as CliOptions,
        agentFiles: haiku,
        bundledAgents: bundled,
        profile: FALLBACK_PROFILE,
        summary: { enabled: false },
        consolidateEnabled: false,
      });
      const identities = new Set(
        plan.steps
          .filter((s) => s.role === "hunter" || s.role === "refuter")
          .map((s) => s.logicalIdentity),
      );
      expect([...identities].sort()).toEqual(
        bundled
          ? ["claude:opus-latest", "claude:sonnet-latest"]
          : ["claude:haiku-latest"],
      );
    });
  }
});

// PR mode resolves the Claude binary before every run. A plan with no
// claude-code route never starts it, and CI skips the Claude install for
// such runs (routing-claude=false), so its absence must not abort the run.
describe("claudeAuthorityRequired", () => {
  // No spec model: a spec's own model outranks `models` (S3).
  const agents = [{ key: "reliability", role: "hunter" as const }];

  test("no route plan: the legacy runner is the Claude CLI", () => {
    expect(claudeAuthorityRequired(undefined)).toBe(true);
  });

  test("a plan with a claude-code route needs the binary", () => {
    const plan = buildResolvedRoutePlan({
      agents,
      models: { default: ["claude:sonnet-latest"] },
    });
    expect(claudeAuthorityRequired(plan)).toBe(true);
  });

  test("a claude-code fallback needs the binary", () => {
    const plan = buildResolvedRoutePlan({
      agents,
      models: {
        default: ["opencode:openai/gpt-x", "claude:sonnet-latest"],
      },
    });
    expect(claudeAuthorityRequired(plan)).toBe(true);
  });

  test("an all-opencode plan does not", () => {
    const plan = buildResolvedRoutePlan({
      agents,
      models: { default: ["opencode:openai/gpt-x"] },
    });
    expect(claudeAuthorityRequired(plan)).toBe(false);
  });
});
