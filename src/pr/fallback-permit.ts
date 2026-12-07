// Whether a run may move to its fallback Claude credential (S3 of
// odd/tasks/claude-credential-fallback.md): decided once, at plan time, so the
// "decided once at run start" of claude-credential.ts survives a switch.
//
// WHY the metered gates: a run on a subscription passes no size ceiling and no
// platform dollar limit (resolveCiSizeLimits turns both off for it, and
// evaluatePlatformLimits never skips it). Moving that run to an API key
// without asking them again would bill per token a PR nothing ever priced. So
// a move TO an API key is permitted only when the same PR would also have
// been admitted had it started on the key: the metered size limits, and the
// platform's dollar limits over the roles that would bill the key. A move to a
// subscription bills nothing per token, so it needs no gate.
//
// Pure: every input is resolved by the shell (plan.ts, target.ts).

import {
  evaluatePlatformLimits,
  type ModelRoleBilling,
  resolveCiSizeLimits,
} from "#ci/gates";
import type { PlatformLimits } from "#ci/platform-limits";
import type { ClaudeCredentialKind } from "#review/preflight";
import { sizeGateConfig } from "#review/size-gate";

export type FallbackPermit =
  | { readonly permitted: true }
  | { readonly permitted: false; readonly reason: string };

export function claudeFallbackPermit(input: {
  readonly to: ClaudeCredentialKind;
  readonly isCi: boolean;
  // `/crysk review` (CI) or an operator's `--force`: "run this one anyway"
  // clears the size gate and the platform limits for the run, so it clears
  // them for its fallback too.
  readonly force: boolean;
  // The PR's size after exclusions (the run's own size gate verdict).
  readonly effectiveLines: number;
  readonly effectiveFiles: number;
  readonly flags: { maxChangedLines?: number; maxChangedFiles?: number };
  readonly config:
    | { max_changed_lines?: number; max_changed_files?: number }
    | undefined;
  readonly limits: PlatformLimits | undefined;
  // Which roles would bill the key (modelRoleBilling over the fallback's env).
  readonly roleBilling: ModelRoleBilling | undefined;
}): FallbackPermit {
  if (input.to !== "api_key" || input.force) return { permitted: true };
  // A local run's size gate already applies the engine's limits whatever the
  // credential (only CI turns them off for a subscription), and a local run
  // reads no platform limits: the run that got this far passed both.
  if (!input.isCi) return { permitted: true };
  const metered = resolveCiSizeLimits({
    flags: input.flags,
    config: input.config,
    billingMode: "metered",
  });
  const gate = sizeGateConfig(
    {
      ...(metered.maxChangedLines === undefined
        ? {}
        : { maxChangedLines: metered.maxChangedLines }),
      ...(metered.maxChangedFiles === undefined
        ? {}
        : { maxChangedFiles: metered.maxChangedFiles }),
    },
    input.config,
  );
  if (gate.maxChangedLines > 0 && input.effectiveLines > gate.maxChangedLines) {
    return {
      permitted: false,
      reason: `the PR changes ${input.effectiveLines} lines, over the ${gate.maxChangedLines}-line limit for a review billed on an API key`,
    };
  }
  if (gate.maxChangedFiles > 0 && input.effectiveFiles > gate.maxChangedFiles) {
    return {
      permitted: false,
      reason: `the PR changes ${input.effectiveFiles} files, over the ${gate.maxChangedFiles}-file limit for a review billed on an API key`,
    };
  }
  const verdict = evaluatePlatformLimits({
    billingMode: "metered",
    limits: input.limits,
    ...(input.roleBilling === undefined
      ? {}
      : { roleBilling: input.roleBilling }),
  });
  if (!verdict.allowed) {
    return {
      permitted: false,
      reason:
        verdict.hit === "month-used-up"
          ? "the platform's monthly API limit is used up"
          : verdict.hit === "review-limit"
            ? "the review's estimate is over the platform's per-review limit"
            : "the review's estimate is over what the platform's monthly API limit leaves",
    };
  }
  return { permitted: true };
}
