// Incident eval: does a review of the pull request that introduced a real
// defect put a blocking finding at the defect's site?
//   bun run benchmarks/incident-eval/eval.ts plan  --arm <name> [options]   $0
//   bun run benchmarks/incident-eval/eval.ts run   --arm <name> [options]   LIVE
//   bun run benchmarks/incident-eval/eval.ts score --arm <name> [options]   $0
//   bun run benchmarks/incident-eval/eval.ts where
// options: --cases <file> (default <home>/incidents/cases.json)
//          --case <id,id>  --split dev|holdout  --replicates <n> (default 1)

import { closeSync, existsSync, openSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { FindingsDocument } from "#review/findings";
import { examDirs, git, mirrorOf, removeTree } from "../hunter-exam/run-case";
import {
  casesDigest,
  type IncidentCase,
  type IncidentCaseFile,
  parseIncidentCases,
  type Split,
  siteHolds,
  splitOf,
} from "./cases";
import { gradeIncident } from "./grade";

const ARM_PATTERN = /^[a-z0-9][a-z0-9.-]{1,60}$/;
const STRATA = ["pre-crysk", "post-crysk"] as const;
const SUBCOMMANDS = ["plan", "run", "score", "where"] as const;

class UsageError extends Error {}

// The first non-empty line after a "Merge pull request #N from ..." subject,
// else the subject itself with a trailing " (#N)" removed.
export function prTitle(message: string): string {
  const lines = message.split("\n");
  const subject = (lines[0] ?? "").trim();
  if (/^Merge pull request #\d+ from \S+/.test(subject)) {
    const body = lines
      .slice(1)
      .map((line) => line.trim())
      .find((line) => line !== "");
    return body ?? "";
  }
  return subject.replace(/ \(#\d+\)$/, "").trim();
}

function homeDir(): string {
  return path.dirname(examDirs().runs);
}

function runsRoot(): string {
  return path.join(homeDir(), "incident-runs");
}

function defaultCasesPath(): string {
  return path.join(homeDir(), "incidents", "cases.json");
}

function runDirOf(arm: string, caseId: string, replicate: number): string {
  return path.join(runsRoot(), arm, caseId, `r${replicate}`);
}

function findingsPathOf(runDir: string): string {
  return path.join(runDir, "findings.json");
}

interface Options {
  arm?: string;
  cases?: string;
  caseIds?: string[];
  split?: Split;
  replicates: number;
}

function parseOptions(args: string[]): Options {
  const opts: Options = { replicates: 1 };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i] ?? "";
    const value = args[i + 1];
    const takeValue = (): string => {
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`${flag} needs a value`);
      }
      i += 1;
      return value;
    };
    switch (flag) {
      case "--arm":
        opts.arm = takeValue();
        break;
      case "--cases":
        opts.cases = takeValue();
        break;
      case "--case": {
        const ids = takeValue()
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id !== "");
        if (ids.length === 0) throw new UsageError("--case lists no ids");
        opts.caseIds = ids;
        break;
      }
      case "--split": {
        const split = takeValue();
        if (split !== "dev" && split !== "holdout") {
          throw new UsageError(`--split must be dev or holdout, got ${split}`);
        }
        opts.split = split;
        break;
      }
      case "--replicates": {
        const n = Number(takeValue());
        if (!Number.isInteger(n) || n < 1) {
          throw new UsageError("--replicates must be a positive integer");
        }
        opts.replicates = n;
        break;
      }
      default:
        throw new UsageError(`unknown option ${flag}`);
    }
  }
  return opts;
}

function requireArm(opts: Options): string {
  if (opts.arm === undefined || !ARM_PATTERN.test(opts.arm)) {
    throw new UsageError(`--arm is required and must match ${ARM_PATTERN}`);
  }
  return opts.arm;
}

interface Selection {
  casesPath: string;
  raw: string;
  file: IncidentCaseFile;
  cases: IncidentCase[];
}

