#!/usr/bin/env node
// Committed tools/list snapshot guard for tessera-mcp.
//
// Snapshots the exact tools/list result (tool names, titles, descriptions,
// input schemas, annotations) plus server instructions for BOTH servers:
// the hosted streamable-HTTP server (lib/hosted-tools.js) and the stdio
// server (bin/tessera-mcp.js), into test/snapshots/tools.json.
//
// The point: an agent's routing depends on tool descriptions, so any schema /
// description wording change must be a deliberate, reviewed diff. `npm test`
// runs test/tool-schema-snapshot.test.mjs, which fails until the snapshot is
// regenerated on purpose:
//
//   node scripts/tool-snapshot.mjs            check the shipping servers against the snapshot (exit 1 on drift)
//   node scripts/tool-snapshot.mjs --accept   record the current tools/list as the new snapshot of record
//   (npm run snapshot:accept)
//
// No account or network is needed: listing tools never invokes the CLI, and
// the stdio server is spawned against test/fake-tessera.sh.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const SNAPSHOT_PATH = join(REPO_ROOT, "test", "snapshots", "tools.json");

// Recursively sort object keys so serialization is deterministic regardless of
// property insertion order (zod -> JSON Schema emission order, SDK internals).
function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

function sortedTools(tools) {
  return [...(tools || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function dumpHosted(root) {
  const { createHostedServer, HostedSession } = await import(
    pathToFileURL(join(root, "lib", "hosted-tools.js")).href
  );
  const accountsDir = mkdtempSync(join(tmpdir(), "tessera-mcp-snap-"));
  const server = createHostedServer(new HostedSession({ accountsDir }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-snapshot", version: "0.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const list = await client.listTools();
    let instructions = null;
    try {
      instructions = client.getInstructions() ?? null;
    } catch {
      // older SDK without getInstructions
    }
    return { instructions, tools: list.tools };
  } finally {
    await client.close().catch(() => {});
    rmSync(accountsDir, { recursive: true, force: true });
  }
}

async function dumpStdio(root) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "bin", "tessera-mcp.js")],
    env: { ...process.env, TESSERA_BIN: join(root, "test", "fake-tessera.sh") },
  });
  const client = new Client({ name: "tool-snapshot", version: "0.0.0" });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    let instructions = null;
    try {
      instructions = client.getInstructions() ?? null;
    } catch {
      // older SDK without getInstructions
    }
    return { instructions, tools: list.tools };
  } finally {
    await client.close().catch(() => {});
  }
}

// Dump the live tools/list + instructions of both servers in canonical shape.
export async function dumpTools(root = REPO_ROOT) {
  const [hosted, stdio] = await Promise.all([dumpHosted(root), dumpStdio(root)]);
  return {
    schema: 1,
    note:
      "Committed tools/list + instructions snapshot (test/tool-schema-snapshot.test.mjs). " +
      "Regenerate deliberately with `npm run snapshot:accept` and commit the diff.",
    servers: {
      hosted: { instructions: hosted.instructions ?? null, tools: sortedTools(hosted.tools) },
      stdio: { instructions: stdio.instructions ?? null, tools: sortedTools(stdio.tools) },
    },
  };
}

export function serializeSnapshot(snapshot) {
  return JSON.stringify(sortKeysDeep(snapshot), null, 2) + "\n";
}

// Human-readable list of every drift between a committed snapshot and a fresh
// dump: instructions, added/removed tools, and each changed tool field.
export function diffSnapshots(committed, fresh) {
  const changes = [];
  const names = new Set([
    ...Object.keys(committed?.servers || {}),
    ...Object.keys(fresh?.servers || {}),
  ]);
  for (const serverName of [...names].sort()) {
    const before = committed?.servers?.[serverName];
    const after = fresh?.servers?.[serverName];
    if (!before) {
      changes.push(`${serverName}: +server`);
      continue;
    }
    if (!after) {
      changes.push(`${serverName}: -server`);
      continue;
    }
    if ((before.instructions ?? null) !== (after.instructions ?? null)) {
      changes.push(
        `${serverName}.instructions changed (${String(before.instructions ?? "").length} -> ${
          String(after.instructions ?? "").length
        } chars)`
      );
    }
    const beforeTools = new Map((before.tools || []).map((t) => [t.name, t]));
    const afterTools = new Map((after.tools || []).map((t) => [t.name, t]));
    for (const [name, tool] of afterTools) {
      const prev = beforeTools.get(name);
      if (!prev) {
        changes.push(`${serverName}: +tool ${name}`);
        continue;
      }
      const fields = new Set([...Object.keys(prev), ...Object.keys(tool)]);
      for (const field of [...fields].sort()) {
        if (canonicalJson(prev[field]) !== canonicalJson(tool[field])) {
          const detail =
            typeof prev[field] === "string" || typeof tool[field] === "string"
              ? ` (${String(prev[field] ?? "").length} -> ${String(tool[field] ?? "").length} chars)`
              : "";
          changes.push(`${serverName}.${name}.${field} changed${detail}`);
        }
      }
    }
    for (const name of beforeTools.keys()) {
      if (!afterTools.has(name)) changes.push(`${serverName}: -tool ${name}`);
    }
  }
  return changes;
}

export function readCommittedSnapshot(path = SNAPSHOT_PATH) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeSnapshot(snapshot, path = SNAPSHOT_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeSnapshot(snapshot));
}

const isMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const accept = process.argv.includes("--accept");
  const fresh = await dumpTools();
  const committed = readCommittedSnapshot();
  const changes = committed
    ? diffSnapshots(committed, fresh)
    : ["snapshot file missing"];

  if (accept) {
    writeSnapshot(fresh);
    const counts = `${fresh.servers.hosted.tools.length} hosted / ${fresh.servers.stdio.tools.length} stdio tools`;
    if (changes.length) {
      console.log(`accepted tool-schema snapshot (${counts}); changes:\n  ${changes.join("\n  ")}`);
    } else {
      console.log(`tool-schema snapshot already current (${counts})`);
    }
    process.exit(0);
  }

  if (changes.length) {
    console.error(`tool schema drift vs committed snapshot (${SNAPSHOT_PATH}):\n  ${changes.join("\n  ")}`);
    console.error("If the change is intended, run `npm run snapshot:accept` and commit the updated snapshot.");
    process.exit(1);
  }
  console.log(
    `tool-schema snapshot ok (${fresh.servers.hosted.tools.length} hosted / ${fresh.servers.stdio.tools.length} stdio tools)`
  );
  process.exit(0);
}
