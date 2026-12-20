// Feedback submission helper shared by the hosted and stdio MCP servers.
//
// Backs the tessera_suggest_feature tool: POST a single note to moneyd's
// public feedback endpoint (POST /api/v1/feedback on the billing API host).
// The endpoint accepts anonymous callers, so a missing/expired credential
// never blocks a submission -- when the CLI config has a billing agent key we
// attach it so the row records the account, otherwise we post without it.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const MAX_FEEDBACK_MESSAGE_CHARS = 4000;
export const MAX_FEEDBACK_CONTEXT_BYTES = 4096;
export const FEEDBACK_KINDS = ["feature", "bug", "other"];
export const DEFAULT_FEEDBACK_URL = "https://tessera.storage/api/v1/feedback";
export const DEFAULT_FEEDBACK_TIMEOUT_MS = Number(process.env.TESSERA_FEEDBACK_TIMEOUT_MS || 15000);

function tesseraHome(env) {
  return env.TESSERA_HOME || join(homedir(), ".tessera");
}

// Read the non-secret-enough bits we need from the CLI config: the billing API
// base URL and the owner agent key. Missing or unreadable config is fine.
export function readFeedbackConfig({ env = process.env, homeDir } = {}) {
  const home = homeDir || tesseraHome(env);
  const path = join(home, "config.json");
  if (!existsSync(path)) return {};
  try {
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    return {
      apiUrl: typeof cfg.billing_api_url === "string" ? cfg.billing_api_url : "",
      apiKey: typeof cfg.billing_agent_key === "string" ? cfg.billing_agent_key : "",
    };
  } catch {
    return {};
  }
}

export function resolveFeedbackTarget({ env = process.env, homeDir, url, apiKey } = {}) {
  // homeDir === null means "ignore any CLI config file" (the hosted server is
  // not the caller's machine); an explicit path or undefined reads that dir.
  const allowConfig = homeDir !== null;
  const cfg = allowConfig ? readFeedbackConfig({ env, homeDir: homeDir || undefined }) : {};
  const explicit = url || env.TESSERA_FEEDBACK_URL || "";
  let target = explicit;
  if (!target && cfg.apiUrl) {
    target = `${cfg.apiUrl.replace(/\/+$/, "")}/feedback`;
  }
  if (!target) target = DEFAULT_FEEDBACK_URL;
  const key = apiKey || env.TESSERA_API_KEY || cfg.apiKey || "";
  return { url: target, apiKey: key.startsWith("tsk_") ? key : "" };
}

function errorText(body, status) {
  if (body && typeof body === "object") {
    const code = typeof body.error === "string" ? body.error : "";
    const msg =
      typeof body.message === "string"
        ? body.message
        : typeof body.detail === "string"
          ? body.detail
          : typeof body.detail === "object" && body.detail
            ? body.detail.message || body.detail.error || JSON.stringify(body.detail)
            : "";
    if (code && msg) return `${code}: ${msg}`;
    if (code) return code;
    if (msg) return msg;
  }
  return `HTTP ${status}`;
}

// Submit one note. Returns { ok: true, id, status, kind, created_at, url }
// or { ok: false, error }. Never throws for validation or transport failures.
export async function submitFeedback(
  { message, kind = "feature", contact_email, context } = {},
  { env = process.env, homeDir, url, apiKey, timeoutMs, fetchImpl } = {},
) {
  const text = typeof message === "string" ? message.trim() : "";
  if (!text) {
    return { ok: false, error: "message is required (non-empty text)." };
  }
  if (text.length > MAX_FEEDBACK_MESSAGE_CHARS) {
    return {
      ok: false,
      error: `message is too long (${text.length} characters; max ${MAX_FEEDBACK_MESSAGE_CHARS}).`,
    };
  }
  const normalizedKind = String(kind ?? "feature").trim().toLowerCase();
  if (!FEEDBACK_KINDS.includes(normalizedKind)) {
    return { ok: false, error: `kind must be one of: ${FEEDBACK_KINDS.join(", ")}.` };
  }
  const payload = { message: text, kind: normalizedKind, source: "mcp", context: context ?? null };
  if (typeof contact_email === "string" && contact_email.trim()) {
    payload.contact_email = contact_email.trim();
  }
  if (payload.context) {
    const serialized = JSON.stringify(payload.context);
    if (Buffer.byteLength(serialized, "utf8") > MAX_FEEDBACK_CONTEXT_BYTES) {
      return {
        ok: false,
        error: `context is too large (max ${MAX_FEEDBACK_CONTEXT_BYTES} bytes serialized).`,
      };
    }
  } else {
    delete payload.context;
  }

  const target = resolveFeedbackTarget({ env, homeDir, url, apiKey });
  const fetchFn = fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const limit = Number(timeoutMs ?? DEFAULT_FEEDBACK_TIMEOUT_MS) || 15000;
  const timer = setTimeout(() => controller.abort(), limit);
  try {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    const resp = await fetchFn(target.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }
    if (!resp.ok) {
      return { ok: false, error: `feedback not accepted: ${errorText(body, resp.status)}`, status: resp.status };
    }
    return {
      ok: true,
      id: body?.id,
      status: body?.status ?? "received",
      kind: body?.kind ?? normalizedKind,
      created_at: body?.created_at,
      url: target.url,
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      return { ok: false, error: `feedback request timed out after ${limit}ms (${target.url}).` };
    }
    return { ok: false, error: `could not reach feedback service: ${err?.message ?? err}` };
  } finally {
    clearTimeout(timer);
  }
}
