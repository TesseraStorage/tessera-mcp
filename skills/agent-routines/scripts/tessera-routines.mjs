#!/usr/bin/env node
// tessera-routines.mjs — routine helpers around the tessera CLI.
//
// Utilities implemented:
//   checkpoint   per-action checkpoint / crash-resume state
//   transcript   append-only session transcript archive
//   blackboard   small shared key/value workspace between agents
//   offload      large tool-output / artifact offload with fetchable refs
//   capability   versioned capability library with rollback
//   ledger       hash-chained approval / decision ledger
//   recovery     export + verify a recovery/exit kit
//
// All remote state lives on Tessera under TESSERA_ROUTINES_ROOT (default:
// routines). Set TESSERA_BIN to point at a non-default tessera binary.

import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, scryptSync, createCipheriv, createDecipheriv, sign as cryptoSign, verify as cryptoVerify, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

const TESSERA_BIN = process.env.TESSERA_BIN || "tessera";
const ROOT = (process.env.TESSERA_ROUTINES_ROOT || "routines").replace(/^\/+|\/+$/g, "");

class CliError extends Error {
  constructor(args, code, stdout, stderr) {
    const msg = (stderr || stdout || "").trim();
    super(msg || `tessera ${args[0] ?? ""} failed (exit ${code ?? "?"})`);
    this.name = "CliError";
    this.args = args;
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function fail(message, code = 2) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(code);
}

function usage() {
  process.stderr.write(`Usage: tessera-routines <utility> <command> [args]

Utilities:
  checkpoint save <run> [file|-]            load <run> | history <run> | list | delete <run>
  transcript append <session> [file|-]      read <session> [--tail N] | list | delete <session> [--purge]
  blackboard set <board> <key> [file|-]     get <board> <key> | list <board> | delete <board> <key> [--purge]
  offload put <name> [file|-]               get <name> [--offset N --length N] [--out file] | list [prefix] | delete <name> [--purge]
  capability publish <name> <version> <path>
  capability list <name> | current <name> | fetch <name> [--version V] --out <dir> | rollback <name> <version>
  ledger append <file|-> [--key key.pem]     list [--tail N] | verify [--pubkey key.pem] | keygen <private.pem> <public.pem>
  recovery export <outdir> [--passphrase-file <file>]
  recovery verify <kitdir> [--remote] [--verify]
  recovery decrypt <kitdir> [--passphrase-file <file>] [--out <file>]
`);
}

function cli(args, { input } = {}) {
  const res = spawnSync(TESSERA_BIN, args, {
    encoding: "utf8",
    input,
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
  });
  if (res.error) {
    if (res.error.code === "ENOENT") {
      throw new Error(`tessera CLI not found (looked for "${TESSERA_BIN}" on PATH; set TESSERA_BIN or install from https://tessera.storage/install.sh)`);
    }
    throw res.error;
  }
  if (res.status !== 0) {
    throw new CliError(args, res.status, res.stdout ?? "", res.stderr ?? "");
  }
  return res.stdout ?? "";
}

function cliJson(args, options) {
  const out = cli(args, options).trim();
  if (!out) fail(`tessera ${args[0]} returned no output`);
  try {
    return JSON.parse(out);
  } catch (err) {
    fail(`could not parse tessera ${args[0]} JSON: ${err.message}\n${out.slice(0, 500)}`);
  }
}

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "tessera-routines-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readInput(file) {
  if (!file || file === "-") return readFileSync(0);
  let p = file;
  if (!existsSync(p)) fail(`no such file: ${file}`);
  return readFileSync(p);
}

function isNotFound(err) {
  return err instanceof CliError && /object not found|not found|no such file/i.test(err.stderr || err.message || "");
}

function safeId(value, what = "name") {
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    fail(`invalid ${what} "${value ?? ""}" — use letters, digits, dot, underscore, hyphen (must start alphanumeric)`);
  }
  return value;
}

function safeRel(value, what = "name") {
  if (!value) fail(`${what} is required`);
  const v = String(value).replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "");
  if (!v) fail(`${what} is required`);
  const parts = v.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) fail(`unsafe ${what} "${value}"`);
  return v;
}

function remotePath(...parts) {
  return [ROOT, ...parts].join("/");
}

function parseFlags(argv, valueFlags = [], boolFlags = []) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valueFlags.includes(a)) {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      flags[a] = argv[++i];
    } else if (boolFlags.includes(a)) {
      flags[a] = true;
    } else if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    } else if (a.startsWith("-") && a !== "-") {
      fail(`unknown option: ${a}`);
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function intFlag(flags, name) {
  const raw = flags[name];
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) fail(`${name} expects a non-negative integer, got ${raw}`);
  return n;
}