async function loadSelection(opts: Options): Promise<Selection> {
  const casesPath = opts.cases ? path.resolve(opts.cases) : defaultCasesPath();
  const raw = await readFile(casesPath, "utf8");
  const file = parseIncidentCases(raw);
  let cases = file.cases;
  if (opts.caseIds) {
    const known = new Set(file.cases.map((c) => c.id));
    for (const id of opts.caseIds) {
      if (!known.has(id)) throw new UsageError(`unknown case id ${id}`);
    }
    cases = cases.filter((c) => opts.caseIds?.includes(c.id));
  }
  if (opts.split) {
    const split = opts.split;
    cases = cases.filter((c) => splitOf(c.id) === split);
  }
  return { casesPath, raw, file, cases };
}

function shortstatLines(shortstat: string): number {
  const insertions = /(\d+) insertions?\(\+\)/.exec(shortstat);
  const deletions = /(\d+) deletions?\(-\)/.exec(shortstat);
  return (
    (insertions ? Number(insertions[1]) : 0) +
    (deletions ? Number(deletions[1]) : 0)
  );
}

interface ReviewRange {
  mirror: string;
  base: string;
  head: string;
}

// The two commits a case reviews, after checking that the head still holds the
// defect at every site. A case with its own `head` starts where that commit
// left the target branch: the merge's first parent may have moved on since.
async function reviewRange(c: IncidentCase): Promise<ReviewRange> {
  const repos = examDirs().repos;
  const mirror = await mirrorOf({ repo: c.repo, commit: c.merge }, repos);
  let base = `${c.merge}^1`;
  let head = c.merge;
  if (c.head !== undefined) {
    await mirrorOf({ repo: c.repo, commit: c.head }, repos);
    head = c.head;
    base = (await git(mirror, ["merge-base", `${c.merge}^1`, head])).trim();
  }
  for (const site of c.sites) {
    const text = await git(mirror, ["show", `${head}:${site.path}`]);
    if (!siteHolds(site, text)) {
      throw new Error(
        `${head.slice(0, 9)} does not hold the defect at ${site.path}:${site.start_line}`,
      );
    }
  }
  return { mirror, base, head };
}

async function changedLines(c: IncidentCase): Promise<number> {
  const { mirror, base, head } = await reviewRange(c);
  const shortstat = await git(mirror, ["diff", "--shortstat", base, head]);
  return shortstatLines(shortstat);
}

async function exportTree(
  mirror: string,
  rev: string,
  dest: string,
): Promise<void> {
  const proc = Bun.spawn(
    [
      "sh",
      "-c",
      'set -o pipefail; git -C "$1" archive "$2" | tar -x -C "$3"',
      "sh",
      mirror,
      rev,
      dest,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`archive ${rev} failed (${code}): ${stderr}`);
  }
}

// The engine's own per-repository state, as the repository had it then: a
// historical config names prompt sets that no longer exist, and an old
// gotchas scaffold fails today's fill-it-in gate. The eval measures the engine
// as it is now, so both directories go, from both sides, and are never part
// of the change; the repository's root review instructions stay.
const ENGINE_DIRS = [".prhero", ".crysk"];

async function dropEngineConfig(repo: string): Promise<void> {
  for (const dir of ENGINE_DIRS) {
    await rm(path.join(repo, dir), { recursive: true, force: true });
  }
}

interface RunOutcome {
  exitCode: number;
  wallMs: number;
}

