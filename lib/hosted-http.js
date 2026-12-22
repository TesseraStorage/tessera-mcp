// Hosted (remote) tessera-mcp: an MCP Streamable HTTP endpoint.
//
// One HTTP server, one endpoint path (default /mcp). It speaks the MCP
// Streamable HTTP transport (stateful sessions, JSON responses: no SSE
// streams), and every tool call runs the tessera CLI in a per-caller
// TESSERA_HOME isolated from the service user's own ~/.tessera.
//
//   POST   /mcp     JSON-RPC (initialize, tools/list, tools/call, ...)
//   GET    /mcp     descriptor JSON, or SSE when Accept: text/event-stream
//                   with a valid Mcp-Session-Id
//   DELETE /mcp     end a session
//   GET    /healthz liveness / session count
//
// Auth: the caller either sends `Authorization: Bearer <api_key>` +
// `X-Tessera-Phrase: <recovery phrase>` headers on requests, or calls
// tessera_signup / tessera_login inside the session. Missing auth is not an
// HTTP 401 — tools answer with an isError result explaining how to sign in,
// so the MCP client can walk the agent through tessera_signup.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { webcrypto as nodeWebcrypto } from "node:crypto";
import { readdirSync, rmSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { HostedSession, HOSTED_TOOL_NAMES, createHostedServer, defaultAccountsDir } from "./hosted-tools.js";

// Node 18 has no global `crypto`, and the MCP SDK's streamable HTTP
// transport calls `crypto.randomUUID()` directly. Provide the bits it needs
// before any request is handled (Node >= 19 already has globalThis.crypto).
if (!globalThis.crypto?.randomUUID) {
  globalThis.crypto = {
    randomUUID,
    getRandomValues: (array) => nodeWebcrypto.getRandomValues(array),
    subtle: nodeWebcrypto.subtle,
  };
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Error text sent to a client is the message only — never a stack trace.
function errorMessage(err) {
  if (err && typeof err === "object" && typeof err.message === "string") {
    return err.message;
  }
  if (typeof err === "string") return err;
  return "Internal server error";
}

// Access lines are written verbatim to logs; flatten line breaks and cap
// length so a crafted URL cannot forge/split log lines.
function logValue(value) {
  return String(value).replace(/[\r\n]/g, " ").slice(0, 200);
}

export const DEFAULTS = {
  host: process.env.TESSERA_MCP_HOST || "127.0.0.1",
  port: Number(process.env.TESSERA_MCP_PORT || 8137),
  path: process.env.TESSERA_MCP_PATH || "/mcp",
  maxBodyBytes: Number(process.env.TESSERA_MCP_MAX_BODY_BYTES || 8 * 1024 * 1024),
  maxSessions: Number(process.env.TESSERA_MCP_MAX_SESSIONS || 200),
  idleMs: Number(process.env.TESSERA_MCP_IDLE_MS || 30 * 60_000),
  sessionHomeTtlMs: Number(process.env.TESSERA_MCP_SESSION_HOME_TTL_MS || 7 * 24 * 3600_000),
};

function json(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function rpcErr(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function headerOne(req, name) {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0];
  return v;
}

function credentialFromHeaders(req) {
  const auth = headerOne(req, "authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(.+)$/i.exec(String(auth).trim());
  if (!m) return null;
  const apiKey = m[1].trim();
  const phrase = String(
    headerOne(req, "x-tessera-phrase") ?? headerOne(req, "x-tessera-recovery-phrase") ?? "",
  )
    .trim()
    .replace(/\s+/g, " ");
  return { apiKey, phrase };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) tooLarge = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error(`request body is over the ${maxBytes}-byte limit`), { code: "TOO_LARGE" }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw.trim() ? JSON.parse(raw) : undefined);
      } catch (e) {
        reject(Object.assign(new Error(`invalid JSON: ${e.message}`), { code: "BAD_JSON" }));
      }
    });
    req.on("error", reject);
  });
}

function descriptor(path) {
  return {
    name: "tessera-mcp",
    version: pkg.version,
    description: "Tessera storage for AI agents — hosted MCP endpoint (streamable HTTP)",
    transport: "streamable-http",
    endpoint: path,
    auth: {
      headers: {
        Authorization: "Bearer <api_key> (tsk_...)",
        "X-Tessera-Phrase": "<12-word recovery phrase>",
      },
      alternatives: ["call tessera_signup to create an account", "call tessera_login with api_key + phrase"],
    },
    tools: HOSTED_TOOL_NAMES,
    docs: "https://github.com/TesseraStorage/tessera-mcp",
  };
}

