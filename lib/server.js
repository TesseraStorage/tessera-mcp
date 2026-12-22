import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { runCli } from "./cli.js";
import { submitFeedback } from "./feedback.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const INSTRUCTIONS = [
  "Tessera is decentralized storage: objects are erasure-coded across 30 independent hosts and addressed by path.",
  "These tools wrap the local `tessera` CLI. `path` arguments for tessera_upload are on THIS machine's filesystem; tessera_download writes a local file.",
  "Start with tessera_status (or tessera_whoami): uploads need a funded account. tessera_signup creates one and shows a one-time API key and recovery phrase — pass secrets_file so they are written to a 0600 file.",
  "Typical flow: tessera_upload -> tessera_list / tessera_find -> tessera_download. tessera_delete moves files to trash unless purge=true; the CLI's required --yes flag is added for you.",
  "Use tessera_suggest_feature to send feedback (a wanted feature, a bug, or any note) to the Tessera team -- it works even without an account.",
].join(" ");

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

async function callCli(args) {
  const r = await runCli(args);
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

export async function startServer() {
  const server = new McpServer(
    { name: "tessera-mcp", version: pkg.version },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "tessera_status",
    {
      title: "Tessera account status",
      description:
        "Show the local Tessera CLI's account status: whether an account is signed in and ready (funded), file count and total stored bytes. Wraps `tessera status --json`.",
      annotations: { readOnlyHint: true },
    },
    async () => callCli(["status", "--json"]),
  );

  server.registerTool(
    "tessera_whoami",
    {
      title: "Tessera identity",
      description: "Show the Tessera identity the local CLI is logged in as (`tessera whoami --json`).",
      annotations: { readOnlyHint: true },
    },
    async () => callCli(["whoami", "--json"]),
  );

  server.registerTool(
    "tessera_account",
    {
      title: "Tessera account details",
      description: "Show the current Tessera account's details and balance (`tessera account --json`).",
      annotations: { readOnlyHint: true },
    },
    async () => callCli(["account", "--json"]),
  );

  server.registerTool(
    "tessera_list",
    {
      title: "List stored files",
      description:
        "List stored files with their paths, sizes and dates (`tessera list [prefix] --json`). Trashed files and earlier versions are not included.",
      inputSchema: {
        prefix: z
          .string()
          .optional()
          .describe("Only list files under this path prefix / folder (optional)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ prefix }) => {
      const args = ["list"];
      if (prefix) args.push(prefix);
      args.push("--json");
      return callCli(args);
    },
  );

  server.registerTool(
    "tessera_upload",
    {
      title: "Upload a file or folder to Tessera",
      description:
        "Upload a local file or a whole folder to Tessera (`tessera upload <path> [--as <remote>] --json`). Returns the stored object details. Requires a funded account and a readable local path.",
      inputSchema: {
        path: z.string().describe("Local file or folder path to upload"),
        as: z
          .string()
          .optional()
          .describe(
            "Remote path to store it under. A folder uploaded without `as` goes under tessera/<folder name>/.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ path, as }) => {
      const args = ["upload", path];
      if (as) args.push("--as", as);
      args.push("--json");
      return callCli(args);
    },
  );

  server.registerTool(
    "tessera_download",
    {
      title: "Download a stored file",
      description:
        "Download a stored file from Tessera to this machine with SHA-256 verification (`tessera download <path> [--out <file>]`). This CLI command prints plain text (no --json); the file is written at the `out` path (or the file name in the current directory).",
      inputSchema: {
        path: z.string().describe("Remote path of the stored file to download"),
        out: z
          .string()
          .optional()
          .describe("Local destination file path (defaults to the file name in the current directory)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, out }) => {
      const args = ["download", path];
      if (out) args.push("--out", out);
      return callCli(args);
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
        content: z
          .boolean()
          .optional()
          .describe("Also search file contents, not just paths (default false)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pattern, content }) => {
      const args = ["find", pattern];
      if (content) args.push("--content");
      args.push("--json");
      return callCli(args);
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
      return callCli(args);
    },
  );

  server.registerTool(
    "tessera_signup",
    {
      title: "Create a Tessera account",
      description:
        "Create a new Tessera account and log this CLI in (`tessera signup --json ...`). Prints the account id plus a ONE-TIME API key and recovery phrase — pass secrets_file to write them to a 0600 file instead (recommended for agents; the output then only names the file).",
      inputSchema: {
        name: z.string().optional().describe("Display name for the account"),
        contact_email: z.string().optional().describe("Contact email for the account"),
        secrets_file: z
          .string()
          .optional()
          .describe(
            "Path to a 0600 file to write the one-time API key and recovery phrase to; with this the output only gives the file path",
          ),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ name, contact_email, secrets_file }) => {
      const args = ["signup"];
      if (name) args.push("--name", name);
      if (contact_email) args.push("--contact-email", contact_email);
      if (secrets_file) args.push("--secrets-file", secrets_file);
      args.push("--json");
      return callCli(args);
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
      return callCli(args);
    },
  );

  server.registerTool(
    "tessera_suggest_feature",
    {
      title: "Suggest a Tessera feature or report a problem",
      description:
        "Send feedback to the Tessera team: a feature you want, a bug you hit, or any other note. No account or sign-in is required; if this machine's Tessera config has an API key the note is linked to the account. Returns a receipt with the feedback id. Use this whenever something is missing, confusing, or broken.",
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
          context: { surface: "mcp", transport: "stdio" },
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

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
