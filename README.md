# Codemode demo

An agent built on [Cloudflare Codemode](https://github.com/cloudflare/agents/tree/main/docs/codemode). Instead of a pile of separate tools, the model gets one, `codemode({ code })`. It writes TypeScript, and that code runs in a sandboxed Worker where a git MCP server appears as a typed `git` global. Commits pause until a person approves them.

```
Streamlit UI (ui/app.py)  ->  Worker + Chat agent (src/server.ts)  ->  Python git MCP server (:8000)
   approve / reject            Codemode runtime + sandbox
```

## How it works

When the model calls `git.git_commit`, the run stops and `/chat` returns `{ status: "paused", executionId, pending }`. The UI lists the action. Approve replays the same code, serves the earlier calls from the log and runs the commit for real. Reject ends the run.

Reads like fetching a staged diff run straight away. Only `git_commit` is gated.

Where things live:

- `src/server.ts` holds the `Chat` agent and the HTTP routes. `ask()` runs the model; the other methods wrap the runtime's approval calls.
- `src/gittools.codemode.ts` is `GitToolsConnector`, an `McpConnector` that exposes the MCP server as `git` and marks `git_commit` as requiring approval.
- `wrangler.jsonc` declares the `LOADER` binding that `DynamicWorkerExecutor` uses to start the sandbox.
- The codemode vite plugin adds the `CodemodeRuntime` export to `src/server.ts`. The runtime needs it for its Durable Object facet.

## Setup

You need Node, Python 3 and an [OpenRouter](https://openrouter.ai) API key. I haven't tested minimum versions; the venv here runs Python 3.11.

```bash
npm install
cp .dev.vars.example .dev.vars   # add your OPENROUTER_API_KEY

python3 -m venv .venv
.venv/bin/pip install -r ui/requirements.txt
```

### The git MCP server

The worker connects to `http://127.0.0.1:8000/mcp` over streamable-http, and the server needs a `git_commit` tool plus something that reads staged diffs. This repo doesn't include it, so start your own on port 8000 first. If it isn't up, the agent throws "MCP server git-tools is not ready" on the first request.

## Run

```bash
npm run dev                          # worker on http://localhost:5173
.venv/bin/streamlit run ui/app.py    # UI
```

Stage some changes in the repo the MCP server points at, then ask for something like "commit my staged changes with a good message".

## HTTP routes

Every route talks to one shared agent called `demo`, and none check auth. Anyone who can reach the worker can approve a commit, so keep it on localhost.

| Route | Method | What it does |
|---|---|---|
| `/chat` | POST `{message}` | Runs the model. Returns the text, the steps, token counts, and any actions this run left pending. |
| `/pending` | GET | Every paused run, old ones included. |
| `/approve` | POST `{executionId}` | Replays the run and executes the approved action. Returns `completed`, `paused` (another gated call) or `error`. |
| `/reject` | POST `{executionId, seq}` | Ends the run without rolling anything back. Returns `not_pending` if someone already handled it. |
| `/rollback` | POST `{executionId}` | Calls `revert` on applied actions that define one. `git_commit` doesn't, so a commit stays. |
| `/expire` | POST `{maxAgeMs?}` | Rejects paused runs older than `maxAgeMs`, 24 hours by default. |
| `/executions` | GET `?limit=` | The audit trail, newest first. |

## Configuration

`OPENROUTER_API_KEY` is required and goes in `.dev.vars`. `MODEL_ID` is optional and defaults to `openrouter/free`.

After you edit `wrangler.jsonc` or `.dev.vars`, run `npm run types` to regenerate `worker-configuration.d.ts`.

## Scripts

- `npm run dev` starts the worker locally.
- `npm run typecheck` runs `tsc --noEmit`.
- `npm run types` runs `wrangler types`.
- `npm run deploy` builds and deploys with Wrangler. The MCP URL is hard-coded to localhost, so a deployed worker can't reach it until you change `src/server.ts`.
