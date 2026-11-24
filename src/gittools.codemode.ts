import {
  ConnectorTool,
  McpConnectionLike,
  McpConnector,
} from "@cloudflare/codemode";

// The sandbox global the model calls, as in git.git_commit(...).
export const GIT_CONNECTOR_NAME = "git";
export const GIT_CONNECTOR_HINT =
  "Read staged git diffs and commit them (commit needs user approval). Call git.git_diff() before git.git_commit({ message }) so the message matches the changes. Always return the result, e.g. `return await git.git_diff();`, otherwise you get no output.";

// Exposes the Python git MCP server inside the sandbox. McpConnector turns each
// MCP tool into a typed method, so there is no per-tool code here.
export class GitToolsConnector extends McpConnector<Env> {
  constructor(
    // Inside a Durable Object this is DurableObjectState, which the base class accepts.
    ctx: DurableObjectState | ExecutionContext,
    env: Env,
    private conn: McpConnectionLike,
  ) {
    super(ctx, env);
  }

  name() {
    return GIT_CONNECTOR_NAME;
  }

  protected instructions(): string | undefined {
    return GIT_CONNECTOR_HINT;
  }

  // The agent already manages the MCP connection, so reuse it.
  protected createConnection(): Promise<McpConnectionLike> | McpConnectionLike {
    return this.conn;
  }

  // Called for every MCP tool. A gated call pauses the run until someone
  // approves it; everything else, like reading a diff, runs immediately.
  protected tool(name: string, t: ConnectorTool): ConnectorTool {
    return name === "git_commit" ? { ...t, requiresApproval: true } : t;
  }
}
