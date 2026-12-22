#!/usr/bin/env node
// Fake tessera CLI for agent-routines tests. Keeps a tiny object store in
// FAKE_TESSERA_STORE and emulates only the subcommands the helper uses.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const storeDir = process.env.FAKE_TESSERA_STORE;
if (!storeDir) {
  console.error("FAKE_TESSERA_STORE is required");
  process.exit(2);
}
const statePath = join(storeDir, "state.json");
mkdirSync(storeDir, { recursive: true });

function load() {
  if (!existsSync(statePath)) return { objects: {} };
  return JSON.parse(readFileSync(statePath, "utf8"));
}
function save(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}
function log(line) {
  if (process.env.FAKE_ROUTINES_LOG) {
    writeFileSync(process.env.FAKE_ROUTINES_LOG, line + "\n", { flag: "a" });
  }
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function entry(remote, obj) {
  return {
    path: remote,
    name: remote.split("/").pop(),
    size: obj.size,
    sha256: obj.sha256,
    object_id: obj.object_id,
    updated: obj.updated,
    machine: "test",
  };
}
function positional(args) {
  const out = [];
  const valueFlags = new Set(["--as", "--out", "--offset", "--length"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueFlags.has(a)) {
      i++;
    } else if (a === "--json" || a === "--yes" || a === "--purge" || a === "--verify") {
      continue;
    } else if (!a.startsWith("-")) {
      out.push(a);
    }
  }
  return out;
}
function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

const [cmd, ...args] = process.argv.slice(2);
const state = load();

if (cmd === "version") {
  console.log("tessera-fake 0.0.0");
} else if (cmd === "upload") {
  const file = positional(args.slice(0, args.indexOf("--as")))[0];
  const remote = flag(args, "--as");
  if (!file || !remote) {
    console.error("upload needs file and --as remote");
    process.exit(2);
  }
  const buf = readFileSync(file);
  const old = state.objects[remote];
  const versions = old ? [...(old.versions ?? []), { ...old, updated: old.updated }] : [];
  const obj = {
    data: buf.toString("base64"),
    size: buf.length,
    sha256: sha256(buf),
    object_id: "oid-" + sha256(buf).slice(0, 48),
    updated: new Date().toISOString(),
    versions,
  };
  state.objects[remote] = obj;
  save(state);
  log(`upload ${remote} --as ${remote}`);
  console.log(JSON.stringify({ ok: true, uploaded: 1, failed: 0, bytes: buf.length, files: [entry(remote, obj)], errors: [] }));
} else if (cmd === "download") {
  const remote = positional(args.slice(0, args.indexOf("--out") < 0 ? args.length : args.indexOf("--out")))[0];
  const out = flag(args, "--out");
  const obj = state.objects[remote];
  if (!obj) {
    console.error(`ERROR: object not found: ${remote}`);
    process.exit(1);
  }
  let buf = Buffer.from(obj.data, "base64");
  const offset = flag(args, "--offset");
  const length = flag(args, "--length");
  if (offset !== undefined || length !== undefined) {
    const start = Number(offset ?? 0);
    buf = length === undefined ? buf.subarray(start) : buf.subarray(start, start + Number(length));
  }
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, buf);
  } else {
    process.stdout.write(buf);
  }
  log(`download ${remote}${out ? ` --out ${out}` : ""}`);
} else if (cmd === "list") {
  const pos = positional(args);
  const prefix = pos[0] ?? "";
  const files = Object.entries(state.objects)
    .filter(([p]) => p.startsWith(prefix))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([p, o]) => entry(p, o));
  console.log(JSON.stringify({ prefix, count: files.length, bytes: files.reduce((n, f) => n + f.size, 0), files }));
} else if (cmd === "versions") {
  const remote = positional(args)[0];
  const obj = state.objects[remote];
  if (!obj) {
    console.error(`ERROR: object not found: ${remote}`);
    process.exit(1);
  }
  const all = [...(obj.versions ?? []), obj].reverse().map((o) => entry(remote, o));
  console.log(JSON.stringify(all));
} else if (cmd === "delete") {
  const remote = positional(args)[0];
  const obj = state.objects[remote];
  if (!obj) {
    console.error(`ERROR: object not found: ${remote}`);
    process.exit(1);
  }
  if (args.includes("--purge")) delete state.objects[remote];
  else state.objects[remote] = { ...obj, versions: [...(obj.versions ?? []), { ...obj, data: obj.data }], data: obj.data };
  save(state);
  log(`delete ${remote}${args.includes("--purge") ? " --purge" : ""} --yes`);
  console.log(`deleted ${remote}`);
} else if (cmd === "status") {
  const objs = Object.values(state.objects);
  console.log(JSON.stringify({
    account_id: "AGNT-test",
    ready: true,
    files: objs.length,
    bytes: objs.reduce((n, o) => n + o.size, 0),
  }));
} else if (cmd === "audit") {
  console.log(JSON.stringify({
    checked: Object.keys(state.objects).length,
    objects: Object.keys(state.objects).length,
    slabs: Object.keys(state.objects).length,
    min_shards: 10,
    parity_shards: 20,
    bytes: Object.values(state.objects).reduce((n, o) => n + o.size, 0),
    healthy: Object.keys(state.objects).length,
    verified_hashes: args.includes("--verify") ? Object.keys(state.objects).length : 0,
    unverifiable_hashes: 0,
    hash_mismatches: process.env.FAKE_AUDIT_MISMATCH === "1" ? 1 : 0,
    at_risk: process.env.FAKE_AUDIT_MISMATCH === "1"
      ? [{ path: "tampered", size: 1, reason: "hash mismatch" }]
      : [],
  }));
} else {
  console.error(`fake tessera: unknown command ${cmd}`);
  process.exit(2);
}
