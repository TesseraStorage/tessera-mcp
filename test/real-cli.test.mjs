// Runs against a REAL released tessera CLI binary (set TESSERA_BIN to the
// downloaded release; the CI job `real-cli-smoke` does this on every push and
// pull request).
//
// Not part of `npm test`: smoke.test.mjs / hosted.test.mjs use the fake shell
// stub to pin down argument mapping. This file pins down the *contract with
// the real binary* — subcommand names, flag spellings, exit codes and the
// not-logged-in error shape the server has to surface. It never needs an
// account and makes no writes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function here(rel) {
  return fileURLToPath(new URL(rel, import.meta.url));
}

const realCli = process.env.TESSERA_BIN || null;
const skip = realCli ? false : "TESSERA_BIN is not set (run with test:real-cli and point it at a real tessera binary)";

// Subcommands the server wraps, with the flags it passes to each.
const CLI_CONTRACT = {
  status: ["--json"],
  whoami: ["--json"],
  account: ["--json"],
  list: ["--json"],
  upload: ["--as", "--json"],
  download: ["--out"],
  find: ["--content", "--json"],
  topup: ["--asset", "--json"],
  signup: ["--name", "--contact-email", "--secrets-file", "--json"],
  delete: ["--purge", "--yes"],
};

function run(args, env = {}) {
  const r = spawnSync(realCli, args, {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb", ...env },
    timeout: 60_000,
  });
  return {
    code: r.status,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
  };
}

test("TESSERA_BIN is a real tessera release binary (version banner)", { skip }, () => {
  const r = run(["version"]);
  assert.equal(r.code, 0, `tessera version exited ${r.code}: ${r.stderr}`);
  assert.match(r.stdout + r.stderr, /tessera v\d+\.\d+\.\d+/);
});

test("--help lists every subcommand the MCP server calls", { skip }, () => {
  const r = run(["--help"]);
  const help = r.stdout + r.stderr;
  for (const cmd of Object.keys(CLI_CONTRACT)) {
    // The real CLI prints its own argv[0] basename in help lines; usually
    // "tessera", but don't fail on a differently named download.
    assert.match(
      help,
      new RegExp(`\\btessera\\S*\\s+${cmd}\\b`),
      `tessera --help no longer advertises 'tessera ${cmd}'`,
    );
  }
});

test("every flag the server passes exists in the real command's --help", { skip }, () => {
  const missing = [];
  for (const [cmd, flags] of Object.entries(CLI_CONTRACT)) {
    const r = run([cmd, "--help"]);
    assert.equal(r.code, 0, `tessera ${cmd} --help exited ${r.code}: ${r.stderr}`);
    const help = r.stdout + r.stderr;
    for (const flag of flags) {
      if (!help.includes(flag)) missing.push(`tessera ${cmd}: ${flag}`);
    }
  }
  assert.deepEqual(missing, [], `flags missing from real CLI help: ${missing.join(", ")}`);
});

test("MCP server drives the real CLI: tools/list and the not-logged-in error path", { skip }, async () => {
  // Fresh TESSERA_HOME = no config.json = the real CLI's "not logged in" paths.
  const home = mkdtempSync(join(tmpdir(), "tessera-real-cli-home-"));
  const localFile = join(home, "probe.txt");
  writeFileSync(localFile, "hello from real-cli.test.mjs\n");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [here("../bin/tessera-mcp.js")],
    env: { ...process.env, TESSERA_BIN: realCli, TESSERA_HOME: home },
  });
  const client = new Client({ name: "tessera-mcp-real-cli", version: "0.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    assert.ok(tools.some((t) => t.name === "tessera_upload"));

    // The real CLI exits 1 with a plain-text message in this state. The server
    // must surface that as an isError tool result (and must not crash, and
    // must not swallow the CLI's own wording).
    const status = await client.callTool({ name: "tessera_status", arguments: {} });
    assert.equal(status.isError, true);
    assert.match(status.content[0].text, /Not logged in/);

    const list = await client.callTool({ name: "tessera_list", arguments: { prefix: "photos/" } });
    assert.equal(list.isError, true);
    assert.match(list.content[0].text, /Not logged in/);

    const upload = await client.callTool({
      name: "tessera_upload",
      arguments: { path: localFile, as: "probe/probe.txt" },
    });
    assert.equal(upload.isError, true);
    assert.match(upload.content[0].text, /Not logged in/);

    const found = await client.callTool({
      name: "tessera_find",
      arguments: { pattern: "probe", content: true },
    });
    assert.equal(found.isError, true);
    assert.match(found.content[0].text, /Not logged in/);

    const del = await client.callTool({
      name: "tessera_delete",
      arguments: { path: "probe/probe.txt", purge: true },
    });
    assert.equal(del.isError, true);
    assert.match(del.content[0].text, /Not logged in/);
  } finally {
    await client.close();
  }
});
