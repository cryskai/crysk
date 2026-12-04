// The OpenCode versions this engine is qualified against, in a leaf module.
// transport-registry.ts re-exports them; the credential broker and the
// admission checks import them from here, because transport-registry already
// imports the broker and an import back would be a cycle.
export const SUPPORTED_OPENCODE_SDK_VERSION = "1.18.25" as const;
export const SUPPORTED_OPENCODE_SERVER_VERSION = "1.18.30" as const;
