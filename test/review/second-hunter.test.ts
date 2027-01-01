import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadEffectiveConfig } from "#config/config";
import {
  profileRoute,
  resolveProfile,
  SECOND_HUNTER_KEY,
  withSecondHunter,
} from "#model/profiles";
import { buildResolvedRoutePlan } from "#model/routing";
import {
  agentFilePath,
  localReviewSpec,
  SECOND_HUNTER_FILE,
} from "#review/preflight";
import { isBundledAgentsDir } from "#review/route-preflight";
import { loadRunConfig, resolvePromptSet } from "#review/run";
import { reviewNeedsClaude } from "../../src/doctor";

// `second_hunter`: a second hunter on another model, with its own prompt, reads
// the change as a whole beside the general one, and neither is split.

const AGENT = "---\nname: ok\nmodel: opus\n---\nbody\n";

describe("the spec", () => {
  test("off, it is today's; on, it adds the hunter and stops splitting", () => {
    expect(localReviewSpec({}, false)).toEqual(localReviewSpec({}));
    const spec = localReviewSpec({}, true);
    expect(spec.agents.map((a) => a.key)).toEqual([
      "general",
      SECOND_HUNTER_KEY,
      "refuter",
    ]);
    expect(spec.hunterBatchFiles).toBeUndefined();
    expect(spec.hunterBatchLines).toBeUndefined();
  });

  test("a batch knob the person set still splits", () => {
    const spec = localReviewSpec({ CRYSK_HUNTER_BATCH_FILES: "7" }, true);
    expect(spec.hunterBatchFiles).toBe(7);
  });
});

describe("a run", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "crysk-second-hunter-"));
    home = path.join(root, "home");
    mkdirSync(path.join(home, ".crysk"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  let warnings: string[] = [];
  async function run(config: Record<string, unknown>, agentsDir?: string) {
    warnings = [];
    writeFileSync(
      path.join(home, ".crysk", "config.json"),
      JSON.stringify(config),
    );
    const { profile } = await loadRunConfig({
      root,
      home,
      configFlag: undefined,
      options: {},
    });
    const loaded = await loadEffectiveConfig({ root, home });
    const set = await resolvePromptSet(
      agentsDir === undefined ? {} : { agents: agentsDir },
      loaded,
      { profile },
      (line) => warnings.push(line),
    );
    const plan = buildResolvedRoutePlan({
      agents: set.spec.agents,
      models: loaded.effective.models,
      profile,
      bundledAgents: isBundledAgentsDir(set.agents),
      frontmatterModel: (key) => set.agentFiles.get(key)?.model,
    });
    const models = Object.fromEntries(
      plan.steps.map((s) => [s.stepKey, s.logicalIdentity]),
    );
    return { set, models, profile };
  }

  test("runs opus and sonnet at high, each on its own prompt", async () => {
    const { set, models, profile } = await run({ second_hunter: true });
    expect(models["hunter-general"]).toBe("claude:opus-latest");
    expect(models["hunter-whole-change"]).toBe("claude:sonnet-latest");
    for (const key of ["general", SECOND_HUNTER_KEY]) {
      expect(profileRoute(profile, `hunter.${key}`).effort).toBe("high");
    }
    const body = (key: string) => set.agentFiles.get(key)?.body ?? "";
    expect(body(SECOND_HUNTER_KEY)).toContain("Whole-Change Hunter");
    expect(body("general")).not.toBe(body(SECOND_HUNTER_KEY));
    // Same set name as before, a fingerprint of its own.
    const off = await run({});
    expect(off.set.promptSet.name).toBe(set.promptSet.name);
    expect(off.set.promptSet).not.toEqual(set.promptSet);
    expect(off.models["hunter-whole-change"]).toBeUndefined();
  });

  test("models.hunter.whole-change moves it", async () => {
    const { models } = await run({
      second_hunter: true,
      models: { "hunter.whole-change": ["claude:haiku-latest"] },
    });
    expect(models["hunter-whole-change"]).toBe("claude:haiku-latest");
    expect(models["hunter-general"]).toBe("claude:opus-latest");
  });

  test("its model is ignored with one warning in a review that does not run it", async () => {
    const models = { "hunter.whole-change": ["claude:haiku-latest"] };
    for (const config of [
      { models },
      { models, second_hunter: false },
      { models, second_hunter: true, profile: "openai" },
    ]) {
      const off = await run(config);
      expect(off.models["hunter-whole-change"]).toBeUndefined();
      expect(warnings).toEqual([
        "models.hunter.whole-change is ignored: this review does not run the second hunter (second_hunter)",
      ]);
    }
    await run({ models, second_hunter: true });
    expect(warnings).toEqual([]);
  });

  test("a person's prompt directory keeps its files and need not hold the new one", async () => {
    const dir = path.join(root, "agents");
    mkdirSync(dir);
    for (const { file } of localReviewSpec({}).agents) {
      writeFileSync(path.join(dir, file), AGENT);
    }
    const { set } = await run({ second_hunter: true }, dir);
    expect(agentFilePath(set.agents, "deep-review-general.md")).toBe(
      path.join(dir, "deep-review-general.md"),
    );
    expect(agentFilePath(set.agents, SECOND_HUNTER_FILE)).not.toContain(dir);
    expect(set.agentFiles.get(SECOND_HUNTER_KEY)?.model).toBe("sonnet");
    expect(set.agents.source).toBe("flag");
    expect(set.promptSet.name).toBe("agents");
  });

  test("a profile with no measured second hunter runs as if it were off", async () => {
    const openai = resolveProfile("openai");
    expect(withSecondHunter(openai)).toBe(openai);
    const { set } = await run({ second_hunter: true, profile: "openai" });
    expect(set.spec).toEqual(localReviewSpec());
  });
});

test("doctor asks for Claude when only the second hunter needs it", () => {
  const openCode = ["opencode:openai/gpt-6.1-terra"];
  const input = {
    models: {
      "hunter.general": openCode,
      refuter: openCode,
      consolidate: openCode,
      summary: openCode,
    },
    materialityGate: false,
    env: {},
  };
  expect(reviewNeedsClaude(input)).toBe(false);
  expect(reviewNeedsClaude({ ...input, secondHunter: true })).toBe(true);
});
