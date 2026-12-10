// The repository's loop policy, as the Crysk platform resolves it from the dashboard (the platform
// repository's odd/tasks/agent-loop-policy.md): whether `/crysk override` is allowed at all, and
// whether the review-loop agent may override or force a review without asking its user first.
//
// It travels: `/runs/token` answer (`loop_policy`) → the connect step's `loop-policy` output → the
// run step's CRYSK_PLATFORM_LOOP_POLICY → the payload of the summary's CI admission block → `crysk
// status`, which reads it from a bot's summary only and turns it into `policy.allows`.
//
// WHY its own field and never an engine config key: the engine refuses a config key it does not
// know (review/preflight.ts), and repositories run a moving tag, so a new key would fail every
// review on an older engine. A field the engine does not read is ignored instead.
//
// WHY the whole value drops on one bad field: `override_allowed: "false"` read field by field
// would fall back to `true`. Dropped, every value is the default, and the defaults are today's
// behaviour, where the agent asks. Never a failed exchange: the policy is advice to the agent;
// the platform enforces what it enforces on its own side.
//
// This module imports nothing, so the connect step (which runs before `bun install`) can load it.

export type AgentDecision = "ask" | "auto";

export interface LoopPolicy {
  // Whether `/crysk override` may unlock the gate on this repository. The platform refuses an
  // override when false; status only stops proposing one.
  readonly overrideAllowed: boolean;
  // Whether the agent may post `/crysk override` without its user's yes, on the rows status allows.
  readonly agentOverride: AgentDecision;
  // Whether the agent may post `/crysk review` without its user's yes, on the rows status allows.
  readonly agentForceReview: AgentDecision;
  // The most forced reviews one pull request may start, counted across its heads. The platform
  // enforces it only while agentForceReview is "auto"; status mirrors it.
  readonly forcedReviewLimit: number;
}

export const DEFAULT_LOOP_POLICY: LoopPolicy = {
  overrideAllowed: true,
  agentOverride: "ask",
  agentForceReview: "ask",
  forcedReviewLimit: 3,
};

// A hostile body cannot make the count meaningless: past this, a limit is no limit.
const MAX_FORCED_REVIEW_LIMIT = 1000;

const isDecision = (value: unknown): value is AgentDecision =>
  value === "ask" || value === "auto";

// The `/runs/token` field `{ override_allowed?, agent_override?, agent_force_review?,
// forced_review_limit? }`, or undefined when it is absent, not an object, or any present field is
// malformed. An absent field takes its default. `override_allowed: false` forces `agentOverride`
// to "ask" (an org's "auto" never outlives a repository that turned overrides off).
export function parseLoopPolicy(value: unknown): LoopPolicy | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const {
    override_allowed: overrideAllowed,
    agent_override: agentOverride,
    agent_force_review: agentForceReview,
    forced_review_limit: limit,
  } = value as Record<string, unknown>;
  if (overrideAllowed !== undefined && typeof overrideAllowed !== "boolean") {
    return undefined;
  }
  if (agentOverride !== undefined && !isDecision(agentOverride)) {
    return undefined;
  }
  if (agentForceReview !== undefined && !isDecision(agentForceReview)) {
    return undefined;
  }
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_FORCED_REVIEW_LIMIT)
  ) {
    return undefined;
  }
  const allowed = overrideAllowed ?? DEFAULT_LOOP_POLICY.overrideAllowed;
  return {
    overrideAllowed: allowed,
    agentOverride: allowed
      ? (agentOverride ?? DEFAULT_LOOP_POLICY.agentOverride)
      : "ask",
    agentForceReview: agentForceReview ?? DEFAULT_LOOP_POLICY.agentForceReview,
    forcedReviewLimit: limit ?? DEFAULT_LOOP_POLICY.forcedReviewLimit,
  };
}

// The policy in the response's own field names: what the connect step writes to its output and
// what the admission block's payload carries, so one parser reads both.
export function loopPolicyWire(policy: LoopPolicy): {
  override_allowed: boolean;
  agent_override: AgentDecision;
  agent_force_review: AgentDecision;
  forced_review_limit: number;
} {
  return {
    override_allowed: policy.overrideAllowed,
    agent_override: policy.agentOverride,
    agent_force_review: policy.agentForceReview,
    forced_review_limit: policy.forcedReviewLimit,
  };
}

export function serializeLoopPolicy(policy: LoopPolicy): string {
  return JSON.stringify(loopPolicyWire(policy));
}

// The run step's read of CRYSK_PLATFORM_LOOP_POLICY. Empty (a standalone run, an older platform)
// or malformed reads as no policy, and nothing is stamped.
export function readLoopPolicy(
  env: Readonly<Record<string, string | undefined>>,
): LoopPolicy | undefined {
  const text = env.CRYSK_PLATFORM_LOOP_POLICY;
  if (text === undefined || text === "") return undefined;
  try {
    return parseLoopPolicy(JSON.parse(text));
  } catch {
    return undefined;
  }
}
