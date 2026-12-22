import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const helper = here("../skills/agent-routines/scripts/tessera-routines.mjs");
const fakeCli = here("./fake-routines-cli.mjs");
chmodSync(fakeCli, 0o755);

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "tessera-routines-test-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const store = join(dir, "store");
  return { dir, home, store, env: { TESSERA_BIN: fakeCli, TESSERA_HOME: home, FAKE_TESSERA_STORE: store, TESSERA_ROUTINES_ROOT: "routines" } };
}

function run(args, ctx, opts = {}) {
  const res = spawnSync(process.execPath, [helper, ...args], {
    input: opts.input,
    encoding: null,
    env: { ...process.env, ...ctx.env, ...(opts.env ?? {}) },
  });
  const stdout = res.stdout ?? Buffer.alloc(0);
  const stderr = (res.stderr ?? Buffer.alloc(0)).toString("utf8");
  let json = null;
  try {
    json = JSON.parse(stdout.toString("utf8"));
  } catch {
    json = null;
  }
  return { status: res.status, stdout, stderr, json };
}

function ok(args, ctx, opts) {
  const r = run(args, ctx, opts);
  assert.equal(r.status, 0, `expected success: ${args.join(" ")}\nstderr: ${r.stderr}\nstdout: ${r.stdout.toString()}`);
  return r;
}

test("checkpoint saves, loads, keeps history, lists and deletes", () => {
  const ctx = makeEnv();
  const first = Buffer.from('{"step":1,"scratch":"a"}\n');
  const second = Buffer.from('{"step":2,"scratch":"b"}\n');
  const saved = ok(["checkpoint", "save", "task-1"], ctx, { input: first });
  assert.equal(saved.json.path, "routines/checkpoints/task-1/state.json");
  assert.equal(saved.json.bytes, first.length);
  assert.equal(ok(["checkpoint", "load", "task-1"], ctx).stdout.toString(), first.toString());

  ok(["checkpoint", "save", "task-1"], ctx, { input: second });
  assert.equal(ok(["checkpoint", "load", "task-1"], ctx).stdout.toString(), second.toString());

  const history = ok(["checkpoint", "history", "task-1"], ctx).json;
  assert.equal(history.length, 2);
  assert.ok(history.some((v) => v.sha256 === saved.json.sha256));

  const list = ok(["checkpoint", "list"], ctx).json;
  assert.deepEqual(list.checkpoints.map((c) => c.path), ["routines/checkpoints/task-1/state.json"]);

  const deleted = ok(["checkpoint", "delete", "task-1", "--purge"], ctx);
  assert.equal(deleted.json.purge, true);
  assert.equal(run(["checkpoint", "load", "task-1"], ctx).status, 1);
});

test("transcript appends newline-terminated entries and supports tail reads", () => {
  const ctx = makeEnv();
  const one = ok(["transcript", "append", "session-1"], ctx, { input: Buffer.from("user: one\n") });
  assert.equal(one.json.appended_bytes, 10);
  ok(["transcript", "append", "session-1"], ctx, { input: Buffer.from("assistant: two") });
  assert.equal(ok(["transcript", "read", "session-1"], ctx).stdout.toString(), "user: one\nassistant: two\n");
  assert.equal(ok(["transcript", "read", "session-1", "--tail", "1"], ctx).stdout.toString(), "assistant: two\n");
  const list = ok(["transcript", "list"], ctx).json;
  assert.deepEqual(list.transcripts.map((t) => t.path), ["routines/transcripts/session-1/log.jsonl"]);
  ok(["transcript", "delete", "session-1", "--purge"], ctx);
  assert.equal(run(["transcript", "read", "session-1"], ctx).status, 1);
});

test("blackboard isolates boards with a shared path prefix", () => {
  const ctx = makeEnv();
  ok(["blackboard", "set", "job", "plan"], ctx, { input: Buffer.from('{"status":"a"}') });
  ok(["blackboard", "set", "job2", "plan2"], ctx, { input: Buffer.from('{"status":"b"}') });
  assert.equal(ok(["blackboard", "get", "job", "plan"], ctx).stdout.toString(), '{"status":"a"}');
  const list = ok(["blackboard", "list", "job"], ctx).json;
  assert.deepEqual(list.entries.map((e) => e.path), ["routines/blackboard/job/plan"]);
  ok(["blackboard", "delete", "job", "plan", "--purge"], ctx);
  assert.equal(run(["blackboard", "get", "job", "plan"], ctx).status, 1);
});

