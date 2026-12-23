// Tool-schema snapshot guard: fails if either shipping server's tools/list or
// server instructions differ from the committed snapshot in
// test/snapshots/tools.json. A deliberate tool-description/schema change is
// accepted by regenerating the snapshot:
//
//   npm run snapshot:accept   (node scripts/tool-snapshot.mjs --accept)
//
// and committing the snapshot diff. Mirrors the bake-off's --accept-schema
// guard so wording changes are always an intended, reviewable diff.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SNAPSHOT_PATH,
  diffSnapshots,
  dumpTools,
  readCommittedSnapshot,
  serializeSnapshot,
} from "../scripts/tool-snapshot.mjs";

// Public-facing tool copy must stay backend-opaque (no vendor internals).
const LEAK_RE = /\b(Sia|Storj|skynet)\b/;

test("tools/list and instructions match the committed tool-schema snapshot", async () => {
  const committed = readCommittedSnapshot();
  assert.ok(
    committed,
    `test/snapshots/tools.json is missing; run \`npm run snapshot:accept\` and commit it`
  );
  const fresh = await dumpTools();
  const changes = diffSnapshots(committed, fresh);
  assert.deepEqual(
    changes,
    [],
    `tool schema drift vs test/snapshots/tools.json:\n  ${changes.join(
      "\n  "
    )}\n\nIf the change is intended, run \`npm run snapshot:accept\` and commit the updated snapshot.`
  );
  // The guard itself must be deterministic: dumping twice yields identical bytes,
  // and the committed file is stored in that canonical form.
  const again = serializeSnapshot(await dumpTools());
  assert.equal(again, serializeSnapshot(fresh), "tools/list dump is not deterministic");
  assert.equal(
    readFileSync(SNAPSHOT_PATH, "utf8"),
    again,
    "test/snapshots/tools.json is not in canonical form (run `npm run snapshot:accept`)"
  );
});

test("committed snapshot is well-formed and backend-opaque", () => {
  const snapshot = readCommittedSnapshot();
  assert.ok(snapshot, "test/snapshots/tools.json is missing");
  assert.equal(snapshot.schema, 1);
  for (const serverName of ["hosted", "stdio"]) {
    const server = snapshot.servers?.[serverName];
    assert.ok(server, `${serverName} server missing from snapshot`);
    assert.equal(typeof server.instructions, "string");
    assert.ok(server.instructions.length > 0, `${serverName} instructions are empty`);
    assert.ok(Array.isArray(server.tools) && server.tools.length > 0, `${serverName} has no tools`);
    for (const tool of server.tools) {
      assert.equal(typeof tool.name, "string");
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 0, `${serverName}.${tool.name} has no description`);
      assert.equal(tool.inputSchema?.type, "object", `${serverName}.${tool.name} inputSchema is not an object schema`);
    }
    // Tools are stored sorted by name so diffs are stable.
    const names = server.tools.map((t) => t.name);
    assert.deepEqual(names, [...names].sort(), `${serverName} snapshot tools are not sorted by name`);
  }
  const leak = JSON.stringify(snapshot).match(LEAK_RE);
  assert.equal(leak, null, `backend name leaked into tool copy: ${leak && leak[0]}`);
});
