// The CLI's writer for cli.json (odd/tasks/agent-first-ci.md, T2c). In action mode
// (CRYSK_OUTCOME_DIR set) it leaves the record the publisher reads. Without it,
// it does nothing and prints nothing, so local and watcher runs stay byte-identical.
//
// It never throws: the review's own result is not the record's to block. A write
// that cannot land prints one line, and the publisher then reads an earlier record
// or none at all. The write goes through the trigger's atomic writer, so the
// publisher never reads a half-written file.
//
// The record names what was DELIVERED, and the first, most specific writer wins.
// Before any of them, just before the CLI posts its pending hold, it writes a progress
// record instead: reviewing, which names the head the lock is on (recordReviewing,
// called from src/pr/plan.ts). It is progress, not an outcome, so every outcome
// below overwrites it.
// - hunters-failed: recordPipelineOutcome (src/pr/review-pr.ts), when the pipeline
//   returns with every hunter failed. Nothing was delivered, so it is a record of its own.
// - skipped: publishCiSkip (src/pr/admission.ts), once the notice is on the PR (or
//   the log line is printed, when posting is off).
// - reviewed: recordReviewDelivered, from publishRunOutcome (src/pr/publish-outcome.ts),
//   once the findings post completes, or once the artifacts exist when posting is off.
//   recordUnsettledStatus (src/pr/teardown.ts) may then add the final status a gate run
//   could not write, and it rewrites a reviewed record only.
// - error: a writer that catches a failure at its own step (a posting, a skip notice),
//   or writeFatalCliRecord for anything else.
// The pipeline finishing is not the review being delivered, and the commit status does
// not say delivery: its success phase means the pipeline finished without every hunter
// failing (its description is "review posted" or "review complete", or in gate mode a blocking count or a partial review). So the status and
// the record can differ. A posting that throws after a finished pipeline leaves the
// status success and the record error, and the publisher reports that error. The
// publisher posts its own status later under the same context ("crysk") when it
// knows the head, and that later status is the one GitHub shows.
// A failure after the pipeline returns and before delivery leaves no reviewed record,
// including a throw in the pipeline closure's finally or in the workflow group close.
//
// WHY ONLY BUILTINS (plus this directory's own builtins-only modules): the CLI
// imports this module, and the rule that keeps src/ci modules free of node_modules
// applies here too. outcome.ts and trigger.ts import nothing outside builtins.

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  actionsRunUrl,
  CLI_RECORD_FILE,
  type CliErrorClass,
  type CliRecord,
  CREDENTIAL_FALLBACK_FILE,
  type ErrorParams,
  type HunterFailureRecord,
  knownFailureCredential,
  knownOpenCodeFailureCause,
  knownTransportCause,
  PENDING_AT_FILE,
  parseCliRecord,
  RESOLVE_THREADS_FILE,
  RUN_DIR_FILE,
  resolveThreadIds,
  safeFailureDetail,
  safeModelName,
  safeProviderName,
  type UnsettledStatus,
} from "./outcome";
import { NODE_FS, writeRecordAtomically } from "./trigger";

export function writeCliRecord(
  record: CliRecord,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  const written = inheritProgressHead(record, dir);
  try {
    writeRecordAtomically(
      dir,
      CLI_RECORD_FILE,
      `${JSON.stringify(written)}\n`,
      NODE_FS,
    );
  } catch (error) {
    process.stderr.write(
      `crysk: could not write the outcome record: ${errnoCode(error)}\n`,
    );
  }
}

// WHY an outcome inherits the reviewing head (F002 on #330): the pending lock sits on
// the head the reviewing record names, and an outcome written after the hold may name
// no head of its own. The publisher would then answer on the trigger's head and leave
// the real lock pending. The reviewing record is this run's own statement of that head,
// so an outcome without one takes it. An outcome that names its head keeps its own.
function inheritProgressHead(record: CliRecord, dir: string): CliRecord {
  if (record.head_sha !== undefined || record.outcome === "reviewing") {
    return record;
  }
  const earlier = readEarlierRecord(dir);
  if (earlier?.outcome !== "reviewing" || earlier.head_sha === undefined) {
    return record;
  }
  return { ...record, head_sha: earlier.head_sha };
}

// The progress writer: src/pr/plan.ts calls it just before posting the pending hold, with
// the head that status is about to be posted on. It is written before the post, so no
// kill can leave a landed lock without a record. It is written whether or not the post
// lands, because the CLI tried to hold: the publisher must be able to tell this run's
// lock from a run that took none. A head that is not a 40-character lowercase SHA
// writes nothing, since the record would not parse, and the publisher reads an
// unparseable record as none.
export function recordReviewing(
  headSha: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const head = cliHeadField(headSha);
  if (head.head_sha === undefined) return;
  writeCliRecord({ v: 1, outcome: "reviewing", head_sha: head.head_sha }, env);
}