async function runOne(
  c: IncidentCase,
  arm: string,
  replicate: number,
): Promise<RunOutcome> {
  const { mirror, base, head } = await reviewRange(c);
  await mkdir(examDirs().work, { recursive: true });
  const tmp = await mkdtemp(path.join(examDirs().work, "w-"));
  try {
    const repo = path.join(tmp, "repo");
    await mkdir(repo);
    await git(repo, ["init", "-q"]);
    await git(repo, ["config", "user.email", "reviewer@localhost"]);
    await git(repo, ["config", "user.name", "reviewer"]);
    await git(repo, ["config", "commit.gpgsign", "false"]);

    await exportTree(mirror, base, repo);
    await dropEngineConfig(repo);
    // -f: a file the project tracks despite its .gitignore must not drop out
    // of one side and show up as a change the pull request never made.
    await git(repo, ["add", "-A", "-f"]);
    await git(repo, ["commit", "-q", "--no-verify", "-m", "base"]);

    for (const entry of await readdir(repo)) {
      if (entry === ".git") continue;
      await rm(path.join(repo, entry), { recursive: true, force: true });
    }
    await exportTree(mirror, head, repo);
    await dropEngineConfig(repo);
    // -f: a file the project tracks despite its .gitignore must not drop out
    // of one side and show up as a change the pull request never made.
    await git(repo, ["add", "-A", "-f"]);
    const message = await git(mirror, ["log", "-1", "--format=%B", c.merge]);
    const title = prTitle(message) || "change";
    await git(repo, ["commit", "-q", "--no-verify", "-m", title]);

    const runDir = runDirOf(arm, c.id, replicate);
    await mkdir(runDir, { recursive: true });
    const engineRoot = path.resolve(import.meta.dir, "../..");
    const startedAt = new Date().toISOString();
    const logFd = openSync(path.join(runDir, "review.log"), "w");
    const t0 = Date.now();
    let exitCode: number;
    try {
      const proc = Bun.spawn(
        [
          "bun",
          path.join(engineRoot, "src/cli.ts"),
          "review",
          "--repo",
          repo,
          "--base",
          "HEAD~1",
          "--head",
          "HEAD",
          "--two-dot",
          "--out",
          runDir,
          "--yes",
        ],
        { cwd: engineRoot, stdout: logFd, stderr: logFd },
      );
      exitCode = await proc.exited;
    } finally {
      closeSync(logFd);
    }
    const wallMs = Date.now() - t0;

    const engineSha = (await git(engineRoot, ["rev-parse", "HEAD"])).trim();
    const engineDirty =
      (await git(engineRoot, ["status", "--porcelain"])).trim() !== "";
    await writeFile(
      path.join(runDir, "incident-run.json"),
      `${JSON.stringify(
        {
          case_id: c.id,
          arm,
          replicate,
          pr: c.pr,
          merge: c.merge,
          head,
          base,
          engine_sha: engineSha,
          engine_dirty: engineDirty,
          exit_code: exitCode,
          wall_ms: wallMs,
          started_at: startedAt,
        },
        null,
        2,
      )}\n`,
    );
    return { exitCode, wallMs };
  } finally {
    await removeTree(tmp);
  }
}

async function plan(opts: Options): Promise<void> {
  const arm = requireArm(opts);
  const { raw, file, cases } = await loadSelection(opts);
  console.log(`cases digest ${casesDigest(raw)} version ${file.version}`);
  let stored = 0;
  let toBuy = 0;
  for (const c of cases) {
    let lines: number | string;
    try {
      lines = await changedLines(c);
    } catch (error) {
      lines = "?";
      console.error(
        `  ${c.id}: changed lines unavailable: ${errorText(error)}`,
      );
    }
    let caseStored = 0;
    for (let k = 1; k <= opts.replicates; k += 1) {
      if (existsSync(findingsPathOf(runDirOf(arm, c.id, k)))) caseStored += 1;
    }
    const caseToBuy = opts.replicates - caseStored;
    stored += caseStored;
    toBuy += caseToBuy;
    console.log(
      `${c.id} ${c.stratum} ${splitOf(c.id)} pr#${c.pr} lines=${lines} stored=${caseStored}/${opts.replicates} buy=${caseToBuy}`,
    );
  }
  console.log(
    `totals: cases=${cases.length} replicates stored=${stored} to buy=${toBuy}`,
  );
  console.log(`LIVE runs to buy: ${toBuy}`);
}

async function run(opts: Options): Promise<void> {
  const arm = requireArm(opts);
  const { cases } = await loadSelection(opts);
  let total = 0;
  let ok = 0;
  for (const c of cases) {
    for (let k = 1; k <= opts.replicates; k += 1) {
      if (existsSync(findingsPathOf(runDirOf(arm, c.id, k)))) continue;
      total += 1;
      try {
        const { exitCode, wallMs } = await runOne(c, arm, k);
        const present = existsSync(findingsPathOf(runDirOf(arm, c.id, k)));
        if (exitCode === 0 && present) ok += 1;
        console.log(
          `${c.id} r${k} exit=${exitCode} ${(wallMs / 1000).toFixed(1)}s findings.json ${present ? "yes" : "no"}`,
        );
      } catch (error) {
        console.log(`${c.id} r${k} failed: ${errorText(error)}`);
      }
    }
  }
  console.log(`done: ${ok}/${total}`);
}

interface ScoredReplicate {
  replicate: number;
  outcome: string;
  finding_id?: string;
  path?: string;
  line?: number;
}

