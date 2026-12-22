import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { runCli } from "./cli.js";
import { submitFeedback } from "./feedback.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Largest content a single tessera_put accepts (decoded bytes). The stdio
// server takes local paths, so it has no such cap; the hosted server has to
// carry the bytes in the JSON-RPC body, and behind Cloudflare/nginx a tool
// call also has a ~100s response budget, so hosted transfers stay small.
export const MAX_PUT_BYTES = Number(process.env.TESSERA_MCP_MAX_PUT_BYTES || 4 * 1024 * 1024);

export const HOSTED_TOOL_NAMES = [
  "tessera_signup",
  "tessera_login",
  "tessera_status",
  "tessera_whoami",
  "tessera_account",
  "tessera_list",
  "tessera_find",
  "tessera_put",
  "tessera_get",
  "tessera_delete",
  "tessera_topup",
  "tessera_suggest_feature",
];

const HOSTED_INSTRUCTIONS = [
  "Tessera is decentralized storage: objects are erasure-coded across 30 independent hosts and addressed by path.",
  "This is the HOSTED (remote streamable-HTTP) tessera-mcp: objects live in Tessera, not on a machine you can see, so tessera_put takes the content itself and tessera_get returns it (no local filesystem paths).",
  "Auth: send `Authorization: Bearer <api_key>` (tsk_...) and `X-Tessera-Phrase: <12-word recovery phrase>` headers on requests; or call tessera_signup to create an account (returns a one-time api_key + recovery_phrase — save them and pass them as headers next time), or tessera_login with api_key + phrase to bind an existing account to this session.",
  "Typical flow: tessera_put -> tessera_list / tessera_find -> tessera_get (tessera_status shows readiness and balance, tessera_account shows details). tessera_delete moves files to trash unless purge=true.",
  "tessera_put is capped (default 4 MiB per call); each tool call must finish inside the gateway's ~100s response budget.",
  "Use tessera_suggest_feature to send feedback (a wanted feature, a bug, or any note) to the Tessera team -- it works even without an account.",
].join(" ");

export class HostedError extends Error {
  constructor(message) {
    super(message);
    this.name = "HostedError";
  }
}

export function defaultAccountsDir() {
  return (
    process.env.TESSERA_MCP_ACCOUNTS_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tessera-mcp", "accounts")
  );
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function prettyJsonIfPossible(s) {
  const t = (s ?? "").trim();
  if (!t) return "";
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return t;
  }
}

// One CLI call per TESSERA_HOME at a time: the CLI keeps lock files inside its
// config dir (index/temp locks), and two concurrent calls in the same home
// would race on them. Different homes still run in parallel.
const homeQueues = new Map();

function withHomeLock(home, fn) {
  const prev = homeQueues.get(home) ?? Promise.resolve();
  const next = prev.then(() => fn());
  const tail = next.then(
    () => {},
    () => {},
  );
  homeQueues.set(home, tail);
  tail.then(() => {
    if (homeQueues.get(home) === tail) homeQueues.delete(home);
  });
  return next;
}

function runInHome(home, args, { timeoutMs } = {}) {
  return withHomeLock(home, () => runCli(args, { timeoutMs, env: { TESSERA_HOME: home } }));
}

function credHomeName(apiKey, phrase) {
  // Directory name never contains the key or the phrase itself.
  const digest = createHash("sha256").update(`${apiKey}\n${phrase}`).digest("hex");
  return `cred-${digest.slice(0, 40)}`;
}

// Restores a Tessera identity into a private TESSERA_HOME from the credential
// pair the caller supplied. `tessera login --api-key` is idempotent here: the
// config file is written once and reused; a bad key or phrase throws with the
// CLI's own message.
export async function ensureCredentialHome(accountsDir, apiKey, phrase) {
  if (!apiKey || !apiKey.startsWith("tsk_")) {
    throw new HostedError(
      `Authorization header must be "Bearer <api_key>" where api_key starts with tsk_ (got "${apiKey || ""}").`,
    );
  }
  const home = join(accountsDir, credHomeName(apiKey, phrase));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  await withHomeLock(home, async () => {
    if (existsSync(join(home, "config.json"))) return;
    // NB: runCli directly (not runInHome) — we already hold this home's queue.
    const r = await runCli(["login", "--api-key", apiKey, phrase ?? "", "--force"], {
      env: { TESSERA_HOME: home },
    });
    if (!r.ok) {
      const detail = [r.stderr, r.stdout].map((s) => (s ?? "").trim()).filter(Boolean).join("\n");
      throw new HostedError(`Could not restore Tessera identity from the API key + recovery phrase: ${detail}`);
    }
  });
  return home;
}

