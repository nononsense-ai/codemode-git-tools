import { generateText, stepCountIs } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  createCodemodeRuntime,
  DynamicWorkerExecutor,
} from "@cloudflare/codemode";
import { Agent, callable, getAgentByName, routeAgentRequest } from "agents";
import {
  GIT_CONNECTOR_HINT,
  GIT_CONNECTOR_NAME,
  GitToolsConnector,
} from "./gittools.codemode";
// The codemode vite plugin appends the CodemodeRuntime export (the Durable
// Object facet that holds the audit log and approvals) to this file.

export class Chat extends Agent<Env> {
  async onStart() {
    // Start the Python git server first. If it's down, the connection won't be
    // "ready" and codemode() throws with a message saying so.
    await this.addMcpServer("git-tools", "http://127.0.0.1:8000/mcp", {
      id: "git-tools",
    });
  }

  // One runtime per MCP connection. The connector holds on to the connection
  // object, so a reconnect gives us a new one and we have to rebuild.
  // Paused runs and the call log live in the facet's SQLite, not in this
  // handle, so rebuilding or a cold start loses nothing.
  private runtimeCache?: {
    conn: unknown;
    runtime: ReturnType<typeof createCodemodeRuntime>;
  };

  codemode() {
    const conn = this.mcp.mcpConnections["git-tools"];
    if (!conn || conn.connectionState !== "ready") {
      this.runtimeCache = undefined;
      throw new Error(
        `MCP server "git-tools" is not ready (state: ${conn?.connectionState ?? "missing"}). Is the Python server running on :8000 with --transport streamable-http?`,
      );
    }
    if (this.runtimeCache?.conn === conn) return this.runtimeCache.runtime;

    const runtime = createCodemodeRuntime({
      ctx: this.ctx,
      executor: new DynamicWorkerExecutor({ loader: this.env.LOADER }),
      connectors: [new GitToolsConnector(this.ctx, this.env, conn)],
    });
    this.runtimeCache = { conn, runtime };
    return runtime;
  }

  // The hint goes into the tool description, which the model always sees.
  // The connector's instructions() only show up when the model calls
  // codemode.describe(), so we keep both and share one constant.
  codemodeTool() {
    return this.codemode().tool({
      connectorHints: { [GIT_CONNECTOR_NAME]: GIT_CONNECTOR_HINT },
    });
  }

  // Defaults to OpenRouter's free router; set MODEL_ID in .dev.vars to pin a model.
  model() {
    const openrouter = createOpenRouter({
      apiKey: this.env.OPENROUTER_API_KEY,
    });
    return openrouter(this.env.MODEL_ID || "openrouter/free");
  }

  // Every paused run, including old ones. ask() scopes its own list instead.
  @callable() async listPending() {
    return await this.codemode().pending();
  }

  // Replays the paused run and runs the approved action for real. The result
  // is completed, paused again (another gated call) or error.
  @callable() async approve(executionId: string) {
    return await this.codemode().approve({ executionId });
  }

  // False means the action was no longer pending (approved, rejected or expired
  // elsewhere), so this call rejected nothing and the action may have run.
  @callable() async reject(executionId: string, seq: number) {
    return await this.codemode().reject({ executionId, seq });
  }

  // Calls `revert` on each applied action that defines one. git_commit has
  // none, so rolling back a commit changes nothing.
  @callable() async rollback(executionId: string) {
    await this.codemode().rollback({ executionId });
    return { status: "rolled_back", executionId };
  }

  // Marks paused runs older than maxAgeMs (24 hours by default) as rejected.
  @callable() async expirePaused(maxAgeMs?: number) {
    return await this.codemode().expirePaused({ maxAgeMs });
  }

  // The audit trail, newest first.
  @callable() async executions(limit?: number) {
    return await this.codemode().executions(limit);
  }

  // Runs one prompt through the model with the codemode tool. Returns a JSON
  // string, which crosses the Durable Object RPC boundary without surprises.
  async ask(message: string) {
    const started = Date.now();
    const result = await generateText({
      model: this.model(),
      messages: [{ role: "user", content: message }],
      tools: { codemode: this.codemodeTool() },
      stopWhen: stepCountIs(8),
    });
    // pending() without an id returns every paused run, so an old one would
    // make this request look paused. Ask only about the executions this
    // request started, read from the tool results.
    const runtime = this.codemode();
    const executionIds = new Set<string>();
    for (const step of result.steps) {
      for (const r of step.toolResults) {
        const out = (r as { output?: { executionId?: string } }).output;
        if (out?.executionId) executionIds.add(out.executionId);
      }
    }
    const pending = (
      await Promise.all([...executionIds].map((id) => runtime.pending(id)))
    ).flat();
    const elapsedMs = Date.now() - started;
    const stats = {
      elapsedMs,
      stepCount: result.steps.length,
      inputTokens: result.totalUsage.inputTokens,
      outputTokens: result.totalUsage.outputTokens,
      totalTokens: result.totalUsage.totalTokens,
    };
    console.log("[ask]", JSON.stringify(stats));
    return JSON.stringify({
      status: pending.length ? "paused" : "done",
      text: result.text,
      stats,
      steps: result.steps.map((s) => ({
        toolCalls: s.toolCalls,
        toolResults: s.toolResults,
      })),
      pending,
    });
  }
}

// Routes the demo UI calls. Everything else goes to the agents router.
const DEMO_PATHS = new Set([
  "/chat",
  "/pending",
  "/approve",
  "/reject",
  "/rollback",
  "/expire",
  "/executions",
]);

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    // Skip creating the agent stub for paths that don't need it.
    if (!DEMO_PATHS.has(url.pathname)) {
      return (
        (await routeAgentRequest(request, env)) ||
        new Response("Not found", { status: 404 })
      );
    }

    try {
      // Every client shares one agent, so everyone sees the same pending list.
      // Fine for a local demo; a real app would key this on a user or session.
      // None of these routes check auth either.
      const stub = await getAgentByName(env.Chat, "demo");

      if (url.pathname === "/chat" && request.method === "POST") {
        const { message } = (await request.json()) as { message: string };
        return new Response(await stub.ask(message), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname === "/pending") {
        return Response.json(await stub.listPending());
      }

      if (url.pathname === "/approve" && request.method === "POST") {
        const { executionId } = (await request.json()) as {
          executionId: string;
        };
        return Response.json(await stub.approve(executionId));
      }

      if (url.pathname === "/reject" && request.method === "POST") {
        const { executionId, seq } = (await request.json()) as {
          executionId: string;
          seq: number;
        };
        const rejected = await stub.reject(executionId, seq);
        return Response.json({ status: rejected ? "rejected" : "not_pending" });
      }

      if (url.pathname === "/rollback" && request.method === "POST") {
        const { executionId } = (await request.json()) as {
          executionId: string;
        };
        return Response.json(await stub.rollback(executionId));
      }

      if (url.pathname === "/expire" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          maxAgeMs?: number;
        };
        return Response.json(await stub.expirePaused(body.maxAgeMs));
      }

      if (url.pathname === "/executions") {
        const limit = Number(url.searchParams.get("limit")) || undefined;
        return Response.json(await stub.executions(limit));
      }

      return new Response("Not found", { status: 404 });
    } catch (e) {
      // Every route answers with JSON, so the UI can always call res.json().
      // A bad request body is the caller's fault; anything else (MCP server
      // down, runtime error) is reported as unavailable.
      const badBody = e instanceof SyntaxError;
      return Response.json(
        { status: "error", error: String(e) },
        { status: badBody ? 400 : 503 },
      );
    }
  },
} satisfies ExportedHandler<Env>;
