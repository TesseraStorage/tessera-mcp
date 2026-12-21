// Smoke / proof driver for the hosted (remote) tessera-mcp endpoint.
//
// Local mode (default): starts lib/hosted-http.js on an ephemeral 127.0.0.1
// port and drives it with an MCP client.
//
//   TESSERA_BIN=<real cli> TESSERA_API_KEY=tsk_... TESSERA_PHRASE="..." \
//   TESSERA_PROOF_ACCOUNTS_DIR=<dir> node scripts/proof-real-cli.mjs
//
// Live mode (after a deploy): point it at the deployed endpoint instead of
// starting a local server.
//
//   TESSERA_MCP_URL=https://tessera.storage/mcp \
//   TESSERA_API_KEY=tsk_... TESSERA_PHRASE="..." \
//   TESSERA_PROOF_OUT=/tmp/smoke-live.json node scripts/proof-real-cli.mjs --url https://tessera.storage/mcp
//
// In both modes it runs: descriptor GET -> initialize -> tools/list ->
// whoami -> status -> put -> list -> get (utf8 + base64 range) -> delete.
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

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const apiKey = requireEnv("TESSERA_API_KEY");
const phrase = requireEnv("TESSERA_PHRASE");
const remoteUrl = argValue("--url") || process.env.TESSERA_MCP_URL || "";
const accountsDir = process.env.TESSERA_PROOF_ACCOUNTS_DIR || "/tmp/tessera-mcp-proof-accounts";
const outPath = process.env.TESSERA_PROOF_OUT || fileURLToPath(new URL("./proof-real-cli.json", import.meta.url));
const MARKER = `hosted-mcp real-CLI proof ${new Date().toISOString()}\n`;

process.env.TESSERA_BIN = process.env.TESSERA_BIN || "tessera";

let local = null;
let url = remoteUrl;
let h = null;
if (!url) {
  h = createHostedHttpServer({
    accountsDir,
    log: (line) => console.error(`[http] ${line}`),
  });
  await new Promise((resolve) => h.httpServer.listen(0, "127.0.0.1", resolve));
  const port = h.httpServer.address().port;
  url = `http://127.0.0.1:${port}/mcp`;
  local = true;
}

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers: { Authorization: `Bearer ${apiKey}`, "X-Tessera-Phrase": phrase } },
});
const client = new Client({ name: "hosted-proof", version: "0.0.0" });

const out = {
  startedAt: new Date().toISOString(),
  endpoint: url,
  mode: local ? "local" : "remote",
  cli: local ? process.env.TESSERA_BIN : undefined,
  accountsDir: local ? accountsDir : undefined,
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
  await step("descriptor", async () => {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    const bodyText = await res.text();
    let body = null;
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = null;
    }
    if (res.status !== 200 || body?.name !== "tessera-mcp") {
      throw new Error(
        `descriptor GET ${url} returned ${res.status}: ${bodyText.slice(0, 200).replace(/\s+/g, " ")}`,
      );
    }
    return {
      status: res.status,
      name: body.name,
      version: body.version ?? null,
      transport: body.transport ?? null,
      toolCount: Array.isArray(body.tools) ? body.tools.length : null,
    };
  });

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

  if (local) {
    out.credDirs = existsSync(accountsDir) ? readdirSync(accountsDir) : [];
  }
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
  if (h) await h.close();
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
console.error(`[proof] wrote ${outPath} ok=${out.ok}`);
process.exit(out.ok ? 0 : 1);