// Removes session-<uuid> homes (from tessera_signup) older than ttlMs. The
// signup home is only needed for the life of that session: the account's real
// credentials are the api_key + phrase it returned, which live in cred-* homes.
function pruneSessionHomes(accountsDir, ttlMs) {
  let names = [];
  try {
    names = readdirSync(accountsDir);
  } catch {
    return 0;
  }
  let removed = 0;
  const cutoff = Date.now() - ttlMs;
  for (const name of names) {
    if (!name.startsWith("session-")) continue;
    const dir = join(accountsDir, name);
    try {
      if (statSync(dir).mtimeMs < cutoff) {
        rmSync(dir, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // raced with another prune; ignore
    }
  }
  return removed;
}

export function createHostedHttpServer(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const accountsDir = options.accountsDir || defaultAccountsDir();
  const sessions = new Map();

  const log = options.log ?? (process.env.TESSERA_MCP_LOG === "1" ? console.error : () => {});

  function touch(rec) {
    rec.lastActive = Date.now();
  }

  async function expireIdle() {
    const now = Date.now();
    for (const [id, rec] of sessions) {
      if (now - rec.lastActive > cfg.idleMs) {
        sessions.delete(id);
        try {
          await rec.transport.close();
        } catch {
          // already gone
        }
      }
    }
    pruneSessionHomes(accountsDir, cfg.sessionHomeTtlMs);
  }

  const sweepMs = Math.max(1000, Math.min(cfg.idleMs, 5 * 60_000));
  const sweep = setInterval(() => {
    expireIdle().catch(() => {});
  }, sweepMs);
  sweep.unref?.();

  async function handlePost(req, res) {
    let body;
    try {
      body = await readJsonBody(req, cfg.maxBodyBytes);
    } catch (e) {
      const status = e.code === "TOO_LARGE" ? 413 : 400;
      return json(res, status, rpcErr(null, -32700, e.message));
    }
    const sid = headerOne(req, "mcp-session-id");
    const cred = credentialFromHeaders(req);

    if (sid) {
      const rec = sessions.get(String(sid));
      if (!rec) {
        return json(res, 404, rpcErr(null, -32001, "Session not found"));
      }
      touch(rec);
      if (cred) rec.session.setHeaderCredential(cred.apiKey, cred.phrase);
      return rec.transport.handleRequest(req, res, body);
    }

    if (!isInitializeRequest(body)) {
      return json(
        res,
        400,
        rpcErr(body?.id, -32000, "Bad Request: No valid session ID provided (send the Mcp-Session-Id from initialize)"),
      );
    }
    if (sessions.size >= cfg.maxSessions) {
      return json(res, 503, rpcErr(body?.id, -32000, "Server busy: too many sessions, retry shortly"));
    }

    const session = new HostedSession({ accountsDir });
    if (cred) session.setHeaderCredential(cred.apiKey, cred.phrase);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, session, lastActive: Date.now() });
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) sessions.delete(id);
    };
    const mcp = createHostedServer(session);
    await mcp.connect(transport);
    return transport.handleRequest(req, res, body);
  }

  async function handleGet(req, res) {
    const sid = headerOne(req, "mcp-session-id");
    const accept = String(req.headers.accept ?? "");
    if (sid) {
      const rec = sessions.get(String(sid));
      if (!rec) return json(res, 404, rpcErr(null, -32001, "Session not found"));
      touch(rec);
      if (accept.includes("text/event-stream")) {
        return rec.transport.handleRequest(req, res);
      }
    }
    return json(res, 200, descriptor(cfg.path));
  }

  async function handleDelete(req, res) {
    const sid = headerOne(req, "mcp-session-id");
    if (!sid) {
      return json(res, 400, rpcErr(null, -32000, "Bad Request: Mcp-Session-Id header is required"));
    }
    const rec = sessions.get(String(sid));
    if (!rec) return json(res, 404, rpcErr(null, -32001, "Session not found"));
    touch(rec);
    return rec.transport.handleRequest(req, res);
  }

  const httpServer = http.createServer(async (req, res) => {
    let status = 500;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        status = 200;
        return json(res, 200, {
          ok: true,
          name: "tessera-mcp-http",
          version: pkg.version,
          endpoint: cfg.path,
          sessions: sessions.size,
        });
      }
      if (url.pathname === cfg.path) {
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("access-control-expose-headers", "Mcp-Session-Id, Mcp-Protocol-Version");
      }
      if (url.pathname !== cfg.path) {
        status = 404;
        return json(res, 404, { error: "not_found", message: `MCP endpoint is at ${cfg.path}` });
      }
      if (req.method === "OPTIONS") {
        status = 204;
        res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader(
          "access-control-allow-headers",
          "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-Tessera-Phrase, X-Tessera-Recovery-Phrase",
        );
        res.setHeader("access-control-max-age", "600");
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "POST") {
        status = 200;
        return await handlePost(req, res);
      }
      if (req.method === "GET") {
        status = 200;
        return await handleGet(req, res);
      }
      if (req.method === "DELETE") {
        status = 200;
        return await handleDelete(req, res);
      }
      status = 405;
      res.setHeader("allow", "GET, POST, DELETE, OPTIONS");
      return json(res, 405, rpcErr(null, -32000, "Method not allowed"));
    } catch (err) {
      if (!res.headersSent) {
        status = 500;
        json(res, 500, rpcErr(null, -32603, errorMessage(err)));
      } else {
        try {
          res.end();
        } catch {
          // socket already closed
        }
      }
    } finally {
      log(`${logValue(req.method)} ${logValue(req.url)} -> ${res.statusCode || status}`);
    }
  });

  // Uploads of multi-MB objects plus pin/readiness waits can take a while;
  // the CLI itself times out at TESSERA_MCP_TIMEOUT_MS (180s default).
  httpServer.requestTimeout = Number(process.env.TESSERA_MCP_REQUEST_TIMEOUT_MS || 240_000);
  httpServer.headersTimeout = 30_000;
  httpServer.keepAliveTimeout = 65_000; // above typical LB idle (CF/nginx 60s)

  return {
    httpServer,
    sessions,
    config: cfg,
    accountsDir,
    close: async () => {
      clearInterval(sweep);
      const done = new Promise((resolve) => httpServer.close(resolve));
      httpServer.closeAllConnections?.();
      await done;
    },
  };
}

export async function startHostedServer(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const h = createHostedHttpServer(options);
  await new Promise((resolve, reject) => {
    h.httpServer.once("error", reject);
    h.httpServer.listen(cfg.port, cfg.host, () => {
      h.httpServer.off("error", reject);
      resolve();
    });
  });
  console.error(
    `tessera-mcp-http listening on http://${cfg.host}:${cfg.port}${cfg.path} (accounts: ${h.accountsDir})`,
  );
  return h;
}