async function score(opts: Options): Promise<void> {
  const arm = requireArm(opts);
  const { raw, file, cases } = await loadSelection(opts);
  const rows: Array<{
    id: string;
    stratum: string;
    split: Split;
    pr: number;
    replicates: ScoredReplicate[];
  }> = [];
  for (const c of cases) {
    const replicates: ScoredReplicate[] = [];
    for (let k = 1; k <= opts.replicates; k += 1) {
      const dir = runDirOf(arm, c.id, k);
      if (existsSync(findingsPathOf(dir))) {
        const doc = JSON.parse(
          await readFile(findingsPathOf(dir), "utf8"),
        ) as FindingsDocument;
        const grade = gradeIncident(c.sites, doc);
        replicates.push({
          replicate: k,
          outcome: grade.outcome,
          finding_id: grade.finding_id,
          path: grade.path,
          line: grade.line,
        });
      } else if (existsSync(path.join(dir, "incident-run.json"))) {
        replicates.push({ replicate: k, outcome: "no-output" });
      } else {
        replicates.push({ replicate: k, outcome: "not-run" });
      }
    }
    rows.push({
      id: c.id,
      stratum: c.stratum,
      split: splitOf(c.id),
      pr: c.pr,
      replicates,
    });
  }

  const header = [
    "id".padEnd(28),
    "stratum".padEnd(11),
    "split".padEnd(8),
    ...Array.from({ length: opts.replicates }, (_, i) => `r${i + 1}`),
  ];
  console.log(header.join(" | "));
  for (const row of rows) {
    const cells = row.replicates.map((r) =>
      r.finding_id ? `${r.outcome}:${r.finding_id}` : r.outcome,
    );
    console.log(
      [
        row.id.padEnd(28),
        row.stratum.padEnd(11),
        row.split.padEnd(8),
        ...cells,
      ].join(" | "),
    );
  }

  const headline: Array<Record<string, unknown>> = [];
  for (let k = 1; k <= opts.replicates; k += 1) {
    const counts: Record<string, number> = {};
    const perStratum: Record<string, { blocking: number; of: number }> = {};
    for (const s of STRATA) perStratum[s] = { blocking: 0, of: 0 };
    for (const row of rows) {
      const outcome = row.replicates[k - 1]?.outcome ?? "not-run";
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      if (outcome === "not-run") continue;
      const bucket = perStratum[row.stratum];
      if (!bucket) continue;
      bucket.of += 1;
      if (outcome === "blocking") bucket.blocking += 1;
    }
    console.log(
      `r${k} outcomes: ${
        Object.entries(counts)
          .map(([o, n]) => `${o}=${n}`)
          .join(" ") || "none"
      }`,
    );
    for (const s of STRATA) {
      const b = perStratum[s] ?? { blocking: 0, of: 0 };
      console.log(`r${k} ${s} blocking@site ${b.blocking}/${b.of}`);
    }
    headline.push({ replicate: k, counts, perStratum });
  }

  await mkdir(examDirs().reports, { recursive: true });
  const reportPath = path.join(
    examDirs().reports,
    `incident-${arm}-${Date.now()}.json`,
  );
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        arm,
        generated_at: new Date().toISOString(),
        cases_digest: casesDigest(raw),
        version: file.version,
        replicates: opts.replicates,
        headline,
        rows,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`report: ${reportPath}`);
}

function where(opts: Options): void {
  const casesPath = opts.cases ? path.resolve(opts.cases) : defaultCasesPath();
  console.log(`home: ${homeDir()}`);
  console.log(`runsRoot: ${runsRoot()}`);
  console.log(
    `cases: ${casesPath} (${existsSync(casesPath) ? "exists" : "missing"})`,
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (!command || !(SUBCOMMANDS as readonly string[]).includes(command)) {
      throw new UsageError(`expected one of: ${SUBCOMMANDS.join(", ")}`);
    }
    const opts = parseOptions(rest);
    switch (command) {
      case "plan":
        await plan(opts);
        break;
      case "run":
        await run(opts);
        break;
      case "score":
        await score(opts);
        break;
      case "where":
        where(opts);
        break;
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage: ${error.message}`);
      return 64;
    }
    console.error(`error: ${errorText(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2));
}
