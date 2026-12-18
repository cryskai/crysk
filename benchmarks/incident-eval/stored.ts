// What a stored replicate is worth for a case as it is written now.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type IncidentCase, reviewedCommit } from "./cases";

// stale: findings that belong to another commit than the case names now, or
// whose commit was never recorded. Reading them as the case's result is how a
// review of already fixed code passed for a miss.
export type StoredRun = "absent" | "current" | "stale";

export async function storedRun(
  runDir: string,
  c: IncidentCase,
): Promise<StoredRun> {
  if (!existsSync(path.join(runDir, "findings.json"))) return "absent";
  const record = path.join(runDir, "incident-run.json");
  if (!existsSync(record)) return "stale";
  // Runs from before cases had a `head` recorded only the merge they reviewed.
  const run = JSON.parse(await readFile(record, "utf8")) as {
    head?: string;
    merge?: string;
  };
  return (run.head ?? run.merge) === reviewedCommit(c) ? "current" : "stale";
}
