# Tessera Storage MCP (tessera-mcp)

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI agents storage on [Tessera](https://tessera.storage): upload, download, list, search, account and top-up tools.

It is a local **stdio** server. It keeps no state of its own and makes no network calls of its own — every tool shells out to the official `tessera` CLI on the machine it runs on.

There is also a **hosted (remote) HTTP mode** — see [Hosted (remote) endpoint](#hosted-remote-endpoint) below — for agents that cannot spawn a local process.

**Open — no credentials or OAuth needed to start.** Tools list before sign-in. The `tessera_signup` tool creates an account inside the session (no browser, no dashboard), and the feedback tool (`tessera_suggest_feature`) works signed out. The server answers MCP `initialize` + `tools/list`, and CI smoke-tests the tool contract against the real released `tessera` CLI on every push.

## Try online on Glama

[![tessera-mcp MCP server](https://glama.ai/mcp/servers/TesseraStorage/tessera-mcp/badges/score.svg)](https://glama.ai/mcp/servers/TesseraStorage/tessera-mcp)

See the [Glama listing](https://glama.ai/mcp/servers/TesseraStorage/tessera-mcp) to:

- browse the server's tools and check its quality score
- test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

## Requirements

- Node.js 18 or newer.
- The Tessera CLI installed on `PATH` (or set `TESSERA_BIN` to its path):

  ```
  curl -fsSL https://tessera.storage/install.sh | sh
  ```

- A Tessera account logged in on this machine (`tessera login`), or use the `tessera_signup` tool.

## Install / configure

Add it to any MCP client that supports stdio servers (Claude Desktop, Claude Code, Cursor, ...):

```json
{
  "mcpServers": {
    "tessera": {
      "command": "npx",
      "args": ["-y", "-p", "tessera-storage-mcp", "tessera-mcp"]
    }
  }
}
```

Or install globally and run `tessera-mcp`:

```
npm install -g tessera-storage-mcp
```

Or run it straight from GitHub without publishing to a registry:

```
npx -y github:TesseraStorage/tessera-mcp
```

or clone the repo and point your MCP client at `node /path/to/tessera-mcp/bin/tessera-mcp.js`.

## Tools

| Tool | Wraps | What it does |
| --- | --- | --- |
| `tessera_status` | `tessera status --json` | Whether the CLI has an account signed in and ready (funded), file count, stored bytes. |
| `tessera_whoami` | `tessera whoami --json` | Identity the CLI is logged in as. |
| `tessera_account` | `tessera account --json` | Account details and balance. |
| `tessera_list` | `tessera list [prefix] --json` | List stored files (paths, sizes, dates). |
| `tessera_upload` | `tessera upload <path> [--as <remote>] --json` | Upload a local file or folder. |
| `tessera_download` | `tessera download <path> [--out <file>]` | Download a stored file (SHA-256 verified) to a local path. |
| `tessera_find` | `tessera find <pattern> [--content] --json` | Search paths, optionally file contents. |
| `tessera_topup` | `tessera topup <amount> [--asset <code>] --json` | Start a top-up: returns a deposit address / invoice for the USD amount ($5–$10,000). |
| `tessera_suggest_feature` | — (HTTP, `POST /api/v1/feedback`) | Send feedback or a feature request to Tessera. Works without signing in; includes the session API key when known. |
| `tessera_signup` | `tessera signup --json` | Create an account and log in. Shows a one-time API key + recovery phrase; pass `secrets_file` to write them to a 0600 file. |
| `tessera_delete` | `tessera delete <path> [--purge] --yes` | Move a file/folder to trash, or delete permanently with `purge`. |

The CLI's required confirmation flag (`--yes` for `delete`) is added for you. `--json` output is pretty-printed when it parses as JSON; failures come back as tool errors (`isError: true`) with the CLI's stderr text.

New accounts start with a short trial (one upload up to 40 MiB and one download). After that trial upload and download, a $5 starter credit is granted for 30 days, one per email.

## Environment

- `TESSERA_BIN` — path or name of the `tessera` executable (default `tessera`).
- `TESSERA_MCP_TIMEOUT_MS` — per-call timeout in milliseconds (default `180000`).
- `TESSERA_FEEDBACK_URL` — override the feedback endpoint (default: the
  `billing_api_url` from the CLI config + `/feedback`, else
  `https://tessera.storage/api/v1/feedback`).
- `TESSERA_FEEDBACK_TIMEOUT_MS` — feedback call timeout in milliseconds (default `15000`).

## Hosted (remote) endpoint

`tessera-mcp-http` serves the same CLI-backed tools to remote MCP clients over the
MCP Streamable HTTP transport, so an agent can connect with a URL and headers instead
of spawning a local process. Run it with `tessera-mcp-http` (or `npm run start:http`);
it listens on `127.0.0.1:8137` at `/mcp` by default.

Because the server cannot see the caller's filesystem, the hosted tool set is
content-based instead of path-based: `tessera_put` takes the content itself (utf-8 or
base64, default cap 4 MiB per call) and `tessera_get` returns it (with optional
`offset`/`length`/`encoding`); `tessera_upload` / `tessera_download` are replaced by
those two. `tessera_signup`, `tessera_login`, `tessera_status`, `tessera_whoami`,
`tessera_account`, `tessera_list`, `tessera_find`, `tessera_delete`, `tessera_topup`
and `tessera_suggest_feature` are the same as the stdio tools.

Authentication: send the CLI's API key and recovery phrase as headers on requests —
`Authorization: Bearer tsk_...` and `X-Tessera-Phrase: <12-word recovery phrase>` — or
call `tessera_signup` inside a session to create an account (it returns the API key and
phrase once; save them and send them as headers next time). Each credential pair gets
its own isolated CLI config home under the accounts directory; the recovery phrase is
passed to the CLI on login and is not stored on disk. Missing credentials come back as
a tool error (`isError: true`) explaining the headers, not an HTTP 401.

Endpoints on the configured path: `POST` for JSON-RPC (stateful sessions via
`Mcp-Session-Id`, JSON responses), `GET` for the descriptor (or SSE when
`Accept: text/event-stream`), `DELETE` to end a session, `OPTIONS` for CORS preflight,
and `GET /healthz` for liveness.

The public endpoint is `https://tessera.storage/mcp`; see
[docs/hosted-mcp.md](docs/hosted-mcp.md) for a client guide (connect configs, headers,
a raw curl walkthrough, and the `tessera_suggest_feature` / `POST /api/v1/feedback`
path).

Hosted-mode environment:

- `TESSERA_MCP_HOST` (default `127.0.0.1`), `TESSERA_MCP_PORT` (default `8137`),
  `TESSERA_MCP_PATH` (default `/mcp`).
- `TESSERA_MCP_ACCOUNTS_DIR` — where per-credential CLI homes live (default
  `~/.cache/tessera-mcp/accounts`).
- `TESSERA_MCP_MAX_PUT_BYTES` (default `4194304`), `TESSERA_MCP_MAX_BODY_BYTES`
  (default `8388608`), `TESSERA_MCP_MAX_SESSIONS` (default `200`),
  `TESSERA_MCP_IDLE_MS` (default `1800000`), `TESSERA_MCP_REQUEST_TIMEOUT_MS`
  (default `240000`), `TESSERA_MCP_LOG=1` for one access line per request.

## Agent skills

[![skills.sh](https://skills.sh/b/TesseraStorage/tessera-mcp)](https://skills.sh/TesseraStorage/tessera-mcp)

Agent skills for Tessera live under `skills/`:

- `skills/tessera-storage/SKILL.md` — install the CLI, sign up, and upload / download / list / search files.
- `skills/durable-memory/SKILL.md` (+ `scripts/tessera-memory.sh`) — use Tessera as persistent memory for an agent across sessions.
- `skills/agent-routines/SKILL.md` (+ `scripts/tessera-routines.mjs`) — per-action checkpoints, transcript archives, shared blackboards, artifact offload, versioned capability libraries, approval ledgers, and recovery/exit kits.

They follow the [Agent Skills](https://agentskills.io) layout and ship as a Claude Code plugin
marketplace (see `.claude-plugin/marketplace.json`):

- Claude Code: `/plugin marketplace add TesseraStorage/tessera-mcp`, then `/plugin install tessera@tessera-skills`
- Any agent supported by the `skills` CLI: `npx skills add TesseraStorage/tessera-mcp`

The repository is also a Cursor plugin: `.cursor-plugin/plugin.json` bundles both skills
(`skills/`) and the MCP server definition (`mcp.json`), so Cursor clients get the tools and
the skills from one install.

## Development

```
npm install
npm test
```

The tests use stub CLIs (`test/fake-tessera.sh`, `test/fake-tessera-hosted.sh`,
`test/fake-routines-cli.mjs`) over real MCP client/server connections or helper subprocesses,
so they need no account or network. `npm run test:real-cli` runs the
same server against a real tessera binary (`TESSERA_BIN=/path/to/tessera`) and checks the CLI contract the server depends on — subcommand names, flag spellings,
exit codes and the not-logged-in error shape; the CI `real-cli-smoke` job downloads the latest
published release (SHA256SUMS-verified) and runs it. `scripts/proof-real-cli.mjs` is a
manual proof/smoke driver for the hosted endpoint: by default it starts a local server against
the real `tessera` CLI, or pass `--url https://tessera.storage/mcp` (or `TESSERA_MCP_URL`) to
smoke the deployed endpoint (see its header for the env it needs).

`npm test` includes a tool-schema snapshot guard: `test/tool-schema-snapshot.test.mjs` compares
both servers' `tools/list` and instructions against the committed `test/snapshots/tools.json` and
fails on any drift, so a tool-description or schema change is always an intended diff. To accept
a deliberate change, run `npm run snapshot:accept` and commit the updated snapshot.

## License

MIT
