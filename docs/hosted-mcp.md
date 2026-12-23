# Hosted MCP endpoint — client guide

`https://tessera.storage/mcp` is Tessera's hosted (remote) MCP endpoint. It speaks the
MCP **Streamable HTTP** transport, so an agent can connect with a URL and headers
instead of spawning a local process. Objects live in Tessera, not on the calling machine.

No credentials or OAuth are needed to start: tools list before sign-in, and the
`tessera_signup` tool creates an account from inside a session.

Same tools as the local stdio server, except the file-content pair is content-based:
`tessera_put` takes the content itself and `tessera_get` returns it
(`tessera_upload` / `tessera_download` are for the local server only).

## Authentication

Send both headers on MCP requests:

```
Authorization: Bearer <api_key>        (tsk_...)
X-Tessera-Phrase: <12-word recovery phrase>
```

No account yet? Open a session without headers and call the `tessera_signup` tool
(`name` is optional). It creates the account and returns the API key and recovery
phrase **once** — store both; send them as headers on later requests.
`tessera_login` does the same with credentials you already have.
New accounts start with a trial (one upload and one download); when it completes, a $5
starter credit is granted for 30 days, one per email.

Missing or bad credentials do not return an HTTP 401: the tool call itself answers
with `isError: true` and a short explanation, so the agent can sign up or fix the
headers and retry.

## Connect a client

Generic MCP client configuration (clients that accept a remote URL plus custom
headers, e.g. Cursor):

```json
{
  "mcpServers": {
    "tessera": {
      "url": "https://tessera.storage/mcp",
      "headers": {
        "Authorization": "Bearer tsk_...",
        "X-Tessera-Phrase": "word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12"
      }
    }
  }
}
```

Claude Code:

```bash
claude mcp add --transport http tessera https://tessera.storage/mcp \
  --header "Authorization: Bearer $TESSERA_API_KEY" \
  --header "X-Tessera-Phrase: $TESSERA_PHRASE"
```

Authentication is static header credentials; there is no OAuth flow. A client that
only accepts header-less remote servers would need to send the headers itself or use
the local stdio server instead.

## Tools

The tool set is listed in the endpoint descriptor (`GET` on the URL) and via the MCP
`tools/list` method. In the hosted server:

- content tools: `tessera_put` (path + content; UTF-8 or base64; default cap 4 MiB per
  call) and `tessera_get` (path + optional `offset` / `length` / `encoding`)
- account tools: `tessera_signup`, `tessera_login`, `tessera_status`, `tessera_whoami`,
  `tessera_account`, `tessera_topup`
- storage tools: `tessera_list`, `tessera_find`, `tessera_delete`
- feedback: `tessera_suggest_feature` — send a feature request or bug report
  (`POST /api/v1/feedback`); works without signing in.

Each tool call must finish inside the gateway's response budget (about 100 s), so
keep uploads within the 4 MiB per-call cap. Server-side limits: 8 MiB request body,
60 requests/minute per client.

## Descriptor

```bash
curl -s https://tessera.storage/mcp
```

Returns JSON describing the server: `name`, `version`, `transport`, the auth headers,
the available `tools`, and a `docs` link.

## Raw curl walkthrough

Initialize (no auth needed to create a session; save the `Mcp-Session-Id` response
header):

```bash
curl -si https://tessera.storage/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0.0.0"}}}'
```

```bash
export SID='<Mcp-Session-Id from the response headers>'
```

Send the initialization notification (returns 202):

```bash
curl -s https://tessera.storage/mcp \
  -H "Mcp-Session-Id: $SID" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
```

Store an object:

```bash
curl -s https://tessera.storage/mcp \
  -H "Mcp-Session-Id: $SID" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $TESSERA_API_KEY" \
  -H "X-Tessera-Phrase: $TESSERA_PHRASE" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tessera_put","arguments":{"path":"notes/hello.txt","content":"hello from curl\n"}}}'
```

Read it back — change the method to `tools/call` with `tessera_get` and
`"arguments":{"path":"notes/hello.txt"}`:

```bash
curl -s https://tessera.storage/mcp \
  -H "Mcp-Session-Id: $SID" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $TESSERA_API_KEY" \
  -H "X-Tessera-Phrase: $TESSERA_PHRASE" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tessera_get","arguments":{"path":"notes/hello.txt"}}}'
```

End the session:

```bash
curl -s -X DELETE https://tessera.storage/mcp -H "Mcp-Session-Id: $SID"
```

## Feedback without an MCP client

`POST /api/v1/feedback` is public and unauthenticated:

```bash
curl -s -X POST https://tessera.storage/api/v1/feedback \
  -H 'Content-Type: application/json' \
  -d '{"message":"What would make this easier to use?","kind":"feature","source":"curl"}'
```

`kind` is `feature` (default), `bug` or `other`; `message` is 1–4000 characters;
optional `contact_email` and `context` (a JSON object) are accepted. A 201 reply is
`{"id": 123, "status": "received", "kind": "feature", "created_at": "..."}`.
