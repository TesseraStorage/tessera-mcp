// Live proof: hosted tessera-mcp over Streamable HTTP, driven by the real
// tessera CLI (v1.22.0) and a real funded account (the dossier-demo agent).
//
//   TESSERA_BIN=<real cli> TESSERA_API_KEY=tsk_... TESSERA_PHRASE="..." \
//   TESSERA_PROOF_ACCOUNTS_DIR=<dir> node proof-real-cli.mjs
//
// Starts lib/hosted-http.js on an ephemeral 127.0.0.1 port, connects an MCP
// client with Authorization + X-Tessera-Phrase headers, and runs
// whoami -> status -> put -> list -> get (utf8 + base64) -> delete.
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostedHttpServer } from "../lib/hosted-http.js";

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const apiKey = requireEnv("TESSERA_API_KEY");
const phrase = requireEnv("TESSERA_PHRASE");
const accountsDir = process.env.TESSERA_PROOF_ACCOUNTS_DIR || "/tmp/tessera-mcp-proof-accounts";
const outPath = process.env.TESSERA_PROOF_OUT || fileURLToPath(new URL("./proof-real-cli.json", import.meta.url));
const MARKER = `hosted-mcp real-CLI proof ${new Date().toISOString()}\n`;

process.env.TESSERA_BIN = process.env.TESSERA_BIN || "tessera";

const h = createHostedHttpServer({
  accountsDir,
  log: (line) => console.error(`[http] ${line}`),
});
await new Promise((resolve) => h.httpServer.listen(0, "127.0.0.1", resolve));
const port = h.httpServer.address().port;
const url = `http://127.0.0.1:${port}/mcp`;

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers: { Authorization: `Bearer ${apiKey}`, "X-Tessera-Phrase": phrase } },
});
const client = new Client({ name: "hosted-proof", version: "0.0.0" });

const out = {
  startedAt: new Date().toISOString(),
  endpoint: url,
  cli: process.env.TESSERA_BIN,
  accountsDir,
  steps: {},
};

function text(result) {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}

async function step(name, fn) {
  const started = Date.now();
  console.error(`[proof] ${name} ...`);
  const result = await fn();
  const elapsedMs = Date.now() - started;
  out.steps[name] = { elapsedMs, result };
  console.error(`[proof] ${name} done in ${elapsedMs}ms`);
  return result;
}

try {
  await step("initialize", async () => {
    await client.connect(transport);
    return {
      sessionIdPresent: Boolean(transport.sessionId),
      protocolVersion: transport.protocolVersion ?? null,
    };
  });

  await step("tools/list", async () => {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name).sort();
  });

  await step("tessera_whoami", async () => {
    const r = await client.callTool({ name: "tessera_whoami", arguments: {} });
    return { isError: r.isError ?? false, text: text(r) };
  });

  await step("tessera_status", async () => {
    const r = await client.callTool({ name: "tessera_status", arguments: {} });
    return { isError: r.isError ?? false, text: text(r) };
  });

  await step("tessera_put", async () => {
    const r = await client.callTool({
      name: "tessera_put",
      arguments: { path: "hosted-mcp-proof/proof.txt", content: MARKER },
    });
    return { isError: r.isError ?? false, text: text(r) };
  });

  await step("tessera_list", async () => {
    const r = await client.callTool({ name: "tessera_list", arguments: { prefix: "hosted-mcp-proof/" } });
    return { isError: r.isError ?? false, text: text(r) };
  });

  await step("tessera_get", async () => {
    const r = await client.callTool({ name: "tessera_get", arguments: { path: "hosted-mcp-proof/proof.txt" } });
    return { isError: r.isError ?? false, text: text(r), matchesMarker: text(r) === MARKER };
  });

  await step("tessera_get_base64_range", async () => {
    const r = await client.callTool({
      name: "tessera_get",
      arguments: { path: "hosted-mcp-proof/proof.txt", offset: 0, length: 6, encoding: "base64" },
    });
    return { isError: r.isError ?? false, text: text(r) };
  });

  await step("tessera_delete", async () => {
    const r = await client.callTool({
      name: "tessera_delete",
      arguments: { path: "hosted-mcp-proof/proof.txt", purge: true },
    });
    return { isError: r.isError ?? false, text: text(r) };
  });

  out.credDirs = existsSync(accountsDir) ? readdirSync(accountsDir) : [];
  out.ok = Object.values(out.steps).every((s) => {
    const r = s.result;
    return !r || typeof r !== "object" || !("isError" in r) || r.isError === false;
  });
} catch (err) {
  out.error = String(err?.stack || err);
  out.ok = false;
} finally {
  out.finishedAt = new Date().toISOString();
  try {
    await client.close();
  } catch {}
  await h.close();
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
console.error(`[proof] wrote ${outPath} ok=${out.ok}`);
process.exit(out.ok ? 0 : 1);
