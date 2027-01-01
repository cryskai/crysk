import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { engineIdentity } from "#git/identity";
import { localReviewSpec } from "#review/preflight";
import { profilePromptSet } from "#review/prompt-set";
import { PROFILE_PROMPT_FILES } from "../src/asset-manifest";
import {
  deriveEngineIdentity,
  isNpxCacheInvocation,
  NPX_REGISTRATION_REFUSED,
  resolveBundledFilePath,
  resolveEngineAssets,
  selfInvocation,
} from "../src/assets";

describe("resolveBundledFilePath", () => {
  test("normalizes Bun hashed file imports against the bundle, never process.cwd()", () => {
    const bundleDir = path.resolve("bundle-output", "dist");
    const emitted = "./summarizer-zca44nxa.md";
    expect(resolveBundledFilePath(emitted, bundleDir)).toBe(
      path.join(bundleDir, "summarizer-zca44nxa.md"),
    );
    const absolute = path.join(bundleDir, "consolidate-ac0mnfyj.md");
    expect(resolveBundledFilePath(absolute, "/unrelated")).toBe(absolute);
  });
});

describe("resolveEngineAssets", () => {
  test("returns populated assets in dev mode with existing paths", () => {
    const assets = resolveEngineAssets();
    expect(assets.mode).toBe("dev");
    expect(assets.version).toBeDefined();
    expect(assets.version.length).toBeGreaterThan(0);

    for (const packagedPath of [
      assets.consolidatePromptPath,
      assets.materialityPromptPath,
      assets.findingCheckPromptPath,
      assets.wholeChangePromptPath,
      assets.summarizerPromptPath,
      assets.verifierPromptPath,
      ...Object.values(assets.bundledAgentFiles),
    ]) {
      expect(path.isAbsolute(packagedPath)).toBe(true);
    }

    // Consolidate, materiality, summarizer and verifier paths exist
    expect(existsSync(assets.consolidatePromptPath)).toBe(true);
    expect(existsSync(assets.materialityPromptPath)).toBe(true);
    expect(existsSync(assets.findingCheckPromptPath)).toBe(true);
    expect(existsSync(assets.summarizerPromptPath)).toBe(true);
    expect(existsSync(assets.verifierPromptPath)).toBe(true);

    // Bundled agent files all exist on disk
    expect(Object.keys(assets.bundledAgentFiles).length).toBe(2);
    for (const [logicalName, filePath] of Object.entries(
      assets.bundledAgentFiles,
    )) {
      expect(typeof logicalName).toBe("string");
      expect(existsSync(filePath)).toBe(true);
    }

    // Triage skill files all exist on disk
    expect(Object.keys(assets.triageSkillFiles).sort()).toEqual(
      [
        "SKILL.md",
        "adjudicator.md",
        "dismissal.md",
        "fix-the-class.md",
        "gate-rules.md",
        "playbook.md",
      ].sort(),
    );
    for (const [logicalName, filePath] of Object.entries(
      assets.triageSkillFiles,
    )) {
      expect(typeof logicalName).toBe("string");
      expect(existsSync(filePath)).toBe(true);
    }

    // CI setup skill files all exist on disk. The OpenCode operator
    // procedure and admission refs must ship with SKILL.md/playbook.md.
    expect(Object.keys(assets.ciSetupSkillFiles).sort()).toEqual(
      [
        "SKILL.md",
        "playbook.md",
        "assets/workflow.yml",
        "references/ci-admission.md",
        "references/ci-operations.md",
        "references/opencode-ci.md",
      ].sort(),
    );
    for (const [logicalName, filePath] of Object.entries(
      assets.ciSetupSkillFiles,
    )) {
      expect(typeof logicalName).toBe("string");
      expect(existsSync(filePath)).toBe(true);
    }

    // General pr-hero skill: SKILL.md stub + playbook.md, present on disk.
    expect(Object.keys(assets.generalSkillFiles).sort()).toEqual(
      ["SKILL.md", "playbook.md"].sort(),
    );
    for (const filePath of Object.values(assets.generalSkillFiles)) {
      expect(existsSync(filePath)).toBe(true);
    }

    // PR creation skill: SKILL.md stub + playbook.md, present on disk.
    expect(Object.keys(assets.prSkillFiles).sort()).toEqual(
      ["SKILL.md", "playbook.md"].sort(),
    );
    for (const filePath of Object.values(assets.prSkillFiles)) {
      expect(existsSync(filePath)).toBe(true);
    }

    // defaultAgentsDir is populated in dev mode and points to existing directory
    expect(assets.defaultAgentsDir).toBeDefined();
    expect(existsSync(assets.defaultAgentsDir ?? "")).toBe(true);
  });

  test("manifest <-> prompts/default/ parity (build-time bidirectional check)", () => {
    const assets = resolveEngineAssets();
    const defaultDir = path.resolve(import.meta.dir, "../prompts/default");
    expect(existsSync(defaultDir)).toBe(true);

    const onDiskEntries = readdirSync(defaultDir).filter((file) => {
      // PROVENANCE.md and directories or non-md files are not agent files
      return file.endsWith(".md") && file !== "PROVENANCE.md";
    });

    const manifestEntries = Object.keys(assets.bundledAgentFiles);

    // Assert parity in both directions
    const missingInManifest = onDiskEntries.filter(
      (f) => !manifestEntries.includes(f),
    );
    const missingOnDisk = manifestEntries.filter(
      (f) => !onDiskEntries.includes(f),
    );

    expect(missingInManifest).toEqual([]);
    expect(missingOnDisk).toEqual([]);
    expect(manifestEntries.sort()).toEqual(onDiskEntries.sort());
  });

  // model-profiles S4: a profile's prompt set reaches the compiled binary only
  // through an explicit manifest import, so every file under prompts/profiles
  // must be in PROFILE_PROMPT_FILES, at its own path, and nothing else.
  test("manifest <-> prompts/profiles/ parity, every override overriding a default file", () => {
    const assets = resolveEngineAssets();
    const profilesDir = path.resolve(import.meta.dir, "../prompts/profiles");
    const onDisk = existsSync(profilesDir)
      ? readdirSync(profilesDir, { recursive: true, encoding: "utf8" })
          .filter((entry) => entry.endsWith(".md"))
          .map((entry) => path.join(profilesDir, entry))
          .sort()
      : [];
    const inManifest = Object.entries(PROFILE_PROMPT_FILES)
      .flatMap(([set, files]) =>
        Object.entries(files).map(([file, filePath]) => {
          // Dev mode: a manifest import is the file's own path on disk.
          expect(filePath).toBe(path.join(profilesDir, set, file));
          return filePath;
        }),
      )
      .sort();
    expect(inManifest).toEqual(onDisk);
    for (const set of Object.keys(PROFILE_PROMPT_FILES)) {
      expect(() =>
        profilePromptSet(
          { id: set, promptSet: set },
          Object.keys(assets.bundledAgentFiles),
        ),
      ).not.toThrow();
    }
  });

  test("manifest-loaded set satisfies localReviewSpec() (every logical name, nothing extra)", () => {
    const assets = resolveEngineAssets();
    const spec = localReviewSpec();
    const specFiles = spec.agents.map((a) => a.file).sort();
    const manifestFiles = Object.keys(assets.bundledAgentFiles).sort();

    expect(manifestFiles).toEqual(specFiles);
  });
});

