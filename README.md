# tessera-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI agents storage on [Tessera](https://tessera.storage): upload, download, list, search, account and top-up tools.

It is a local **stdio** server. It keeps no state of its own and makes no network calls of its own — every tool shells out to the official `tessera` CLI on the machine it runs on.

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

Not on npm yet? Run it straight from GitHub:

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
| `tessera_signup` | `tessera signup --json` | Create an account and log in. Shows a one-time API key + recovery phrase; pass `secrets_file` to write them to a 0600 file. |
| `tessera_delete` | `tessera delete <path> [--purge] --yes` | Move a file/folder to trash, or delete permanently with `purge`. |

The CLI's required confirmation flag (`--yes` for `delete`) is added for you. `--json` output is pretty-printed when it parses as JSON; failures come back as tool errors (`isError: true`) with the CLI's stderr text.

## Environment

- `TESSERA_BIN` — path or name of the `tessera` executable (default `tessera`).
- `TESSERA_MCP_TIMEOUT_MS` — per-call timeout in milliseconds (default `180000`).

## Agent skills

Agent skills for Tessera live under `skills/`:

- `skills/tessera-storage/SKILL.md` — install the CLI, sign up, and upload / download / list / search files.
- `skills/durable-memory/SKILL.md` (+ `scripts/tessera-memory.sh`) — use Tessera as persistent memory for an agent across sessions.

## Development

```
npm install
npm test
```

The tests use a stub CLI (`test/fake-tessera.sh`) over a real MCP client/server stdio connection, so they need no account or network.

## License

MIT