function pretty(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function normEntry(e) {
  if (!e || typeof e !== "object") return {};
  return {
    path: e.path ?? e.Path ?? "",
    name: e.name ?? e.Name ?? "",
    size: Number(e.size ?? e.Size ?? 0),
    sha256: e.sha256 ?? e.SHA256 ?? "",
    object_id: e.object_id ?? e.ObjectID ?? "",
    updated: e.updated ?? e.Updated ?? null,
    machine: e.machine ?? e.Machine ?? undefined,
  };
}

function uploadBuffer(remote, buf) {
  return withTemp((dir) => {
    const local = join(dir, basename(remote) || "object");
    writeFileSync(local, buf);
    const out = cliJson(["upload", local, "--as", remote, "--json"]);
    const file = out.files?.[0];
    if (!file) {
      const why = out.errors?.[0]?.error || out.errors?.[0]?.Error || "upload returned no files";
      fail(`upload failed for ${remote}: ${why}`);
    }
    return normEntry(file);
  });
}

function downloadBuffer(remote, flags = {}) {
  return withTemp((dir) => {
    const outPath = join(dir, "object");
    const args = ["download", remote, "--out", outPath];
    if (flags.offset !== undefined) args.push("--offset", String(flags.offset));
    if (flags.length !== undefined) args.push("--length", String(flags.length));
    cli(args);
    return readFileSync(outPath);
  });
}

function listPrefix(prefix) {
  const args = ["list"];
  if (prefix) args.push(prefix);
  args.push("--json");
  const out = cliJson(args);
  const arr = Array.isArray(out) ? out : out.files ?? [];
  let entries = arr.map(normEntry);
  if (prefix) {
    const p = prefix.replace(/\/+$/, "");
    entries = entries.filter((e) => e.path === p || e.path.startsWith(p + "/"));
  }
  return entries;
}

function versionsOf(path) {
  const out = cliJson(["versions", path, "--json"]);
  return (Array.isArray(out) ? out : []).map(normEntry);
}

function deleteRemote(path, purge) {
  const args = ["delete", path, "--yes"];
  if (purge) args.push("--purge");
  cli(args);
}

function summary(entry, extra = {}) {
  return {
    path: entry.path,
    bytes: entry.size,
    sha256: entry.sha256,
    object_id: entry.object_id,
    ...extra,
  };
}

function notFoundOrEmpty(fn) {
  try {
    return fn();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------

function cmdCheckpoint(argv) {
  if (argv.length === 0) fail("checkpoint needs a command: save|load|history|list|delete");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "save") {
    const { pos } = parseFlags(args);
    if (pos.length < 1 || pos.length > 2) fail("checkpoint save <run> [file|-]");
    const run = safeId(pos[0], "run");
    const buf = readInput(pos[1]);
    const remote = remotePath("checkpoints", run, "state.json");
    const entry = uploadBuffer(remote, buf);
    pretty(summary(entry, { run, kind: "checkpoint", saved_at: new Date().toISOString() }));
    return;
  }
  if (sub === "load") {
    const { pos } = parseFlags(args);
    if (pos.length !== 1) fail("checkpoint load <run>");
    const run = safeId(pos[0], "run");
    process.stdout.write(downloadBuffer(remotePath("checkpoints", run, "state.json")));
    return;
  }
  if (sub === "history") {
    const { pos } = parseFlags(args);
    if (pos.length !== 1) fail("checkpoint history <run>");
    const run = safeId(pos[0], "run");
    pretty(versionsOf(remotePath("checkpoints", run, "state.json")));
    return;
  }
  if (sub === "list") {
    const { pos } = parseFlags(args, [], []);
    if (pos.length !== 0) fail("checkpoint list");
    pretty({ checkpoints: listPrefix(remotePath("checkpoints")) });
    return;
  }
  if (sub === "delete") {
    const { pos, flags } = parseFlags(args, [], ["--purge"]);
    if (pos.length !== 1) fail("checkpoint delete <run> [--purge]");
    const run = safeId(pos[0], "run");
    const remote = remotePath("checkpoints", run, "state.json");
    deleteRemote(remote, Boolean(flags["--purge"]));
    pretty({ deleted: remote, purge: Boolean(flags["--purge"]) });
    return;
  }
  fail(`unknown checkpoint command: ${sub}`);
}

// ---------------------------------------------------------------------------

function cmdTranscript(argv) {
  if (argv.length === 0) fail("transcript needs a command: append|read|list");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "append") {
    const { pos } = parseFlags(args);
    if (pos.length < 1 || pos.length > 2) fail("transcript append <session> [file|-]");
    const session = safeId(pos[0], "session");
    const remote = remotePath("transcripts", session, "log.jsonl");
    const existing = notFoundOrEmpty(() => downloadBuffer(remote));
    let add = readInput(pos[1]);
    const pieces = [];
    if (existing && existing.length > 0) {
      pieces.push(existing);
      if (existing[existing.length - 1] !== 0x0a) pieces.push(Buffer.from("\n"));
    }
    pieces.push(add);
    if (add.length > 0 && add[add.length - 1] !== 0x0a) pieces.push(Buffer.from("\n"));
    const next = Buffer.concat(pieces);
    const entry = uploadBuffer(remote, next);
    pretty(summary(entry, { session, kind: "transcript", appended_bytes: add.length, total_bytes: next.length }));
    return;
  }
  if (sub === "read") {
    const { pos, flags } = parseFlags(args, ["--tail"]);
    if (pos.length !== 1) fail("transcript read <session> [--tail N]");
    const session = safeId(pos[0], "session");
    const buf = downloadBuffer(remotePath("transcripts", session, "log.jsonl"));
    if (flags["--tail"] !== undefined) {
      const n = intFlag(flags, "--tail");
      const lines = buf.toString("utf8").split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      process.stdout.write(lines.slice(-n).join("\n") + (n > 0 ? "\n" : ""));
    } else {
      process.stdout.write(buf);
    }
    return;
  }
  if (sub === "list") {
    const { pos } = parseFlags(args);
    if (pos.length !== 0) fail("transcript list");
    pretty({ transcripts: listPrefix(remotePath("transcripts")) });
    return;
  }
  if (sub === "delete") {
    const { pos, flags } = parseFlags(args, [], ["--purge"]);
    if (pos.length !== 1) fail("transcript delete <session> [--purge]");
    const session = safeId(pos[0], "session");
    const remote = remotePath("transcripts", session, "log.jsonl");
    deleteRemote(remote, Boolean(flags["--purge"]));
    pretty({ deleted: remote, purge: Boolean(flags["--purge"]) });
    return;
  }
  fail(`unknown transcript command: ${sub}`);
}

// ---------------------------------------------------------------------------

function blackboardPath(board, key) {
  return remotePath("blackboard", safeId(board, "board"), safeId(key, "key"));
}

function cmdBlackboard(argv) {
  if (argv.length === 0) fail("blackboard needs a command: set|get|list|delete");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "set") {
    const { pos } = parseFlags(args);
    if (pos.length < 2 || pos.length > 3) fail("blackboard set <board> <key> [file|-]");
    const remote = blackboardPath(pos[0], pos[1]);
    const buf = readInput(pos[2]);
    const entry = uploadBuffer(remote, buf);
    pretty(summary(entry, { board: pos[0], key: pos[1], kind: "blackboard" }));
    return;
  }
  if (sub === "get") {
    const { pos } = parseFlags(args);
    if (pos.length !== 2) fail("blackboard get <board> <key>");
    process.stdout.write(downloadBuffer(blackboardPath(pos[0], pos[1])));
    return;
  }
  if (sub === "list") {
    const { pos } = parseFlags(args);
    if (pos.length !== 1) fail("blackboard list <board>");
    const board = safeId(pos[0], "board");
    pretty({ board, entries: listPrefix(remotePath("blackboard", board)) });
    return;
  }
  if (sub === "delete") {
    const { pos, flags } = parseFlags(args, [], ["--purge"]);
    if (pos.length !== 2) fail("blackboard delete <board> <key> [--purge]");
    const remote = blackboardPath(pos[0], pos[1]);
    deleteRemote(remote, Boolean(flags["--purge"]));
    pretty({ deleted: remote, purge: Boolean(flags["--purge"]) });
    return;
  }
  fail(`unknown blackboard command: ${sub}`);
}