describe("selfInvocation", () => {
  test("returns absolute bun binary and absolute cli.ts in dev mode", () => {
    const inv = selfInvocation();
    expect(inv.command).toBe(process.execPath);
    expect(path.isAbsolute(inv.command)).toBe(true);
    expect(inv.args).toHaveLength(1);
    expect(inv.args[0]).toBe(path.resolve(import.meta.dir, "../src/cli.ts"));
    expect(existsSync(inv.args[0])).toBe(true);
  });
});

describe("isNpxCacheInvocation", () => {
  test("is true for a bun binary under npx's _npx cache", () => {
    expect(
      isNpxCacheInvocation({
        command: "/Users/x/.npm/_npx/ab12/node_modules/bun/bin/bun.exe",
        args: [],
      }),
    ).toBe(true);
  });

  test("is true when an argument points into npx's _npx cache", () => {
    expect(
      isNpxCacheInvocation({
        command: "/usr/local/bin/bun",
        args: ["/home/x/.npm/_npx/ab12/node_modules/pr-hero/src/cli.ts"],
      }),
    ).toBe(true);
  });

  test("is true for a Windows npm cache path", () => {
    expect(
      isNpxCacheInvocation({
        command: "bun.exe",
        args: [
          "C:\\Users\\x\\AppData\\Local\\npm-cache\\_npx\\ab12\\node_modules\\pr-hero\\src\\cli.ts",
        ],
      }),
    ).toBe(true);
  });

  test("is false for a global install", () => {
    expect(
      isNpxCacheInvocation({
        command: "/usr/local/bin/bun",
        args: ["/usr/local/lib/node_modules/pr-hero/src/cli.ts"],
      }),
    ).toBe(false);
  });

  test("is false for a directory that only starts with _npx", () => {
    expect(
      isNpxCacheInvocation({
        command: "/opt/_npxfoo/bin/bun",
        args: ["/opt/_npxfoo/pr-hero/src/cli.ts"],
      }),
    ).toBe(false);
  });

  test("the refusal message names the fix", () => {
    expect(NPX_REGISTRATION_REFUSED).toContain("npm i -g crysk");
  });
});