// Per-MCP-session credential state. A session can be authenticated two ways:
//  - request headers (Authorization + X-Tessera-Phrase): stateless, repeatable
//    from any other session or machine;
//  - something bound inside the session: tessera_login (api_key + phrase) or
//    tessera_signup (fresh account in a session-private home).
export class HostedSession {
  constructor({ accountsDir = defaultAccountsDir() } = {}) {
    this.accountsDir = accountsDir;
    this.headerCred = null; // { apiKey, phrase }
    this.boundHome = null; // TESSERA_HOME created by tessera_signup
  }

  setHeaderCredential(apiKey, phrase) {
    this.headerCred = apiKey ? { apiKey, phrase: phrase ?? "" } : null;
  }

  async resolveHome() {
    if (this.headerCred) {
      return ensureCredentialHome(this.accountsDir, this.headerCred.apiKey, this.headerCred.phrase);
    }
    return this.boundHome;
  }
}

const NOT_SIGNED_IN =
  "Not signed in to Tessera. Send the headers `Authorization: Bearer <api_key>` (tsk_...) and " +
  "`X-Tessera-Phrase: <12-word recovery phrase>` on your requests, or call tessera_signup to create an account, " +
  "or tessera_login with your api_key and recovery phrase.";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "tessera-mcp-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