// ---------------------------------------------------------------------------

function artifactPath(name) {
  return remotePath("artifacts", safeRel(name, "artifact name"));
}

function cmdOffload(argv) {
  if (argv.length === 0) fail("offload needs a command: put|get|list|delete");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "put") {
    const { pos } = parseFlags(args);
    if (pos.length < 1 || pos.length > 2) fail("offload put <name> [file|-]");
    const remote = artifactPath(pos[0]);
    const buf = readInput(pos[1]);
    const entry = uploadBuffer(remote, buf);
    pretty(summary(entry, { kind: "artifact", bytes: buf.length }));
    return;
  }
  if (sub === "get") {
    const { pos, flags } = parseFlags(args, ["--offset", "--length", "--out"]);
    if (pos.length !== 1) fail("offload get <name> [--offset N --length N] [--out file]");
    if (flags["--offset"] !== undefined && flags["--length"] === undefined) fail("--offset also needs --length");
    const remote = artifactPath(pos[0]);
    const opts = {};
    if (flags["--offset"] !== undefined) {
      opts.offset = intFlag(flags, "--offset");
      opts.length = intFlag(flags, "--length");
    } else if (flags["--length"] !== undefined) {
      opts.length = intFlag(flags, "--length");
    }
    const buf = downloadBuffer(remote, opts);
    if (flags["--out"]) {
      writeFileSync(flags["--out"], buf, { mode: 0o644 });
    } else {
      process.stdout.write(buf);
    }
    return;
  }
  if (sub === "list") {
    const { pos } = parseFlags(args);
    if (pos.length > 1) fail("offload list [prefix]");
    const prefix = pos[0] ? artifactPath(pos[0]) : remotePath("artifacts");
    pretty({ artifacts: listPrefix(prefix) });
    return;
  }
  if (sub === "delete") {
    const { pos, flags } = parseFlags(args, [], ["--purge"]);
    if (pos.length !== 1) fail("offload delete <name> [--purge]");
    const remote = artifactPath(pos[0]);
    deleteRemote(remote, Boolean(flags["--purge"]));
    pretty({ deleted: remote, purge: Boolean(flags["--purge"]) });
    return;
  }
  fail(`unknown offload command: ${sub}`);
}

