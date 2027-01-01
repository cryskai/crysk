// Same-defect judge for the incident eval. The site window misreads in both
// directions: a finding on another defect lands within ±25 lines of the key,
// and the keyed defect reported at its other side (the caller, the catch, the
// client) lands outside it. A model reads every candidate the run produced
// against the defect as it was described before any run, plus the fix's diff,
// and says same, different or cannot-tell. Code still decides the outcome.
//   bun run benchmarks/incident-eval/judge.ts judge --arm <name> [options]  LIVE (cached)
//   bun run benchmarks/incident-eval/judge.ts cross --arm <name> [options]  LIVE (cached)
// options: --cases <file>  --defects <file> (default <home>/incidents/defects.json)
//          --case <id,id>  --replicates <n> (default 1)
// `cross` judges each case's candidates against ANOTHER case's defect; every
// "same" it prints is a judge false positive.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultEffortForRole } from "#model/catalog";
import type { FindingsDocument } from "#review/findings";
import {
  prepareSingleStepRunner,
  type SingleStepRunner,
  singleStepRoute,
} from "../../src/harness/single-step";
import { resolveRunClaudeCredential } from "../../src/security/claude-credential";
import { examDirs, git, mirrorOf } from "../hunter-exam/run-case";
import {
  type IncidentCase,
  parseIncidentCases,
  parseReplicates,
  selectCases,
} from "./cases";
import {
  candidatesOf,
  gradeIncident,
  gradeWith,
  type IncidentCandidate,
} from "./grade";
import { storedRun } from "./stored";

const JUDGE_MODEL = "sonnet";
const FIX_DIFF_MAX_LINES = 300;

export type Verdict = "same" | "different" | "cannot-tell";

export interface CandidateVerdict {
  candidate: number;
  verdict: Verdict;
  reason: string;
}

export interface DefectKey {
  defect: string;
  fix?: string | null;
}

export const JUDGE_SYSTEM = `You compare one known software defect with the claims a code reviewer made about the change that introduced it. For each claim, decide whether it reports this defect.

- same: the claim identifies the cause of this defect (the same wrong code and the same reason it is wrong), so the fix would resolve what the claim describes. It may use other words, point at another line of the same mechanism, or describe the defect from another side (the caller, the error path, the client), as long as the cause is the same.
- different: the claim is about another problem, even in the same file, function or lines, or it only shares a topic, a symptom or a variable with this defect while naming a different cause.
- cannot-tell: the claim is too vague to decide either way.

When you hesitate between same and different, answer different. Judge each claim on its own. Do not use tools; judge only the texts below.

Answer with one JSON object and nothing else:
{"verdicts":[{"candidate":<number>,"verdict":"same"|"different"|"cannot-tell","reason":"<one sentence>"}]}
with exactly one entry per claim.`;

export function judgePrompt(
  defect: string,
  fixDiff: string | undefined,
  candidates: readonly IncidentCandidate[],
): string {
  const fix =
    fixDiff === undefined || fixDiff.trim() === ""
      ? "(no fix diff available)"
      : `\`\`\`diff\n${fixDiff}\n\`\`\``;
  const claims = candidates
    .map((c, i) => `[${i}] ${c.path}:${c.line}\n${c.claim}`)
    .join("\n\n");
  return `Known defect:\n${defect}\n\nThe change that fixed it:\n${fix}\n\nReviewer claims:\n${claims}`;
}

export function candidateKey(c: IncidentCandidate): string {
  return `${c.kind}|${c.id ?? ""}|${c.path}|${c.line}|${c.claim}`;
}

export function parseVerdicts(
  finalText: string,
  nCandidates: number,
): CandidateVerdict[] {
  const text = finalText.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start)
    throw new Error("judge returned no JSON object");
  const parsed: unknown = JSON.parse(text.slice(start, end + 1));
  const rows = (parsed as { verdicts?: unknown }).verdicts;
  if (!Array.isArray(rows)) throw new Error("judge JSON missing verdicts");
  const out = new Map<number, CandidateVerdict>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const candidate = Number(r.candidate);
    const verdict = r.verdict;
    if (
      !Number.isInteger(candidate) ||
      candidate < 0 ||
      candidate >= nCandidates
    )
      continue;
    if (
      verdict !== "same" &&
      verdict !== "different" &&
      verdict !== "cannot-tell"
    )
      continue;
    out.set(candidate, {
      candidate,
      verdict,
      reason: typeof r.reason === "string" ? r.reason : "",
    });
  }
  // A missing verdict is an infra failure, never a silent "different".
  if (out.size !== nCandidates) {
    throw new Error(
      `judge gave ${out.size} verdicts for ${nCandidates} claims`,
    );
  }
  return [...out.values()].sort((a, b) => a.candidate - b.candidate);
}

