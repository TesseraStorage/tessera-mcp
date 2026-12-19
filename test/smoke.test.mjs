import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function here(rel) {
  return fileURLToPath(new URL(rel, import.meta.url));
}

async function connect(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [here("../bin/tessera-mcp.js")],
    env: { ...process.env, ...env },
  });
  const client = new Client({ name: "tessera-mcp-smoke", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("lists the tessera tools", async () => {
  const client = await connect({ TESSERA_BIN: here("./fake-tessera.sh") });
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [
        "tessera_account",
        "tessera_delete",
        "tessera_download",
        "tessera_find",
        "tessera_list",
        "tessera_signup",
        "tessera_status",
        "tessera_topup",
        "tessera_upload",
        "tessera_whoami",
      ],
    );
  } finally {
    await client.close();
  }
});

test("proxies tool calls through the CLI and maps arguments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tessera-mcp-"));
  const log = join(dir, "calls.log");
  const client = await connect({
    TESSERA_BIN: here("./fake-tessera.sh"),
    FAKE_TESSERA_LOG: log,
  });
  try {
    const status = await client.callTool({ name: "tessera_status", arguments: {} });
    assert.equal(status.isError ?? false, false);
    assert.match(status.content[0].text, /"ready": true/);

    const up = await client.callTool({
      name: "tessera_upload",
      arguments: { path: "/tmp/photo.png", as: "photos/photo.png" },
    });
    assert.match(up.content[0].text, /"size": 42/);

    const found = await client.callTool({
      name: "tessera_find",
      arguments: { pattern: "photo" },
    });
    assert.deepEqual(JSON.parse(found.content[0].text), [{ path: "a.txt" }]);

    const del = await client.callTool({
      name: "tessera_delete",
      arguments: { path: "a.txt", purge: true },
    });
    assert.match(del.content[0].text, /deleted a\.txt/);

    const calls = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(calls, [
      "status --json",
      "upload /tmp/photo.png --as photos/photo.png --json",
      "find photo --json",
      "delete a.txt --purge --yes",
    ]);
  } finally {
    await client.close();
  }
});

test("CLI failure becomes an isError tool result", async () => {
  const client = await connect({ TESSERA_BIN: here("./fake-tessera.sh") });
  try {
    const r = await client.callTool({ name: "tessera_list", arguments: { prefix: "--fail" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /something broke/);
  } finally {
    await client.close();
  }
});

test("missing CLI reports how to install it", async () => {
  const client = await connect({ TESSERA_BIN: "/nonexistent/tessera-xyz" });
  try {
    const r = await client.callTool({ name: "tessera_status", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /tessera CLI not found/);
    assert.match(r.content[0].text, /install\.sh/);
  } finally {
    await client.close();
  }
});