// ---------------------------------------------------------------------------

function capabilityRoot(name) {
  return remotePath("capabilities", safeId(name, "capability name"));
}

function tarGz(pathArg, outFile) {
  const abs = resolve(pathArg);
  const parent = dirname(abs);
  const base = basename(abs);
  const res = spawnSync("tar", ["-czf", outFile, "-C", parent, base], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) fail(`could not run tar: ${res.error.message}`);
  if (res.status !== 0) fail(`tar failed: ${(res.stderr || "").trim()}`);
}

function untarGz(archive, outDir) {
  mkdirSync(outDir, { recursive: true });
  const res = spawnSync("tar", ["-xzf", archive, "-C", outDir], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) fail(`could not run tar: ${res.error.message}`);
  if (res.status !== 0) fail(`tar extract failed: ${(res.stderr || "").trim()}`);
}

function capabilityVersionEntry(name, version) {
  const versionDir = `${capabilityRoot(name)}/versions`;
  const entries = listPrefix(versionDir);
  const filename = `${version}.tar.gz`;
  const entry = entries.find((e) => basename(e.path) === filename);
  return entry || null;
}

function cmdCapability(argv) {
  if (argv.length === 0) fail("capability needs a command: publish|list|current|fetch|rollback");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "publish") {
    const { pos } = parseFlags(args);
    if (pos.length !== 3) fail("capability publish <name> <version> <path>");
    const name = safeId(pos[0], "capability name");
    const version = safeId(pos[1], "version");
    const source = pos[2];
    if (!existsSync(source)) fail(`no such file or directory: ${source}`);
    const st = statSync(source);
    if (!st.isFile() && !st.isDirectory()) fail(`not a file or directory: ${source}`);
    return withTemp((dir) => {
      const archive = join(dir, `${version}.tar.gz`);
      tarGz(source, archive);
      const buf = readFileSync(archive);
      const archivePath = `${capabilityRoot(name)}/versions/${version}.tar.gz`;
      const uploaded = uploadBuffer(archivePath, buf);
      const meta = {
        name,
        version,
        archive: archivePath,
        sha256: uploaded.sha256,
        size: uploaded.size,
        object_id: uploaded.object_id,
        source: basename(resolve(source)),
        published_at: new Date().toISOString(),
      };
      const currentPath = `${capabilityRoot(name)}/current.json`;
      uploadBuffer(currentPath, Buffer.from(JSON.stringify(meta, null, 2) + "\n"));
      pretty(meta);
    });
  }
  if (sub === "list") {
    const { pos } = parseFlags(args);
    if (pos.length !== 1) fail("capability list <name>");
    const name = safeId(pos[0], "capability name");
    const versions = listPrefix(`${capabilityRoot(name)}/versions`)
      .filter((e) => e.path.endsWith(".tar.gz"))
      .map((e) => ({
        version: basename(e.path).replace(/\.tar\.gz$/, ""),
        path: e.path,
        size: e.size,
        sha256: e.sha256,
        object_id: e.object_id,
        updated: e.updated,
      }));
    let current = null;
    const raw = notFoundOrEmpty(() => downloadBuffer(`${capabilityRoot(name)}/current.json`));
    if (raw) {
      try {
        current = JSON.parse(raw.toString("utf8"));
      } catch {
        current = null;
      }
    }
    pretty({ name, current, versions });
    return;
  }
  if (sub === "current") {
    const { pos } = parseFlags(args);
    if (pos.length !== 1) fail("capability current <name>");
    const name = safeId(pos[0], "capability name");
    process.stdout.write(downloadBuffer(`${capabilityRoot(name)}/current.json`));
    return;
  }
  if (sub === "fetch") {
    const { pos, flags } = parseFlags(args, ["--version", "--out"]);
    if (pos.length !== 1) fail("capability fetch <name> [--version V] --out <dir>");
    const name = safeId(pos[0], "capability name");
    if (!flags["--out"]) fail("capability fetch needs --out <dir>");
    let version = flags["--version"];
    if (version) {
      version = safeId(version, "version");
    } else {
      const raw = notFoundOrEmpty(() => downloadBuffer(`${capabilityRoot(name)}/current.json`));
      if (!raw) fail(`${name} has no current version`);
      const current = JSON.parse(raw.toString("utf8"));
      version = current.version;
    }
    const entry = capabilityVersionEntry(name, version);
    if (!entry) fail(`version ${version} of ${name} not found`);
    const archive = downloadBuffer(entry.path);
    if (entry.sha256 && sha256(archive) !== entry.sha256) fail(`sha256 mismatch for ${name}@${version}`);
    return withTemp((dir) => {
      const archiveFile = join(dir, `${version}.tar.gz`);
      writeFileSync(archiveFile, archive);
      untarGz(archiveFile, flags["--out"]);
      pretty({
        name,
        version,
        extracted_to: resolve(flags["--out"]),
        archive: entry.path,
        sha256: entry.sha256,
        verified: true,
      });
    });
  }
  if (sub === "rollback") {
    const { pos } = parseFlags(args);
    if (pos.length !== 2) fail("capability rollback <name> <version>");
    const name = safeId(pos[0], "capability name");
    const version = safeId(pos[1], "version");
    const entry = capabilityVersionEntry(name, version);
    if (!entry) fail(`version ${version} of ${name} not found`);
    const meta = {
      name,
      version,
      archive: entry.path,
      sha256: entry.sha256,
      size: entry.size,
      object_id: entry.object_id,
      source: null,
      published_at: entry.updated,
      rolled_back_at: new Date().toISOString(),
    };
    uploadBuffer(`${capabilityRoot(name)}/current.json`, Buffer.from(JSON.stringify(meta, null, 2) + "\n"));
    pretty(meta);
    return;
  }
  fail(`unknown capability command: ${sub}`);
}

// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort().filter((k) => value[k] !== undefined);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function ledgerPath() {
  return remotePath("ledger", "decisions.jsonl");
}

function ledgerRecordHash(rec) {
  const copy = { ...rec };
  delete copy.hash;
  delete copy.signature;
  return sha256(Buffer.from(canonicalJson(copy), "utf8"));
}

function signWithKey(data, privateKeyPath) {
  const key = createPrivateKey(readFileSync(privateKeyPath));
  const type = key.asymmetricKeyType;
  const input = Buffer.from(data, "utf8");
  const sig = type === "ed25519" || type === "ed448" ? cryptoSign(null, input, key) : cryptoSign("sha256", input, key);
  return { alg: type, value: sig.toString("base64") };
}

function verifyWithKey(data, signature, publicKeyPath) {
  try {
    const key = createPublicKey(readFileSync(publicKeyPath));
    const input = Buffer.from(data, "utf8");
    const buf = Buffer.from(signature.value, "base64");
    const type = signature.alg || key.asymmetricKeyType;
    return type === "ed25519" || type === "ed448" ? cryptoVerify(null, input, key, buf) : cryptoVerify("sha256", input, key, buf);
  } catch {
    return false;
  }
}

function readLedger() {
  const raw = notFoundOrEmpty(() => downloadBuffer(ledgerPath()));
  if (!raw) return [];
  const lines = raw.toString("utf8").split(/\r?\n/).filter((l) => l.trim());
  return lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      fail(`ledger line ${i + 1} is not valid JSON: ${err.message}`);
    }
  });
}