test("offload stores binary data and reads byte ranges", () => {
  const ctx = makeEnv();
  const buf = randomBytes(2048);
  const put = ok(["offload", "put", "logs/build.bin"], ctx, { input: buf });
  assert.equal(put.json.bytes, buf.length);
  assert.match(put.json.path, /^routines\/artifacts\/logs\/build\.bin$/);
  assert.deepEqual(ok(["offload", "get", "logs/build.bin"], ctx).stdout, buf);
  assert.deepEqual(ok(["offload", "get", "logs/build.bin", "--offset", "100", "--length", "17"], ctx).stdout, buf.subarray(100, 117));
  const outFile = join(ctx.dir, "range.bin");
  ok(["offload", "get", "logs/build.bin", "--length", "10", "--out", outFile], ctx);
  assert.deepEqual(readFileSync(outFile), buf.subarray(0, 10));
  const list = ok(["offload", "list"], ctx).json;
  assert.deepEqual(list.artifacts.map((a) => a.path), ["routines/artifacts/logs/build.bin"]);
  ok(["offload", "delete", "logs/build.bin", "--purge"], ctx);
});

test("capability publishes versions, fetches, and rolls back", () => {
  const ctx = makeEnv();
  const src = join(ctx.dir, "my-skill");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "prompt.md"), "version one\n");
  writeFileSync(join(src, "nested.txt"), "nested\n");

  const first = ok(["capability", "publish", "my-skill", "1.0.0", src], ctx).json;
  assert.equal(first.version, "1.0.0");
  assert.equal(first.archive, "routines/capabilities/my-skill/versions/1.0.0.tar.gz");

  const out1 = join(ctx.dir, "out1");
  ok(["capability", "fetch", "my-skill", "--out", out1], ctx);
  assert.equal(readFileSync(join(out1, "my-skill", "prompt.md"), "utf8"), "version one\n");
  assert.equal(readFileSync(join(out1, "my-skill", "nested.txt"), "utf8"), "nested\n");

  writeFileSync(join(src, "prompt.md"), "version two\n");
  ok(["capability", "publish", "my-skill", "2.0.0", src], ctx);
  assert.equal(ok(["capability", "current", "my-skill"], ctx).json.version, "2.0.0");

  const outOld = join(ctx.dir, "out-old");
  ok(["capability", "fetch", "my-skill", "--version", "1.0.0", "--out", outOld], ctx);
  assert.equal(readFileSync(join(outOld, "my-skill", "prompt.md"), "utf8"), "version one\n");

  const rolled = ok(["capability", "rollback", "my-skill", "1.0.0"], ctx).json;
  assert.equal(rolled.version, "1.0.0");
  const outCurrent = join(ctx.dir, "out-current");
  ok(["capability", "fetch", "my-skill", "--out", outCurrent], ctx);
  assert.equal(readFileSync(join(outCurrent, "my-skill", "prompt.md"), "utf8"), "version one\n");

  const list = ok(["capability", "list", "my-skill"], ctx).json;
  assert.deepEqual(list.versions.map((v) => v.version).sort(), ["1.0.0", "2.0.0"]);
});

test("ledger hash chain verifies and signed records require the public key", () => {
  const ctx = makeEnv();
  const privateKey = join(ctx.dir, "ledger.key");
  const publicKey = join(ctx.dir, "ledger.pub");
  ok(["ledger", "keygen", privateKey, publicKey], ctx);

  const r1 = ok(["ledger", "append", "-", "--key", privateKey], ctx, {
    input: Buffer.from(JSON.stringify({ actor: "owner", decision: "approve", subject: "deploy-1" })),
  });
  assert.ok(r1.json.hash);
  assert.ok(r1.json.signature);
  ok(["ledger", "append", "-", "--key", privateKey], ctx, {
    input: Buffer.from(JSON.stringify({ actor: "owner", decision: "approve", subject: "deploy-2" })),
  });

  const signedVerify = ok(["ledger", "verify", "--pubkey", publicKey], ctx).json;
  assert.equal(signedVerify.valid, true);
  assert.equal(signedVerify.records, 2);

  ok(["ledger", "append", "-"], ctx, {
    input: Buffer.from(JSON.stringify({ actor: "agent", decision: "note", subject: "unsigned" })),
  });
  const chainOnly = ok(["ledger", "verify"], ctx).json;
  assert.equal(chainOnly.valid, true);
  const signedWithUnsigned = run(["ledger", "verify", "--pubkey", publicKey], ctx);
  assert.equal(signedWithUnsigned.status, 1);
  assert.equal(signedWithUnsigned.json.valid, false);

  const tail = ok(["ledger", "list", "--tail", "1"], ctx).json;
  assert.equal(tail[0].subject, "unsigned");
  assert.equal(tail[0].prev_hash, ok(["ledger", "list", "--tail", "2"], ctx).json[0].hash);
});