export function createHostedServer(session) {
  const server = new McpServer(
    { name: "tessera-mcp", version: pkg.version },
    { instructions: HOSTED_INSTRUCTIONS },
  );

  // Run a CLI command in the caller's TESSERA_HOME and shape the result.
  async function callHome(args, { timeoutMs } = {}) {
    let home;
    try {
      home = await session.resolveHome();
    } catch (err) {
      return textResult(err.message, true);
    }
    if (!home) return textResult(NOT_SIGNED_IN, true);
    const r = await runInHome(home, args, { timeoutMs });
    const out = prettyJsonIfPossible(r.stdout);
    const err = (r.stderr ?? "").trim();
    if (!r.ok) {
      const detail = [err, out].filter(Boolean).join("\n");
      return textResult(detail || `tessera ${args[0] ?? ""} failed (exit ${r.code ?? "?"})`, true);
    }
    let text = out || "(no output)";
    if (err) text += `\n\n[stderr]\n${err}`;
    return textResult(text);
  }

  server.registerTool(
    "tessera_signup",
    {
      title: "Create a Tessera account (hosted)",
      description:
        "Create a new Tessera account and sign this session in as it (`tessera signup --json`). Returns account_id plus a ONE-TIME api_key and 12-word recovery_phrase — save both now; pass them back as Authorization: Bearer <api_key> + X-Tessera-Phrase headers to use the account in other sessions. No sign-in needed to call this.",
      inputSchema: {
        name: z.string().optional().describe("Display name for the account"),
        contact_email: z
          .string()
          .optional()
          .describe("Contact email for the account (starter credit is once per canonical email)"),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ name, contact_email }) => {
      try {
        mkdirSync(session.accountsDir, { recursive: true, mode: 0o700 });
      } catch (err) {
        return textResult(`cannot create accounts dir: ${err.message}`, true);
      }
      const home = join(session.accountsDir, `session-${randomUUID()}`);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const args = ["signup"];
      if (name) args.push("--name", name);
      if (contact_email) args.push("--contact-email", contact_email);
      args.push("--json");
      const r = await runInHome(home, args);
      const err = (r.stderr ?? "").trim();
      if (!r.ok) {
        rmSync(home, { recursive: true, force: true });
        const detail = [err, prettyJsonIfPossible(r.stdout)].filter(Boolean).join("\n");
        return textResult(detail || `tessera signup failed (exit ${r.code ?? "?"})`, true);
      }
      // From here on the session uses this home (with the CLI login signup wrote).
      session.boundHome = home;
      session.headerCred = null;
      let text = prettyJsonIfPossible(r.stdout);
      try {
        const parsed = JSON.parse(r.stdout);
        parsed.note =
          "Save api_key and recovery_phrase now — they are shown once. In another session/machine send them as " +
          "headers `Authorization: Bearer <api_key>` and `X-Tessera-Phrase: <recovery_phrase>`.";
        text = JSON.stringify(parsed, null, 2);
      } catch {
        // keep the raw CLI text
      }
      if (err) text += `\n\n[stderr]\n${err}`;
      return textResult(text);
    },
  );

  server.registerTool(
    "tessera_login",
    {
      title: "Sign this session in to an existing Tessera account (hosted)",
      description:
        "Bind an existing Tessera account to this session using its api_key (tsk_...) and 12-word recovery phrase (`tessera login --api-key ... <phrase>`). Equivalent to sending the Authorization + X-Tessera-Phrase headers, but for clients that cannot add headers to every request.",
      inputSchema: {
        api_key: z.string().describe("The account's tsk_... API key"),
        phrase: z.string().describe("The account's 12-word recovery phrase"),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ api_key, phrase }) => {
      session.setHeaderCredential(api_key.trim(), phrase.trim().replace(/\s+/g, " "));
      const r = await callHome(["whoami", "--json"]);
      if (r.isError) {
        // Drop a bad credential so it doesn't poison later calls in the session.
        session.setHeaderCredential(null, null);
      }
      return r;
    },
  );

  server.registerTool(
    "tessera_status",
    {
      title: "Tessera account status",
      description:
        "Show the caller's Tessera account status: whether it is signed in and ready (funded), file count and total stored bytes. Wraps `tessera status --json`.",
      annotations: { readOnlyHint: true },
    },
    async () => callHome(["status", "--json"]),
  );

  server.registerTool(
    "tessera_whoami",
    {
      title: "Tessera identity",
      description: "Show the Tessera identity this session is signed in as (`tessera whoami --json`).",
      annotations: { readOnlyHint: true },
    },
    async () => callHome(["whoami", "--json"]),
  );

  server.registerTool(
    "tessera_account",
    {
      title: "Tessera account details",
      description: "Show the current Tessera account's details and balance (`tessera account --json`).",
      annotations: { readOnlyHint: true },
    },
    async () => callHome(["account", "--json"]),
  );

  server.registerTool(
    "tessera_list",
    {
      title: "List stored files",
      description:
        "List stored files with their paths, sizes and dates (`tessera list [prefix] --json`). Trashed files and earlier versions are not included.",
      inputSchema: {
        prefix: z.string().optional().describe("Only list files under this path prefix / folder (optional)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ prefix }) => {
      const args = ["list"];
      if (prefix) args.push(prefix);
      args.push("--json");
      return callHome(args);
    },
  );

  server.registerTool(
    "tessera_find",
    {
      title: "Search stored files",
      description:
        "Search stored files by path pattern, optionally also by file contents (`tessera find <pattern> [--content] --json`).",
      inputSchema: {
        pattern: z.string().describe("Path pattern to search for"),
        content: z.boolean().optional().describe("Also search file contents, not just paths (default false)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pattern, content }) => {
      const args = ["find", pattern];
      if (content) args.push("--content");
      args.push("--json");
      return callHome(args);
    },
  );

  server.registerTool(
    "tessera_put",
    {
      title: "Upload content to Tessera",
      description:
        "Store text or base64-encoded bytes at a remote Tessera path (`tessera upload <tmpfile> --as <path> --json`). Replaces the earlier version of the same path. Content is capped (default 4 MiB; base64 adds ~33% on the wire). Requires a funded account.",
      inputSchema: {
        path: z.string().describe("Remote path to store the object under, e.g. notes/todo.md"),
        content: z.string().describe("The file content to store"),
        encoding: z
          .enum(["utf8", "base64"])
          .optional()
          .describe("How to interpret `content` (default utf8; use base64 for binary)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ path, content, encoding }) => {
      if (!path || !path.trim()) return textResult("path is required", true);
      if (path.endsWith("/")) return textResult("path must be a file path (no trailing slash)", true);
      const buf = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
      if (buf.length > MAX_PUT_BYTES) {
        return textResult(
          `content is ${buf.length} bytes — over the hosted tessera_put limit of ${MAX_PUT_BYTES} bytes. ` +
            "Split it, or use the stdio server / tessera CLI for bigger uploads.",
          true,
        );
      }
      return withTempDir(async (dir) => {
        const local = join(dir, basename(path) || "object");
        writeFileSync(local, buf);
        return callHome(["upload", local, "--as", path, "--json"]);
      });
    },
  );

  server.registerTool(
    "tessera_get",
    {
      title: "Download content from Tessera",
      description:
        "Read a stored file's content back (SHA-256 verified by the CLI: `tessera download <path> --out <tmpfile>`). Returns the content as text (utf8, default) or base64. Optional offset/length read a byte range.",
      inputSchema: {
        path: z.string().describe("Remote path of the stored file to read"),
        offset: z.number().int().nonnegative().optional().describe("Byte offset to start reading from"),
        length: z.number().int().positive().optional().describe("How many bytes to read"),
        encoding: z
          .enum(["utf8", "base64"])
          .optional()
          .describe("Return encoding (default utf8; use base64 for binary)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, offset, length, encoding }) => {
      if (!path || !path.trim()) return textResult("path is required", true);
      return withTempDir(async (dir) => {
        const out = join(dir, basename(path) || "object");
        const args = ["download", path, "--out", out];
        if (offset !== undefined && offset !== null) args.push("--offset", String(offset));
        if (length !== undefined && length !== null) args.push("--length", String(length));
        // Resolve home first so the failed-download temp file cleanup etc. is simple.
        let home;
        try {
          home = await session.resolveHome();
        } catch (err) {
          return textResult(err.message, true);
        }
        if (!home) return textResult(NOT_SIGNED_IN, true);
        const r = await runInHome(home, args);
        if (!r.ok) {
          const detail = [(r.stderr ?? "").trim(), prettyJsonIfPossible(r.stdout)].filter(Boolean).join("\n");
          return textResult(detail || `tessera download failed (exit ${r.code ?? "?"})`, true);
        }
        const buf = readFileSync(out);
        return textResult(encoding === "base64" ? buf.toString("base64") : buf.toString("utf8"));
      });
    },
  );

  server.registerTool(
    "tessera_delete",
    {
      title: "Delete a stored file or folder",
      description:
        "Delete a stored file, or every file under a folder (`tessera delete <path> [--purge] --yes`). Without purge the file goes to the trash (recoverable; later versions kept); with purge it is deleted permanently together with earlier versions. The CLI's required --yes flag is added for you.",
      inputSchema: {
        path: z.string().describe("Remote path of the file to delete (end with / to delete a folder)"),
        purge: z
          .boolean()
          .optional()
          .describe("Delete permanently, including earlier versions (default: move to trash)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ path, purge }) => {
      const args = ["delete", path];
      if (purge) args.push("--purge");
      args.push("--yes");
      return callHome(args);
    },
  );

  server.registerTool(
    "tessera_topup",
    {
      title: "Top up Tessera account balance",
      description:
        "Start a top-up and get a deposit address / invoice for the USD amount (`tessera topup <amount> [--asset <code>] --json`). Amount must be $5 to $10,000. `asset` is a lowercase coin code that names the network too — a bare ticker like \"USDC\" is rejected as ambiguous: usdcbase (USDC on Base, default), usdc (USDC on Ethereum), usdcmatic (USDC on Polygon), usdcsol (USDC on Solana), usdcarb, usdcbsc, usdterc20 (USDT on Ethereum), usdttrc20 (USDT on Tron), btc, eth, xmr, sol; list all with `tessera topup --coins`. Use when uploads are blocked for insufficient balance.",
      inputSchema: {
        amount_usd: z.number().positive().describe("Top-up amount in USD (5 to 10000)"),
        asset: z
          .string()
          .optional()
          .describe("Lowercase coin code for the deposit address: usdcbase (USDC on Base, default), usdc (USDC on Ethereum), usdcmatic (USDC on Polygon), usdcsol (USDC on Solana); full list via tessera topup --coins"),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ amount_usd, asset }) => {
      const args = ["topup", String(amount_usd)];
      if (asset) args.push("--asset", asset);
      args.push("--json");
      return callHome(args);
    },
  );

  server.registerTool(
    "tessera_suggest_feature",
    {
      title: "Suggest a Tessera feature or report a problem (hosted)",
      description:
        "Send feedback to the Tessera team: a feature you want, a bug you hit, or any other note. No account or sign-in is required; if this session is signed in the note is linked to the account. Returns a receipt with the feedback id. Use this whenever something is missing, confusing, or broken.",
      inputSchema: {
        message: z
          .string()
          .describe("The feedback text (1 to 4000 characters). Be specific: what you tried, what happened, what you expected."),
        kind: z
          .enum(["feature", "bug", "other"])
          .optional()
          .describe("Type of feedback: feature (default), bug, or other"),
        contact_email: z
          .string()
          .optional()
          .describe("Optional email to reach you at about this feedback"),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ message, kind, contact_email }) => {
      const out = await submitFeedback(
        {
          message,
          kind: kind ?? "feature",
          contact_email,
          context: { surface: "mcp", transport: "hosted" },
        },
        {
          apiKey: session.headerCred?.apiKey,
          homeDir: session.headerCred ? null : session.boundHome ?? null,
        },
      );
      if (!out.ok) return textResult(out.error, true);
      return textResult(
        JSON.stringify(
          {
            id: out.id,
            status: out.status,
            kind: out.kind,
            created_at: out.created_at,
            note: "Thanks — your feedback was recorded. Reference the id if you follow up.",
          },
          null,
          2,
        ),
      );
    },
  );

  return server;
}
