// What a failed `gh` call means for the caller: may it be tried again, and which class does the
// CI record carry. Pure except for the injected sleep.

import type { CliErrorClass } from "#ci/outcome";
import { log } from "#ui/primitives";
import { CliError } from "../errors";

// - rejected: HTTP 422. GitHub read the request and will not take it as it is.
// - rate_limited: GitHub asked this token to slow down.
// - transient: GitHub failed or never answered. A write may have landed all the same.
// - refused: everything else (a bad token, a missing permission, a missing resource). Trying again
//   gives the same answer.
export type GhFailureKind =
  | "rejected"
  | "rate_limited"
  | "transient"
  | "refused";

// The failures that carry no HTTP status: our own watchdog (gh() in pr.ts) and the network.
const NO_ANSWER =
  /timed out|i\/o timeout|error connecting|connection reset|connection refused|unexpected EOF|TLS handshake|no such host/i;

function ghHttpStatus(stderr: string): number | undefined {
  const match = /HTTP (\d{3})\b/.exec(stderr);
  return match === null ? undefined : Number(match[1]);
}

export function ghFailureKind(stderr: string): GhFailureKind {
  const status = ghHttpStatus(stderr);
  if (status === undefined) {
    return NO_ANSWER.test(stderr) ? "transient" : "refused";
  }
  // WHY the status alone: GitHub varies a 422's message by cause (a comment that could not anchor,
  // a leftover pending review) and does not reliably name which comment failed, so every 422 gets
  // the same recovery.
  if (status === 422) return "rejected";
  // WHY a 403 reads its text: GitHub answers a spent rate limit and a missing permission with
  // the same status, and only the first one is worth waiting for.
  if (status === 429 || (status === 403 && /rate limit/i.test(stderr))) {
    return "rate_limited";
  }
  return status >= 500 ? "transient" : "refused";
}

function ghErrorClass(stderr: string): CliErrorClass | undefined {
  const status = ghHttpStatus(stderr);
  if (status === undefined) return undefined;
  return ghFailureKind(stderr) === "rate_limited"
    ? { kind: "github", status, rateLimited: true }
    : { kind: "github", status };
}

// A `gh` call that failed. It names the record class, so the CI notice says GitHub failed and
// with which status instead of "unclassified".
export class GhCallError extends CliError {
  readonly failure: GhFailureKind;

  constructor(message: string, stderr: string) {
    const cls = ghErrorClass(stderr);
    super(message, cls === undefined ? {} : { cls });
    this.failure = ghFailureKind(stderr);
  }
}

// WHY a minute for a rate limit: GitHub counts created content per minute, and `gh api` does not
// print the Retry-After header. The review is already paid for, so the wait is cheap next to it.
const RETRY_DELAYS_MS: Readonly<
  Record<"rate_limited" | "transient", readonly number[]>
> = {
  transient: [10_000, 30_000],
  rate_limited: [60_000, 120_000],
};

// The wait before the next try, or undefined when there is no next try. `attempt` counts the
// failures before this one.
export function ghRetryDelayMs(
  failure: GhFailureKind,
  attempt: number,
): number | undefined {
  return failure === "transient" || failure === "rate_limited"
    ? RETRY_DELAYS_MS[failure][attempt]
    : undefined;
}

// Only for a call that is safe to repeat: a read, a PATCH, or a write that first looks for what an
// earlier try left behind.
export async function retryGh<T>(
  what: string,
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const delay =
        error instanceof GhCallError
          ? ghRetryDelayMs(error.failure, attempt)
          : undefined;
      if (delay === undefined) throw error;
      log(
        `${what} failed (${(error as Error).message}) — trying again in ${delay / 1000} s`,
      );
      await sleep(delay);
    }
  }
}