test("recovery exports an encrypted kit, verifies checksums and remote state", () => {
  const ctx = makeEnv();
  const config = { app_id: "app-test", app_key: "secret-key", indexer_url: "https://example.invalid" };
  writeFileSync(join(ctx.home, "config.json"), JSON.stringify(config));
  writeFileSync(join(ctx.home, "index.json"), JSON.stringify({ paths: { "routines/artifacts/doc.txt": { versions: [] } } }));
  ok(["offload", "put", "doc.txt"], ctx, { input: Buffer.from("hello recovery\n") });

  const passFile = join(ctx.dir, "pass.txt");
  writeFileSync(passFile, "s3cret passphrase\n");
  const kit = join(ctx.dir, "kit");
  const exported = ok(["recovery", "export", kit, "--passphrase-file", passFile], ctx).json;
  assert.equal(exported.keys, "wrapped");
  assert.equal(exported.files, 1);
  assert.ok(existsSync(join(kit, "manifest.json")));
  assert.ok(existsSync(join(kit, "keys.wrapped.json")));
  assert.equal(existsSync(join(kit, "account-config.json")), false);
  assert.equal(statSync(join(kit, "keys.wrapped.json")).mode & 0o777, 0o600);
  const manifest = JSON.parse(readFileSync(join(kit, "manifest.json"), "utf8"));
  assert.equal(manifest.files[0].path, "routines/artifacts/doc.txt");

  const decrypted = join(ctx.dir, "decrypted.json");
  ok(["recovery", "decrypt", kit, "--passphrase-file", passFile, "--out", decrypted], ctx);
  assert.deepEqual(JSON.parse(readFileSync(decrypted, "utf8")), config);
  assert.equal(statSync(decrypted).mode & 0o777, 0o600);
  writeFileSync(join(ctx.dir, "wrong.txt"), "wrong\n");
  assert.notEqual(run(["recovery", "decrypt", kit, "--passphrase-file", join(ctx.dir, "wrong.txt")], ctx).status, 0);

  assert.equal(ok(["recovery", "verify", kit], ctx).json.valid, true);
  const remote = ok(["recovery", "verify", kit, "--remote", "--verify"], ctx).json;
  assert.equal(remote.valid, true);
  assert.equal(remote.remote.ok, true);
  assert.equal(remote.audit.hash_mismatches, 0);

  const kit2 = join(ctx.dir, "kit2");
  ok(["recovery", "export", kit2], ctx);
  assert.ok(existsSync(join(kit2, "account-config.json")));
  assert.equal(existsSync(join(kit2, "keys.wrapped.json")), false);

  writeFileSync(join(kit, "README.md"), "tampered\n");
  assert.equal(run(["recovery", "verify", kit], ctx).status, 1);
});

test("recovery verify flags remote drift and audit hash mismatches", () => {
  const ctx = makeEnv();
  writeFileSync(join(ctx.home, "config.json"), JSON.stringify({ app_id: "app-test", app_key: "secret" }));
  ok(["offload", "put", "a.txt"], ctx, { input: Buffer.from("one") });
  const kit = join(ctx.dir, "kit");
  ok(["recovery", "export", kit], ctx);
  ok(["offload", "put", "a.txt"], ctx, { input: Buffer.from("two") });
  const drift = run(["recovery", "verify", kit, "--remote"], ctx);
  assert.equal(drift.status, 1);
  assert.deepEqual(drift.json.remote.changed, ["routines/artifacts/a.txt"]);

  const badAudit = run(["recovery", "verify", kit, "--verify"], ctx, { env: { FAKE_AUDIT_MISMATCH: "1" } });
  assert.equal(badAudit.status, 1);
  assert.equal(badAudit.json.audit.hash_mismatches, 1);
});
