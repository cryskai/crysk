// The case list for the incident eval: real pull requests that introduced a
// defect, the defect sites, and how the key was proven. The split is fixed by a
// hash of the case id, so it cannot be chosen after seeing results.
//
// PURE: no I/O, no clock, no git.

import { createHash } from "node:crypto";

export class IncidentCaseError extends Error {}

// A wrong command line. Both commands refuse it: a value that selects nothing
// must not end as a success that did nothing.
export class UsageError extends Error {}

export function parseReplicates(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError("--replicates must be a positive integer");
  }
  return n;
}

export function selectCases(
  cases: IncidentCase[],
  ids: string[] | undefined,
): IncidentCase[] {
  if (ids === undefined) return cases;
  const known = new Set(cases.map((c) => c.id));
  for (const id of ids) {
    if (!known.has(id)) throw new UsageError(`unknown case id ${id}`);
  }
  return cases.filter((c) => ids.includes(c.id));
}

// The commit a review of this case must have read.
export function reviewedCommit(c: IncidentCase): string {
  return c.head ?? c.merge;
}

export type ProofKind = "m6" | "test" | "adjudicated";
export type Stratum = "pre-crysk" | "post-crysk";
export type Split = "dev" | "holdout";

export interface IncidentSiteSpec {
  path: string;
  start_line: number;
  end_line: number;
  // Text of the defective code, found inside the site's lines in the reviewed
  // tree. WHY: five cases once reviewed a merge that already held the fix made
  // inside the same pull request, and read as misses.
  contains: string;
}

export interface IncidentCase {
  id: string;
  repo: string;
  pr: number;
  merge: string;
  // The commit to review when the defect did not survive to the merge, because
  // the pull request fixed it before merging. Absent: the merge is reviewed.
  head?: string;
  sites: IncidentSiteSpec[];
  proof: ProofKind;
  stratum: Stratum;
  what: string;
}

export interface IncidentCaseFile {
  version: string;
  cases: IncidentCase[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,79}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const PROOFS: readonly ProofKind[] = ["m6", "test", "adjudicated"];
const STRATA: readonly Stratum[] = ["pre-crysk", "post-crysk"];

function must(condition: boolean, message: string): void {
  if (!condition) throw new IncidentCaseError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSite(raw: unknown, at: string): IncidentSiteSpec {
  must(isObject(raw), `${at} must be an object`);
  const s = raw as Record<string, unknown>;
  const int = (key: string): number => {
    const value = s[key];
    must(
      typeof value === "number" && Number.isInteger(value) && value > 0,
      `${at}.${key} must be a positive integer`,
    );
    return value as number;
  };
  must(
    typeof s.path === "string" && s.path.trim().length > 0,
    `${at}.path required`,
  );
  const path = s.path as string;
  // Repo-relative, same reason as floor-test: a bare filename never matches a
  // finding's path, so the case would be silently unscorable.
  must(
    path.includes("/"),
    `${at}.path must be repo-relative, got a bare filename: ${path}`,
  );
  must(!path.startsWith("/"), `${at}.path must not start with "/": ${path}`);
  const start = int("start_line");
  const end = int("end_line");
  must(end >= start, `${at}.end_line (${end}) is before start_line (${start})`);
  must(
    typeof s.contains === "string" && s.contains.trim().length > 0,
    `${at}.contains required`,
  );
  return {
    path,
    start_line: start,
    end_line: end,
    contains: s.contains as string,
  };
}

// Whether the reviewed tree still holds the defective code at this site. It
// proves the keyed lines are there, not that no guard was added elsewhere.
export function siteHolds(site: IncidentSiteSpec, fileText: string): boolean {
  return fileText
    .split("\n")
    .slice(site.start_line - 1, site.end_line)
    .join("\n")
    .includes(site.contains);
}

function parseCase(raw: unknown, i: number): IncidentCase {
  const at = `cases[${i}]`;
  must(isObject(raw), `${at} must be an object`);
  const c = raw as Record<string, unknown>;

  must(
    typeof c.id === "string" && ID_PATTERN.test(c.id),
    `${at}.id must match ${ID_PATTERN}: ${String(c.id)}`,
  );
  must(
    typeof c.repo === "string" && c.repo.trim().length > 0,
    `${at}.repo required`,
  );
  must(
    typeof c.pr === "number" && Number.isInteger(c.pr) && c.pr > 0,
    `${at}.pr must be a positive integer`,
  );
  must(
    typeof c.merge === "string" && COMMIT_PATTERN.test(c.merge),
    `${at}.merge must be 40 lowercase hex characters`,
  );
  must(
    c.head === undefined ||
      (typeof c.head === "string" && COMMIT_PATTERN.test(c.head)),
    `${at}.head must be 40 lowercase hex characters`,
  );
  must(Array.isArray(c.sites), `${at}.sites must be an array`);
  const rawSites = c.sites as unknown[];
  must(rawSites.length > 0, `${at}.sites must carry at least one site`);
  const sites = rawSites.map((site, j) => parseSite(site, `${at}.sites[${j}]`));
  must(
    typeof c.proof === "string" &&
      (PROOFS as readonly string[]).includes(c.proof),
    `${at}.proof must be one of ${PROOFS.join(", ")}`,
  );
  must(
    typeof c.stratum === "string" &&
      (STRATA as readonly string[]).includes(c.stratum),
    `${at}.stratum must be one of ${STRATA.join(", ")}`,
  );
  must(
    typeof c.what === "string" && c.what.trim().length > 0,
    `${at}.what required`,
  );

  return {
    id: c.id as string,
    repo: c.repo as string,
    pr: c.pr as number,
    merge: c.merge as string,
    ...(c.head === undefined ? {} : { head: c.head as string }),
    sites,
    proof: c.proof as ProofKind,
    stratum: c.stratum as Stratum,
    what: c.what as string,
  };
}

export function parseIncidentCases(raw: string): IncidentCaseFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new IncidentCaseError(
      `incident cases file is not valid JSON: ${(error as Error).message}`,
    );
  }
  must(isObject(parsed), "incident cases file must be a JSON object");
  const doc = parsed as Record<string, unknown>;
  must(
    typeof doc.version === "string" && doc.version.trim().length > 0,
    "incident cases file must carry a non-empty `version` string",
  );
  must(
    Array.isArray(doc.cases),
    "incident cases file must carry a `cases` array",
  );
  const rawCases = doc.cases as unknown[];
  must(rawCases.length > 0, "incident cases file carries no cases");

  const cases = rawCases.map((entry, i) => parseCase(entry, i));
  const ids = new Set(cases.map((c) => c.id));
  must(ids.size === cases.length, "incident case ids must be unique");

  return { version: doc.version as string, cases };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Hash-fixed split, about 75/25: first hex digit 0-b is dev, c-f is holdout.
export function splitOf(id: string): Split {
  const first = sha256Hex(id)[0];
  return first !== undefined && first >= "0" && first <= "b"
    ? "dev"
    : "holdout";
}

export function casesDigest(raw: string): string {
  return sha256Hex(raw).slice(0, 16);
}