// ---------------------------------------------------------------------------
// C4 O-0 — the engine identity has to be able to change
// ---------------------------------------------------------------------------

describe("deriveEngineIdentity", () => {
  test("carries the revision so two engines are distinguishable", () => {
    // The reason this obligation exists: `version` is read from package.json,
    // which has said 0.1.0 since the scaffold commit. Every run this engine
    // ever wrote reports the same engine, so an artifact could not tell a
    // pre-C4 review from a post-C4 one — and the Martian baseline is ratified
    // as valid across engine versions only on condition the frontier is
    // annotated. A field that never changes annotates nothing.
    expect(
      deriveEngineIdentity(
        { name: "pr-hero", version: "1.0.0" },
        { ok: true, stdout: "961acef\n" },
      ),
    ).toEqual({ name: "pr-hero", version: "1.0.0", revision: "961acef" });
  });

  test("omits revision rather than inventing one when git cannot answer", () => {
    // A tarball install or a checkout without git still has to run a review.
    // Refusing to start over a provenance string would trade a paid review for
    // a field, and "unknown" would be a value that sorts and compares like a
    // real commit.
    expect(
      deriveEngineIdentity(
        { name: "pr-hero", version: "1.0.0" },
        { ok: false, stdout: "" },
      ),
    ).toEqual({ name: "pr-hero", version: "1.0.0" });
  });

  test("treats an empty stdout on a zero exit as no revision", () => {
    // git can exit 0 and say nothing. An empty `revision: ""` in an artifact
    // reads as a commit whose name is the empty string.
    expect(
      deriveEngineIdentity(
        { name: "pr-hero", version: "1.0.0" },
        {
          ok: true,
          stdout: "  \n",
        },
      ).revision,
    ).toBeUndefined();
  });

  test("falls back on a package.json missing its own fields", () => {
    expect(deriveEngineIdentity({}, { ok: false, stdout: "" })).toEqual({
      name: "pr-hero",
      version: "0.0.0",
    });
  });
});

// The compiled binary's half of C4 O-0. `detectAssetMode()` reads
// `import.meta.dir`, which under `bun test` always reports "dev", so the
// compiled branch is unreachable without injecting the assets — which is
// exactly how a binary that died with `ENOENT: /$bunfs/package.json` on
// every `upgrade` walked past the whole suite.
describe("engineIdentity", () => {
  const assets = resolveEngineAssets();

  test("compiled mode takes the baked version and names no revision", async () => {
    // The revision assertion is the one that proves the spawn was SKIPPED
    // rather than merely tolerated: this checkout is a git repository, so a
    // compiled branch that still shelled out would come back with a real sha.
    expect(
      await engineIdentity({
        ...assets,
        mode: "compiled",
        version: "9.9.9-baked",
      }),
    ).toEqual({ name: "pr-hero", version: "9.9.9-baked" });
  });

  test("the version is the assets' version, never a second package.json read", async () => {
    const identity = await engineIdentity({ ...assets, version: "1.2.3-seam" });
    expect(identity.name).toBe("pr-hero");
    expect(identity.version).toBe("1.2.3-seam");
  });
});