// The head field a record may name: 40 lowercase hex, or nothing, so the record still
// parses when the head is not one. The pipeline record and the delivery record share it.
export function cliHeadField(headSha: string): { head_sha?: string } {
  return /^[0-9a-f]{40}$/.test(headSha) ? { head_sha: headSha } : {};
}

// The per-hunter entries of a hunters-failed record. WHY each field is checked here and
// not left to the reader: a value the reader would refuse makes the whole record
// unreadable, and the publisher then reports no outcome at all. So a cause outside the
// vocabulary, or a provider, model or detail that is not a safe short string, is left out
// of its entry, and the entry still says that its hunter failed.
export function hunterFailureRecords(
  failures: readonly {
    readonly cause?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly detail?: string;
    readonly credential?: string;
    // Named like the pipeline's HunterFailure field, so its entries pass straight in; the
    // record spells it `opencode_cause`.
    readonly opencodeCause?: string;
  }[],
): HunterFailureRecord[] {
  return failures.map((failure) => {
    const entry: HunterFailureRecord = {};
    const cause = knownTransportCause(failure.cause);
    if (cause !== undefined) entry.cause = cause;
    const provider = safeProviderName(failure.provider);
    if (provider !== undefined) entry.provider = provider;
    const model = safeModelName(failure.model);
    if (model !== undefined) entry.model = model;
    const detail = safeFailureDetail(failure.detail);
    if (detail !== undefined) entry.detail = detail;
    const credential = knownFailureCredential(failure.credential);
    if (credential !== undefined) entry.credential = credential;
    const opencodeCause = knownOpenCodeFailureCause(failure.opencodeCause);
    if (opencodeCause !== undefined) entry.opencode_cause = opencodeCause;
    return entry;
  });
}

// SB3: the pending's own identity, written once it landed. The cancel settle compares the
// head's newest pending with this exact time, so it never overwrites another run's pending.
// Never throws, and writes nothing outside action mode.
export function recordPendingCreatedAt(
  createdAt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  try {
    writeRecordAtomically(dir, PENDING_AT_FILE, `${createdAt}\n`, NODE_FS);
  } catch (error) {
    process.stderr.write(
      `crysk: could not write the pending record: ${errnoCode(error)}\n`,
    );
  }
}

// The run directory's writer: src/pr/review-pr.ts calls it as soon as the directory
// exists, so a run that never reaches the run step's outputs (every hunter failed, a
// fatal error, a cancelled job) still names its files for the trace step
// (src/ci/platform-trace.ts). Never throws, and writes nothing outside action mode. A
// path with a line break writes nothing: the reader takes the first line.
export function recordRunDir(
  runDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "" || runDir === "" || /[\r\n]/.test(runDir)) return;
  try {
    writeRecordAtomically(dir, RUN_DIR_FILE, `${runDir}\n`, NODE_FS);
  } catch (error) {
    process.stderr.write(
      `crysk: could not write the run directory record: ${errnoCode(error)}\n`,
    );
  }
}

