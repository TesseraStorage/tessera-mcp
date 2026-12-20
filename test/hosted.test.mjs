// End-to-end tests for the hosted (streamable HTTP) tessera-mcp endpoint.
// Everything runs against a local HTTP listener + the fake CLI stub
// (test/fake-tessera-hosted.sh); no network, no real Tessera calls.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostedHttpServer } from "../lib/hosted-http.js";

function here(rel) {
  return fileURLToPath(new URL(rel, import.meta.url));
}

const PHRASE = "one two three four five six seven eight nine ten eleven twelve";

async function startServer(t) {
  const root = mkdtempSync(join(tmpdir(), "tessera-mcp-hosted-"));
  const accountsDir = join(root, "accounts");
  const calls = join(root, "calls.log");
  process.env.TESSERA_BIN = here("./fake-tessera-hosted.sh");
  process.env.FAKE_TESSERA_LOG = calls;
  const h = createHostedHttpServer({ accountsDir, log: () => {} });
  await new Promise((resolve) => h.httpServer.listen(0, "127.0.0.1", resolve));
  const port = h.httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await h.close();
  });
  return { h, base, url: `${base}/mcp`, accountsDir, calls };
}

async function connectClient(t, url, headers = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  const client = new Client({ name: "hosted-test", version: "0.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });
  return { client, transport };
}

function toolText(result) {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}


// Local stand-in for moneyd's POST /api/v1/feedback. Records requests and
// answers from a per-test responder.
async function startFeedbackServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const reqRecord = { method: req.method, url: req.url, headers: req.headers, body: null };
      try {
        reqRecord.body = JSON.parse(raw);
      } catch {
        reqRecord.body = raw;
      }
      requests.push(reqRecord);
      const reply = respond(reqRecord);
      res.writeHead(reply.status ?? 201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/feedback`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url, requests };
}

const ALL_TOOLS = [
  "tessera_account",
  "tessera_delete",
  "tessera_find",
  "tessera_get",
  "tessera_list",
  "tessera_login",
  "tessera_put",
  "tessera_signup",
  "tessera_status",
  "tessera_suggest_feature",
  "tessera_topup",
  "tessera_whoami",
];

test("GET /healthz, descriptor on GET /mcp, 404 elsewhere", async (t) => {
  const { base, url } = await startServer(t);

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const hj = await health.json();
  assert.equal(hj.ok, true);
  assert.equal(hj.endpoint, "/mcp");

  const desc = await fetch(url);
  assert.equal(desc.status, 200);
  assert.match(desc.headers.get("content-type") ?? "", /application\/json/);
  const dj = await desc.json();
  assert.equal(dj.name, "tessera-mcp");
  assert.equal(dj.transport, "streamable-http");
  assert.equal(dj.endpoint, "/mcp");
  assert.deepEqual([...dj.tools].sort(), ALL_TOOLS);
  assert.match(dj.auth.headers.Authorization, /Bearer/);

  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);
});

test("CORS preflight on /mcp allows the hosted auth headers", async (t) => {
  const { url } = await startServer(t);
  const pre = await fetch(url, {
    method: "OPTIONS",
    headers: {
      origin: "https://example.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, x-tessera-phrase, mcp-session-id",
    },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  const allow = (pre.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  for (const h of ["authorization", "x-tessera-phrase", "mcp-session-id", "content-type"]) {
    assert.ok(allow.includes(h), `allow-headers missing ${h}`);
  }
  assert.match(pre.headers.get("access-control-expose-headers") ?? "", /Mcp-Session-Id/);

  const desc = await fetch(url);
  assert.equal(desc.headers.get("access-control-allow-origin"), "*");
});

test("JSON-RPC protocol errors: missing session, unknown session, bad method", async (t) => {
  const { base, url } = await startServer(t);

  const post = (body, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });

  // Non-initialize request without a session id.
  let r = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(r.status, 400);
  let j = await r.json();
  assert.equal(j.error.code, -32000);

  // Unknown session id.
  r = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": "does-not-exist" });
  assert.equal(r.status, 404);
  j = await r.json();
  assert.equal(j.error.code, -32001);
  assert.match(j.error.message, /Session not found/);

  // DELETE without session id / unknown session id.
  r = await fetch(url, { method: "DELETE" });
  assert.equal(r.status, 400);
  r = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": "nope" } });
  assert.equal(r.status, 404);

  // Unsupported method on the endpoint.
  r = await fetch(url, { method: "PUT", body: "{}" });
  assert.equal(r.status, 405);

  // Malformed JSON body.
  r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(r.status, 400);
  j = await r.json();
  assert.equal(j.error.code, -32700);
});

test("initialize answers with JSON (no SSE), issues Mcp-Session-Id, and tools work unauthenticated", async (t) => {
  const { base, url } = await startServer(t);

  const initBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "raw-test", version: "0.0.0" },
    },
  };
  const init = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(initBody),
  });
  assert.equal(init.status, 200);
  assert.match(init.headers.get("content-type") ?? "", /application\/json/);
  assert.doesNotMatch(init.headers.get("content-type") ?? "", /text\/event-stream/);
  const sid = init.headers.get("mcp-session-id");
  assert.ok(sid && sid.length > 8, "expected Mcp-Session-Id header");
  const initJson = await init.json();
  assert.equal(initJson.result.serverInfo.name, "tessera-mcp");

  // initialized notification -> 202 Accepted
  const notif = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notif.status, 202);

  const withSid = (method, params, id) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });

  // tools/list over the raw session.
  const list = await (await withSid("tools/list", {}, 2)).json();
  assert.deepEqual(list.result.tools.map((x) => x.name).sort(), ALL_TOOLS);

  // tools/call without any credentials -> isError result telling the agent how to sign in.
  const status = await (await withSid("tools/call", { name: "tessera_status", arguments: {} }, 3)).json();
  assert.equal(status.result.isError, true);
  assert.match(status.result.content[0].text, /Not signed in to Tessera/);

  // Server-side health now counts this session.
  const health = await (await fetch(`${base}/healthz`)).json();
  assert.equal(health.sessions, 1);

  // DELETE ends the session; the id stops working.
  const del = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": sid } });
  assert.ok(del.status === 200 || del.status === 204, `DELETE status ${del.status}`);
  const after = await withSid("tools/list", {}, 4);
  assert.equal(after.status, 404);
});

test("header credentials restore a private TESSERA_HOME per credential and drive put/get/list/delete", async (t) => {
  const { url, accountsDir, calls } = await startServer(t);
  const a = await connectClient(t, url, {
    Authorization: "Bearer tsk_alice_1234",
    "X-Tessera-Phrase": PHRASE,
  });

  const { tools } = await a.client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ALL_TOOLS);

  const who = await a.client.callTool({ name: "tessera_whoami", arguments: {} });
  assert.equal(who.isError ?? false, false);
  const whoJson = JSON.parse(toolText(who));
  assert.equal(whoJson.account_id, "acc_fake_1234");
  const aliceHome = whoJson.home;
  assert.ok(aliceHome.startsWith(join(accountsDir, "cred-")), `unexpected home ${aliceHome}`);

  // The fake CLI wrote its config inside that isolated home (real CLI would
  // restore the identity there via login --api-key <key> <phrase> --force).
  assert.ok(existsSync(join(aliceHome, "config.json")));
  const callLog = readFileSync(calls, "utf8");
  assert.match(callLog, new RegExp(`login --api-key tsk_alice_1234 ${PHRASE} --force`));
  assert.match(callLog, new RegExp(`whoami --json`));

  const put = await a.client.callTool({
    name: "tessera_put",
    arguments: { path: "notes/hello.txt", content: "hello hosted world\n" },
  });
  assert.equal(put.isError ?? false, false);
  const putJson = JSON.parse(toolText(put));
  assert.equal(putJson.path, "notes/hello.txt");
  assert.equal(putJson.size, 19);

  const got = await a.client.callTool({ name: "tessera_get", arguments: { path: "notes/hello.txt" } });
  assert.equal(got.isError ?? false, false);
  assert.equal(toolText(got), "hello hosted world\n");

  const ranged = await a.client.callTool({
    name: "tessera_get",
    arguments: { path: "notes/hello.txt", offset: 6, length: 6 },
  });
  assert.equal(ranged.isError ?? false, false);
  assert.equal(toolText(ranged), "hosted");

  const listed = await a.client.callTool({ name: "tessera_list", arguments: {} });
  assert.deepEqual(JSON.parse(toolText(listed)), [{ path: "a.txt", size: 10 }]);

  const del = await a.client.callTool({ name: "tessera_delete", arguments: { path: "notes/hello.txt" } });
  assert.equal(del.isError ?? false, false);
  assert.match(toolText(del), /deleted notes\/hello\.txt/);

  // A second credential gets its own home — no crosstalk between callers.
  const b = await connectClient(t, url, {
    Authorization: "Bearer tsk_bob_9999",
    "X-Tessera-Phrase": PHRASE,
  });
  const whoB = JSON.parse(toolText(await b.client.callTool({ name: "tessera_whoami", arguments: {} })));
  assert.notEqual(whoB.home, aliceHome);
  assert.ok(whoB.home.startsWith(join(accountsDir, "cred-")));
  const credDirs = readdirSync(accountsDir).filter((n) => n.startsWith("cred-"));
  assert.equal(credDirs.length, 2);

  // Missing phrase -> CLI login refusal surfaces as an isError tool result.
  const c = await connectClient(t, url, { Authorization: "Bearer tsk_carol_5555" });
  const noPhrase = await c.client.callTool({ name: "tessera_status", arguments: {} });
  assert.equal(noPhrase.isError, true);
  assert.match(toolText(noPhrase), /recovery phrase/);
});

test("tessera_signup works without credentials; the session stays signed in and its key restores elsewhere", async (t) => {
  const { url, accountsDir } = await startServer(t);
  const s = await connectClient(t, url);

  const signup = await s.client.callTool({
    name: "tessera_signup",
    arguments: { name: "agent", contact_email: "agent@example.com" },
  });
  assert.equal(signup.isError ?? false, false);
  const info = JSON.parse(toolText(signup));
  assert.equal(info.account_id, "acc_new");
  assert.equal(info.api_key, "tsk_new_agent");
  assert.equal(info.recovery_phrase, PHRASE);
  assert.match(info.note, /Save api_key and recovery_phrase/);

  // The session is now signed in through its signup TESSERA_HOME.
  const status = await s.client.callTool({ name: "tessera_status", arguments: {} });
  assert.equal(status.isError ?? false, false);
  const statusJson = JSON.parse(toolText(status));
  assert.ok(statusJson.home.startsWith(join(accountsDir, "session-")));

  // Those returned credentials work from a fresh session via headers.
  const s2 = await connectClient(t, url, {
    Authorization: `Bearer ${info.api_key}`,
    "X-Tessera-Phrase": info.recovery_phrase,
  });
  const who = JSON.parse(toolText(await s2.client.callTool({ name: "tessera_whoami", arguments: {} })));
  assert.equal(who.account_id, "acc_new");
  assert.ok(who.home.startsWith(join(accountsDir, "cred-")));
  assert.ok(readdirSync(accountsDir).some((n) => n.startsWith("session-")));
});

test("tessera_login binds an existing account to a session; bad keys surface the CLI message", async (t) => {
  const { url } = await startServer(t);

  const c = await connectClient(t, url);
  const login = await c.client.callTool({
    name: "tessera_login",
    arguments: { api_key: "tsk_login_7777", phrase: PHRASE },
  });
  assert.equal(login.isError ?? false, false);
  const who = JSON.parse(toolText(await c.client.callTool({ name: "tessera_whoami", arguments: {} })));
  assert.equal(who.account_id, "acc_fake_7777");

  const bad = await connectClient(t, url, {
    Authorization: "Bearer tsk_bad",
    "X-Tessera-Phrase": PHRASE,
  });
  const r = await bad.client.callTool({ name: "tessera_status", arguments: {} });
  assert.equal(r.isError, true);
  assert.match(toolText(r), /API key rejected/);
});

test("tessera_put rejects content over the hosted cap", async (t) => {
  const { url } = await startServer(t);
  const c = await connectClient(t, url, {
    Authorization: "Bearer tsk_cap_0001",
    "X-Tessera-Phrase": PHRASE,
  });
  const big = "x".repeat(4 * 1024 * 1024 + 1);
  const r = await c.client.callTool({ name: "tessera_put", arguments: { path: "big.txt", content: big } });
  assert.equal(r.isError, true);
  assert.match(toolText(r), /over the hosted tessera_put limit/);
});

test("tessera_suggest_feature posts to the feedback endpoint without credentials", async (t) => {
  const fb = await startFeedbackServer(t, () => ({
    status: 201,
    body: { id: 42, status: "received", kind: "feature", created_at: "2026-12-20T00:00:00Z" },
  }));
  const prev = process.env.TESSERA_FEEDBACK_URL;
  process.env.TESSERA_FEEDBACK_URL = fb.url;
  t.after(() => {
    if (prev === undefined) delete process.env.TESSERA_FEEDBACK_URL;
    else process.env.TESSERA_FEEDBACK_URL = prev;
  });

  const { url } = await startServer(t);
  const c = await connectClient(t, url);
  const r = await c.client.callTool({
    name: "tessera_suggest_feature",
    arguments: { message: "  please add batch upload  ", kind: "feature" },
  });
  assert.equal(r.isError ?? false, false);
  const receipt = JSON.parse(toolText(r));
  assert.equal(receipt.id, 42);
  assert.equal(receipt.status, "received");
  assert.match(receipt.note, /recorded/);

  assert.equal(fb.requests.length, 1);
  const sent = fb.requests[0];
  assert.equal(sent.method, "POST");
  assert.equal(sent.headers.authorization, undefined);
  assert.deepEqual(sent.body, {
    message: "please add batch upload",
    kind: "feature",
    source: "mcp",
    context: { surface: "mcp", transport: "hosted" },
  });
});

test("tessera_suggest_feature forwards the session API key when signed in", async (t) => {
  const fb = await startFeedbackServer(t, () => ({
    status: 201,
    body: { id: 43, status: "received", kind: "bug", created_at: "2026-12-20T00:00:00Z" },
  }));
  const prev = process.env.TESSERA_FEEDBACK_URL;
  process.env.TESSERA_FEEDBACK_URL = fb.url;
  t.after(() => {
    if (prev === undefined) delete process.env.TESSERA_FEEDBACK_URL;
    else process.env.TESSERA_FEEDBACK_URL = prev;
  });

  const { url } = await startServer(t);
  // The key never reaches the fake CLI (no resolveHome), so the header pair is enough.
  const c = await connectClient(t, url, {
    Authorization: "Bearer tsk_feedback_1234",
    "X-Tessera-Phrase": PHRASE,
  });
  const r = await c.client.callTool({
    name: "tessera_suggest_feature",
    arguments: { message: "upload stalls at 99%", kind: "bug", contact_email: "a@example.com" },
  });
  assert.equal(r.isError ?? false, false);
  const sent = fb.requests[0];
  assert.equal(sent.headers.authorization, "Bearer tsk_feedback_1234");
  assert.equal(sent.body.kind, "bug");
  assert.equal(sent.body.contact_email, "a@example.com");
});

test("tessera_suggest_feature validates locally and surfaces server refusals", async (t) => {
  const fb = await startFeedbackServer(t, () => ({
    status: 429,
    body: { error: "rate_limited", message: "Too many feedback submissions from this address; try again later." },
  }));
  const prev = process.env.TESSERA_FEEDBACK_URL;
  process.env.TESSERA_FEEDBACK_URL = fb.url;
  t.after(() => {
    if (prev === undefined) delete process.env.TESSERA_FEEDBACK_URL;
    else process.env.TESSERA_FEEDBACK_URL = prev;
  });

  const { url } = await startServer(t);
  const c = await connectClient(t, url);

  const empty = await c.client.callTool({ name: "tessera_suggest_feature", arguments: { message: "   " } });
  assert.equal(empty.isError, true);
  assert.match(toolText(empty), /message is required/);
  assert.equal(fb.requests.length, 0);

  const tooLong = await c.client.callTool({
    name: "tessera_suggest_feature",
    arguments: { message: "x".repeat(4001) },
  });
  assert.equal(tooLong.isError, true);
  assert.match(toolText(tooLong), /too long/);
  assert.equal(fb.requests.length, 0);

  const refused = await c.client.callTool({
    name: "tessera_suggest_feature",
    arguments: { message: "still rate limited" },
  });
  assert.equal(refused.isError, true);
  assert.match(toolText(refused), /rate_limited/);
  assert.match(toolText(refused), /Too many feedback submissions/);
  assert.equal(fb.requests.length, 1);
});