function cmdLedger(argv) {
  if (argv.length === 0) fail("ledger needs a command: append|list|verify|keygen");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "keygen") {
    const { pos } = parseFlags(args);
    if (pos.length !== 2) fail("ledger keygen <private.pem> <public.pem>");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(pos[0], privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    chmodSync(pos[0], 0o600);
    writeFileSync(pos[1], publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
    pretty({ private_key: pos[0], public_key: pos[1], algorithm: "ed25519" });
    return;
  }
  if (sub === "append") {
    const { pos, flags } = parseFlags(args, ["--key"]);
    if (pos.length > 1) fail("ledger append <file|-> [--key key.pem]");
    const input = readInput(pos[0]);
    let record;
    try {
      record = JSON.parse(input.toString("utf8"));
    } catch (err) {
      fail(`ledger append expects a JSON object: ${err.message}`);
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) fail("ledger append expects a JSON object");
    const existing = readLedger();
    const prev = existing.length ? existing[existing.length - 1] : null;
    const rec = { ...record };
    delete rec.hash;
    delete rec.signature;
    rec.prev_hash = prev ? prev.hash ?? null : null;
    if (!rec.recorded_at) rec.recorded_at = new Date().toISOString();
    rec.hash = ledgerRecordHash(rec);
    if (flags["--key"]) {
      const unsigned = canonicalJson(rec);
      rec.signature = signWithKey(unsigned, flags["--key"]);
    }
    const next = Buffer.from(existing.concat(rec).map((r) => JSON.stringify(r)).join("\n") + "\n");
    uploadBuffer(ledgerPath(), next);
    pretty(rec);
    return;
  }
  if (sub === "list") {
    const { pos, flags } = parseFlags(args, ["--tail"]);
    if (pos.length !== 0) fail("ledger list [--tail N]");
    let records = readLedger();
    if (flags["--tail"] !== undefined) {
      const n = intFlag(flags, "--tail");
      records = records.slice(-n);
    }
    pretty(records);
    return;
  }
  if (sub === "verify") {
    const { pos, flags } = parseFlags(args, ["--pubkey"]);
    if (pos.length !== 0) fail("ledger verify [--pubkey key.pem]");
    const records = readLedger();
    const errors = [];
    let prev = null;
    records.forEach((rec, i) => {
      const expected = ledgerRecordHash(rec);
      if (rec.hash !== expected) errors.push({ record: i + 1, error: "hash mismatch" });
      if ((rec.prev_hash ?? null) !== prev) errors.push({ record: i + 1, error: "prev_hash chain mismatch" });
      if (flags["--pubkey"]) {
        if (!rec.signature) errors.push({ record: i + 1, error: "missing signature" });
        else {
          const copy = { ...rec };
          delete copy.signature;
          if (!verifyWithKey(canonicalJson(copy), rec.signature, flags["--pubkey"])) {
            errors.push({ record: i + 1, error: "signature invalid" });
          }
        }
      }
      prev = rec.hash ?? null;
    });
    pretty({ records: records.length, valid: errors.length === 0, errors });
    if (errors.length) process.exit(1);
    return;
  }
  fail(`unknown ledger command: ${sub}`);
}

// ---------------------------------------------------------------------------

function tesseraHome() {
  return process.env.TESSERA_HOME || join(homedir(), ".tessera");
}

function readPassphrase(flags) {
  if (flags["--passphrase-file"]) {
    const p = flags["--passphrase-file"];
    if (!existsSync(p)) fail(`no such passphrase file: ${p}`);
    return readFileSync(p, "utf8").replace(/\r?\n$/, "");
  }
  if (process.env.TESSERA_KIT_PASSPHRASE) return process.env.TESSERA_KIT_PASSPHRASE;
  return "";
}

function wrapJson(obj, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: "tessera-recovery-keys-v1",
    kdf: "scrypt",
    kdf_params: { N: 32768, r: 8, p: 1 },
    cipher: "aes-256-gcm",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    created_at: new Date().toISOString(),
  };
}

function unwrapJson(wrapped, passphrase) {
  const salt = Buffer.from(wrapped.salt, "base64");
  const iv = Buffer.from(wrapped.iv, "base64");
  const tag = Buffer.from(wrapped.tag, "base64");
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(Buffer.from(wrapped.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8"));
}

function writeJson(file, obj, mode = 0o644) {
  writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode });
}