// #562: the refused-resolve writer. postInlineFindings (src/pr/pr.ts) calls it once after
// the verified-gone collapse loop, with the comment ids whose reply posted and whose thread
// resolve the workflow token was refused. The platform report step reads the file back and
// asks the platform to resolve those threads with the App's installation. An empty list
// writes nothing. Never throws, and writes nothing outside action mode.
export function recordResolveThreads(
  commentIds: readonly number[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  const ids = resolveThreadIds(commentIds);
  if (ids.length === 0) return;
  try {
    writeRecordAtomically(
      dir,
      RESOLVE_THREADS_FILE,
      `${JSON.stringify(ids)}\n`,
      NODE_FS,
    );
  } catch (error) {
    process.stderr.write(
      `crysk: could not write the refused thread resolves: ${errnoCode(error)}\n`,
    );
  }
}

// The credential fallback writer (odd/tasks/claude-credential-fallback.md S7): reviewPr calls
// it once its runner is disposed, with what ran on the fallback credential. The platform report
// step reads the file back (readCredentialFallback). Kinds and step names only, never a value.
// Never throws, and writes nothing outside action mode.
export function recordCredentialFallback(
  record: {
    readonly from: string;
    readonly to: string;
    readonly cause: "quota_exhausted";
    readonly steps: readonly string[];
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  try {
    writeRecordAtomically(
      dir,
      CREDENTIAL_FALLBACK_FILE,
      `${JSON.stringify(record)}\n`,
      NODE_FS,
    );
  } catch (error) {
    process.stderr.write(
      `crysk: could not write the credential fallback record: ${errnoCode(error)}\n`,
    );
  }
}

// The delivery writer: publishRunOutcome calls it once the review is delivered (see the
// header for which delivery point, and why). A run that did not deliver never calls it.
export function recordReviewDelivered(
  headSha: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  writeCliRecord({ v: 1, outcome: "reviewed", ...cliHeadField(headSha) }, env);
}

// The unsettled-status writer: src/pr/teardown.ts calls it when a gate run's final status
// write fails after the review was delivered. The review is delivered, so the record stays
// reviewed, and it gains the status the CLI could not write, so the publisher step later in
// the same job can post it. The head is the one that status was written for, since that is
// the head whose required check is still pending. Only a reviewed record takes it: an error
// or hunters-failed record keeps its own outcome, and a head that is not a SHA writes nothing.
// It never throws, like the other writers.
//
// The override cutoff rides on the same record (override_cutoff_ms), when the caller has one: the
// CLI computes it once for the run (overrideCutoffMs, src/ci/override.ts), and the publisher
// compares an override with it before it reposts, without re-deriving it. A cutoff that is not a
// positive safe integer is left out, since the reader would refuse the record.
//
// WHY the earlier record is read here: the writer must know the outcome it would overwrite,
// and the write above has no such check of its own.
export function recordUnsettledStatus(
  headSha: string,
  status: UnsettledStatus,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideCutoffMs?: number | null,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  const head = cliHeadField(headSha);
  if (head.head_sha === undefined) return;
  if (readEarlierRecord(dir)?.outcome !== "reviewed") return;
  const cutoff =
    overrideCutoffMs !== undefined &&
    overrideCutoffMs !== null &&
    Number.isSafeInteger(overrideCutoffMs) &&
    overrideCutoffMs > 0
      ? { override_cutoff_ms: overrideCutoffMs }
      : {};
  writeCliRecord(
    {
      v: 1,
      outcome: "reviewed",
      ...head,
      unsettled_status: status,
      ...cutoff,
    },
    env,
  );
}

// The fatal path's writer: the CLI's catches call this, never writeCliRecord. It keeps
// any terminal or error record this job already wrote, and writes its own error when
// there is none, when the file does not parse, or when the earlier record is reviewing.
// One line on stderr says which outcome was kept.
//
// WHY keep an error record too: the writer closest to the failure knows more than this
// top-level catch. A posting or a skip notice that threw has already named its step, and
// replacing that record with an unclassified error would discard the step.
//
// WHY a reviewing record is overwritten (F001 on #330): it is progress, not an outcome.
// The error replaces it, and writeCliRecord carries its head over, so the publisher
// answers on the head the lock is on.
//
// WHY no check that the record belongs to this job: the trigger clears cli.json at
// job start (clearStaleMarkers in trigger.ts), so a record present here was written
// by this job.
//
// `params` are the ones the throw site named (cliErrorParams, classify-error.ts). Only
// the values the record accepts are written: a provider or model that fails its check,
// or an empty string, is left out, so a bad value costs that detail, never the record.
export function writeFatalCliRecord(
  cls: CliErrorClass,
  env: Readonly<Record<string, string | undefined>> = process.env,
  params?: ErrorParams,
): void {
  const dir = env.CRYSK_OUTCOME_DIR ?? "";
  if (dir === "") return;
  const earlier = readEarlierRecord(dir);
  if (earlier !== undefined && earlier.outcome !== "reviewing") {
    process.stderr.write(
      `crysk: kept the recorded ${earlier.outcome} outcome; a later step failed\n`,
    );
    return;
  }
  const recorded = params === undefined ? undefined : recordParams(params);
  writeCliRecord(
    {
      v: 1,
      outcome: "error",
      cls,
      ...(recorded === undefined ? {} : { params: recorded }),
    },
    env,
  );
}

// The string params a fatal record may carry. Provider and model go through the
// record's own name checks; the others are names Crysk wrote (a backend, a step key,
// a CRYSK_* secret), kept when they are one non-empty line.
function recordParams(params: ErrorParams): ErrorParams | undefined {
  const out: ErrorParams = {};
  const provider = safeProviderName(params.provider);
  if (provider !== undefined) out.provider = provider;
  const model = safeModelName(params.model);
  if (model !== undefined) out.model = model;
  for (const key of ["backend", "step", "secret"] as const) {
    const value = safeFailureDetail(params[key]);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

// The record this job already wrote, or undefined when there is none, it cannot be
// read, or it does not parse. Never throws: the fatal path must not fail while it
// reports a failure.
function readEarlierRecord(dir: string): CliRecord | undefined {
  try {
    const text = readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8");
    return parseCliRecord(text);
  } catch {
    return undefined;
  }
}

// The errno code only (ENOENT, EACCES, ...). The message names the path, and the
// path does not belong in a runner log.
function errnoCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return "unknown";
  }
  const code = error.code;
  return typeof code === "string" && code !== "" ? code : "unknown";
}
