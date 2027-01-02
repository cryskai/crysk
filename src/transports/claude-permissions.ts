// What a reviewing agent may read, as Claude CLI flags.
//
// `dontAsk` refuses every call nothing allows, and the CLI allows the file
// tools inside the working directory on its own, resolving symlinks first.
// `bypassPermissions` allowed them everywhere: agents searched the home folder
// for installed packages, and on a runner could read whatever else is there,
// while quoting code written by the pull request's author.
//
// Never name Read, Grep or Glob under --allowedTools: a bare name allows the
// tool on any path. MCP tools need naming, or `dontAsk` refuses them.
export function claudePermissionArgs(step: {
  readonly tools: readonly string[];
  readonly readDirs?: readonly string[];
}): string[] {
  const mcp = step.tools.filter((tool) => tool.startsWith("mcp__"));
  return [
    "--permission-mode",
    "dontAsk",
    ...(mcp.length > 0 ? ["--allowedTools", mcp.join(",")] : []),
    ...(step.readDirs ?? []).flatMap((dir) => ["--add-dir", dir]),
  ];
}