// Tests and lockfiles say little about the defect and crowd out the code.
export function isContextFile(file: string): boolean {
  return /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[a-z]+$|(^|\/)(yarn\.lock|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml)$/.test(
    file,
  );
}

async function fixDiffOf(
  c: IncidentCase,
  fix: string | null | undefined,
): Promise<string | undefined> {
  if (!fix) return undefined;
  const mirror = await mirrorOf(
    { repo: c.repo, commit: fix },
    examDirs().repos,
  );
  const files = (await git(mirror, ["diff", "--name-only", `${fix}^1`, fix]))
    .split("\n")
    .filter((f) => f !== "" && !isContextFile(f));
  if (files.length === 0) return undefined;
  const diff = await git(mirror, [
    "diff",
    "-U3",
    `${fix}^1`,
    fix,
    "--",
    ...files,
  ]);
  const lines = diff.split("\n");
  return lines.length <= FIX_DIFF_MAX_LINES
    ? diff
    : `${lines.slice(0, FIX_DIFF_MAX_LINES).join("\n")}\n[... ${lines.length - FIX_DIFF_MAX_LINES} more lines]`;
}

interface Options {
  arm?: string;
  cases?: string;
  defects?: string;
  caseIds?: string[];
  replicates: number;
}

function parseOptions(args: string[]): Options {
  const opts: Options = { replicates: 1 };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--arm") opts.arm = value;
    else if (flag === "--cases") opts.cases = value;
    else if (flag === "--defects") opts.defects = value;
    else if (flag === "--case") opts.caseIds = value.split(",");
    else if (flag === "--replicates") opts.replicates = parseReplicates(value);
    else throw new Error(`unknown option ${flag}`);
    i += 1;
  }
  if (!opts.arm || !/^[a-z0-9][a-z0-9.-]{1,60}$/.test(opts.arm)) {
    throw new Error("--arm <name> required");
  }
  return opts;
}

function home(): string {
  return path.dirname(examDirs().runs);
}

class Judge {
  private runner: SingleStepRunner | undefined;
  private root: string | undefined;
  readonly cacheDir = path.join(home(), "incident-judge");