function cmdRecovery(argv) {
  if (argv.length === 0) fail("recovery needs a command: export|verify|decrypt");
  const sub = argv[0];
  const args = argv.slice(1);
  if (sub === "export") {
    const { pos, flags } = parseFlags(args, ["--passphrase-file"]);
    if (pos.length !== 1) fail("recovery export <outdir> [--passphrase-file <file>]");
    const outdir = resolve(pos[0]);
    mkdirSync(outdir, { recursive: true });
    const home = tesseraHome();
    const configPath = join(home, "config.json");
    if (!existsSync(configPath)) fail(`not logged in: no ${configPath}`);
    const status = cliJson(["status", "--json"]);
    const list = cliJson(["list", "--json"]);
    let audit = null;
    try {
      audit = cliJson(["audit", "--json"]);
    } catch {
      audit = null;
    }
    let localIndex = null;
    try {
      localIndex = JSON.parse(readFileSync(join(home, "index.json"), "utf8"));
    } catch {
      localIndex = null;
    }
    const files = (Array.isArray(list) ? list : list.files ?? []).map((raw) => {
      const e = normEntry(raw);
      const cached = localIndex?.paths?.[e.path]?.versions;
      if (Array.isArray(cached) && cached.length) e.versions = cached;
      return e;
    });
    const manifest = {
      kit_version: 1,
      generated_at: new Date().toISOString(),
      tessera_version: (() => {
        try {
          return cli(["version"]).trim().split(/\r?\n/)[0];
        } catch {
          return null;
        }
      })(),
      account: {
        account_id: status.account_id ?? null,
        ready: status.ready ?? null,
        files: status.files ?? files.length,
        bytes: status.bytes ?? null,
      },
      audit,
      files,
    };
    const written = [];
    writeJson(join(outdir, "manifest.json"), manifest);
    written.push("manifest.json");
    writeJson(join(outdir, "account.json"), status);
    written.push("account.json");
    if (audit) {
      writeJson(join(outdir, "audit.json"), audit);
      written.push("audit.json");
    }
    const passphrase = readPassphrase(flags);
    let keysFile;
    if (passphrase) {
      keysFile = "keys.wrapped.json";
      writeJson(join(outdir, keysFile), wrapJson(JSON.parse(readFileSync(configPath, "utf8")), passphrase), 0o600);
    } else {
      keysFile = "account-config.json";
      copyFileSync(configPath, join(outdir, keysFile));
      chmodSync(join(outdir, keysFile), 0o600);
    }
    written.push(keysFile);
    const readme = `# Tessera recovery / exit kit

Created: ${manifest.generated_at}

This kit contains the account's file manifest (paths, object IDs, SHA-256 and
sizes), audit state, and ${passphrase ? "the account config wrapped with AES-256-GCM using your passphrase" : "the account config (0600, NOT passphrase-wrapped)"}.

## Restore

1. Decrypt the keys (if wrapped) and point TESSERA_HOME at a directory containing
   the decrypted config.json:

       node tessera-routines.mjs recovery decrypt . --passphrase-file <file> --out config.json

   Then set TESSERA_HOME to that directory. (If account-config.json was written,
   copy it to config.json in a fresh TESSERA_HOME.)

2. Verify the local kit checksums:

       node tessera-routines.mjs recovery verify .

3. With the restored config in place, compare the live account against this
   manifest and verify stored object hashes:

       node tessera-routines.mjs recovery verify . --remote --verify

## What is in manifest.json

files[] lists every current object by path, object_id, sha256, size and updated.
Earlier versions (when present in the local index cache) are attached as
versions[]. audit.json (when available) records redundancy state. Use the
object IDs and hashes to reconstruct directly from the storage network or to
re-upload the manifest into another tool.
`;
    writeFileSync(join(outdir, "README.md"), readme);
    written.push("README.md");
    const checksums = {};
    for (const rel of written) checksums[rel] = sha256(readFileSync(join(outdir, rel)));
    writeJson(join(outdir, "checksums.json"), { generated_at: manifest.generated_at, files: checksums });
    pretty({
      outdir,
      files: files.length,
      keys: passphrase ? "wrapped" : "unwrapped",
      key_file: keysFile,
      manifest: join(outdir, "manifest.json"),
      checksums: join(outdir, "checksums.json"),
    });
    return;
  }
  if (sub === "verify") {
    const { pos, flags } = parseFlags(args, [], ["--remote", "--verify"]);
    if (pos.length !== 1) fail("recovery verify <kitdir> [--remote] [--verify]");
    const kitdir = resolve(pos[0]);
    const errors = [];
    const checksumsPath = join(kitdir, "checksums.json");
    if (!existsSync(checksumsPath)) fail(`missing ${checksumsPath}`);
    const checksums = JSON.parse(readFileSync(checksumsPath, "utf8"));
    for (const [rel, expected] of Object.entries(checksums.files ?? {})) {
      const p = join(kitdir, rel);
      if (!existsSync(p)) {
        errors.push(`missing kit file: ${rel}`);
        continue;
      }
      if (sha256(readFileSync(p)) !== expected) errors.push(`checksum mismatch: ${rel}`);
    }
    let remote = null;
    let audit = null;
    if (flags["--remote"] || flags["--verify"]) {
      const manifest = JSON.parse(readFileSync(join(kitdir, "manifest.json"), "utf8"));
      if (flags["--remote"]) {
        const live = cliJson(["list", "--json"]);
        const liveFiles = new Map((Array.isArray(live) ? live : live.files ?? []).map((e) => {
          const n = normEntry(e);
          return [n.path, n];
        }));
        const missing = [];
        const changed = [];
        for (const f of manifest.files ?? []) {
          const cur = liveFiles.get(f.path);
          if (!cur) missing.push(f.path);
          else if (cur.sha256 !== f.sha256 || cur.object_id !== f.object_id || cur.size !== f.size) {
            changed.push(f.path);
          }
          liveFiles.delete(f.path);
        }
        remote = { ok: missing.length === 0 && changed.length === 0, missing, changed, extra: [...liveFiles.keys()] };
        if (!remote.ok) errors.push("remote manifest mismatch");
      }
      if (flags["--verify"]) {
        try {
          audit = cliJson(["audit", "--verify", "--json"]);
          if ((audit.hash_mismatches ?? 0) > 0) errors.push("hash mismatches found by audit --verify");
        } catch (err) {
          errors.push(`audit --verify failed: ${err.message}`);
        }
      }
    }
    pretty({ valid: errors.length === 0, errors, remote, audit });
    if (errors.length) process.exit(1);
    return;
  }
  if (sub === "decrypt") {
    const { pos, flags } = parseFlags(args, ["--passphrase-file", "--out"]);
    if (pos.length !== 1) fail("recovery decrypt <kitdir> [--passphrase-file <file>] [--out <file>]");
    const kitdir = resolve(pos[0]);
    const wrappedPath = join(kitdir, "keys.wrapped.json");
    if (!existsSync(wrappedPath)) {
      const fallback = join(kitdir, "account-config.json");
      if (!existsSync(fallback)) fail(`no keys.wrapped.json or account-config.json in ${kitdir}`);
      const text = readFileSync(fallback);
      if (flags["--out"]) writeFileSync(flags["--out"], text, { mode: 0o600 });
      else process.stdout.write(text);
      return;
    }
    const passphrase = readPassphrase(flags);
    if (!passphrase) fail("a passphrase is required: --passphrase-file <file> or TESSERA_KIT_PASSPHRASE");
    let config;
    try {
      config = unwrapJson(JSON.parse(readFileSync(wrappedPath, "utf8")), passphrase);
    } catch (err) {
      fail(`could not decrypt keys: ${err.message}`);
    }
    const text = JSON.stringify(config, null, 2) + "\n";
    if (flags["--out"]) writeFileSync(flags["--out"], text, { mode: 0o600 });
    else process.stdout.write(text);
    return;
  }
  fail(`unknown recovery command: ${sub}`);
}

// ---------------------------------------------------------------------------

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    usage();
    return;
  }
  const utility = argv[0];
  const rest = argv.slice(1);
  try {
    switch (utility) {
      case "checkpoint":
        cmdCheckpoint(rest);
        break;
      case "transcript":
        cmdTranscript(rest);
        break;
      case "blackboard":
        cmdBlackboard(rest);
        break;
      case "offload":
        cmdOffload(rest);
        break;
      case "capability":
        cmdCapability(rest);
        break;
      case "ledger":
        cmdLedger(rest);
        break;
      case "recovery":
        cmdRecovery(rest);
        break;
      default:
        fail(`unknown utility "${utility}" (try --help)`);
    }
  } catch (err) {
    if (err instanceof CliError) {
      const detail = [err.stderr, err.stdout].filter(Boolean).join("").trim();
      fail(detail || err.message, 1);
    }
    fail(err?.message || String(err), 1);
  }
}

main();