  async verdicts(
    defect: string,
    fixDiff: string | undefined,
    candidates: readonly IncidentCandidate[],
  ): Promise<CandidateVerdict[]> {
    if (candidates.length === 0) return [];
    const prompt = judgePrompt(defect, fixDiff, candidates);
    const key = createHash("sha256")
      .update(`${JUDGE_MODEL}\n${JUDGE_SYSTEM}\n${prompt}`)
      .digest("hex")
      .slice(0, 24);
    const cached = path.join(this.cacheDir, `${key}.json`);
    if (existsSync(cached)) {
      return JSON.parse(await readFile(cached, "utf8")) as CandidateVerdict[];
    }
    if (this.runner === undefined) {
      this.root = mkdtempSync(path.join(tmpdir(), "incident-judge-"));
      this.runner = await prepareSingleStepRunner({
        workspaceRoot: this.root,
        route: singleStepRoute({ key: "incident-judge" }, JUDGE_MODEL),
        claudeRun: resolveRunClaudeCredential({}),
      });
    }
    const tmp = mkdtempSync(path.join(this.root as string, "j-"));
    const systemPromptPath = path.join(tmp, "system.md");
    const mcpConfigPath = path.join(tmp, "mcp.json");
    writeFileSync(systemPromptPath, JUDGE_SYSTEM);
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }));
    chmodSync(systemPromptPath, 0o600);
    const result = await this.runner.run({
      name: `judge-${key}`,
      systemPromptPath,
      prompt,
      tools: [],
      mcpConfigPath,
      model: JUDGE_MODEL,
      effort: defaultEffortForRole("other"),
      cwd: tmp,
      outPath: path.join(tmp, "out.json"),
      timeoutMs: 5 * 60 * 1000,
      maxAttempts: 2,
      parse: (finalText) => parseVerdicts(finalText, candidates.length),
    });
    if (result.status !== "ok" || result.output === undefined) {
      throw new Error(`judge failed: ${result.stderrTail.slice(-300)}`);
    }
    const out = result.output as CandidateVerdict[];
    await mkdir(this.cacheDir, { recursive: true });
    await writeFile(cached, JSON.stringify(out, null, 1));
    return out;
  }

  async dispose(): Promise<void> {
    await this.runner?.dispose();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== "judge" && command !== "cross") {
    console.error("usage: judge.ts judge|cross --arm <name> [options]");
    return 2;
  }
  const opts = parseOptions(rest);
  const casesPath = opts.cases ?? path.join(home(), "incidents", "cases.json");
  const defectsPath =
    opts.defects ?? path.join(home(), "incidents", "defects.json");
  const all = parseIncidentCases(await readFile(casesPath, "utf8")).cases;
  const cases = selectCases(all, opts.caseIds);
  const keys = (
    JSON.parse(await readFile(defectsPath, "utf8")) as {
      defects: Record<string, DefectKey>;
    }
  ).defects;
  for (const c of all) {
    if (keys[c.id] === undefined) throw new Error(`no defect key for ${c.id}`);
  }

  const judge = new Judge();
  const diffs = new Map<string, string | undefined>();
  const diffOf = async (c: IncidentCase) => {
    if (!diffs.has(c.id)) diffs.set(c.id, await fixDiffOf(c, keys[c.id]?.fix));
    return diffs.get(c.id);
  };
  let errors = 0;
  let crossSame = 0;
  let crossPairs = 0;
  try {
    for (const c of cases) {
      for (let k = 1; k <= opts.replicates; k += 1) {
        const runDir = path.join(
          home(),
          "incident-runs",
          opts.arm as string,
          c.id,
          `r${k}`,
        );
        const findingsPath = path.join(runDir, "findings.json");
        const state = await storedRun(runDir, c);
        if (state === "absent") {
          console.log(`${c.id.padEnd(24)} r${k} not-run`);
          continue;
        }
        if (state === "stale") {
          errors += 1;
          console.log(
            `${c.id.padEnd(24)} r${k} stale: not a review of the commit the case names now`,
          );
          continue;
        }
        const doc = JSON.parse(
          await readFile(findingsPath, "utf8"),
        ) as FindingsDocument;
        const candidates = candidatesOf(doc);
        // cross: the next case in the FULL list, so a --case subset still
        // pairs every case with a defect it does not hold.
        const keyCase =
          command === "cross"
            ? (all[
                (all.findIndex((x) => x.id === c.id) + 1) % all.length
              ] as IncidentCase)
            : c;
        let verdicts: CandidateVerdict[];
        try {
          verdicts = await judge.verdicts(
            (keys[keyCase.id] as DefectKey).defect,
            await diffOf(keyCase),
            candidates,
          );
        } catch (error) {
          errors += 1;
          console.log(
            `${c.id.padEnd(24)} r${k} judge-error ${String(error).slice(0, 160)}`,
          );
          continue;
        }
        const same = new Set(
          verdicts.filter((v) => v.verdict === "same").map((v) => v.candidate),
        );
        if (command === "cross") {
          crossPairs += candidates.length;
          crossSame += same.size;
          console.log(
            `${c.id.padEnd(24)} vs ${keyCase.id.padEnd(24)} same=${same.size}/${candidates.length}`,
          );
          for (const v of verdicts.filter((v) => v.verdict === "same")) {
            console.log(`    [${v.candidate}] ${v.reason}`);
          }
          continue;
        }
        // gradeWith rebuilds the candidate list, so match by identity
        // fields, never by object reference.
        const sameKeys = new Set(
          [...same].map((n) =>
            candidateKey(candidates[n] as IncidentCandidate),
          ),
        );
        const judged = gradeWith(doc, (cand) =>
          sameKeys.has(candidateKey(cand)),
        );
        const windowed = gradeIncident(c.sites, doc);
        const flag = judged.outcome === windowed.outcome ? " " : "*";
        console.log(
          `${flag} ${c.id.padEnd(24)} ${c.stratum.padEnd(10)} r${k} window=${windowed.outcome.padEnd(11)} judged=${judged.outcome}${judged.finding_id ? `:${judged.finding_id}` : ""}`,
        );
        await writeFile(
          path.join(runDir, "judge.json"),
          JSON.stringify(
            {
              model: JUDGE_MODEL,
              key_case: keyCase.id,
              outcome: judged,
              window_outcome: windowed,
              verdicts: verdicts.map((v) => ({
                ...v,
                kind: candidates[v.candidate]?.kind,
                id: candidates[v.candidate]?.id,
                path: candidates[v.candidate]?.path,
                line: candidates[v.candidate]?.line,
              })),
            },
            null,
            1,
          ),
        );
      }
    }
  } finally {
    await judge.dispose();
  }
  if (command === "cross") {
    console.log(
      `cross: ${crossSame} same of ${crossPairs} claims (every one is a judge false positive)`,
    );
  }
  if (errors > 0) console.log(`errors (not verdicts): ${errors}`);
  return errors > 0 ? 1 : 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(String(error));
      process.exit(1);
    },
  );
}
