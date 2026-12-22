import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

function readJSON(rel) {
  return JSON.parse(readFileSync(join(root, rel), "utf-8"));
}

// Fields accepted by the Cursor plugin manifest schema
// (https://cursor.com/schemas/cursor-plugin/plugin.json, fetched 2026-12-22).
// The schema sets additionalProperties: false, so anything else is rejected.
const ALLOWED_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "description",
  "version",
  "minClientVersions",
  "author",
  "publisher",
  "homepage",
  "repository",
  "license",
  "logo",
  "keywords",
  "category",
  "tags",
  "commands",
  "agents",
  "skills",
  "rules",
  "hooks",
  "variables",
  "mcpServers",
]);

// Backend names that must never appear in public-facing copy.
const LEAK_RE = /\b(Sia|Storj|skynet)\b/;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;
const NAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

test("cursor plugin manifest is present and schema-shaped", () => {
  const manifestPath = join(root, ".cursor-plugin/plugin.json");
  assert.ok(existsSync(manifestPath), ".cursor-plugin/plugin.json is missing");
  const manifest = readJSON(".cursor-plugin/plugin.json");

  for (const key of Object.keys(manifest)) {
    assert.ok(
      ALLOWED_MANIFEST_KEYS.has(key),
      `unexpected manifest field "${key}" (Cursor schema has additionalProperties: false)`
    );
  }
  assert.equal(typeof manifest.name, "string");
  assert.match(manifest.name, NAME_RE, "name must be kebab-case");
  assert.equal(manifest.name, "tessera-storage-mcp");
  assert.equal(manifest.displayName, "Tessera Storage MCP");
  assert.match(manifest.version, SEMVER_RE);
  assert.ok(manifest.description.length > 0 && manifest.description.length <= 200);
  assert.ok(manifest.description.startsWith("Tessera Storage MCP"));
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.author?.name, "TesseraStorage");
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\/github\.com\/TesseraStorage\/tessera-mcp/);

  // Every relative path in the manifest must exist in the repo.
  for (const key of ["logo", "skills", "mcpServers"]) {
    const value = manifest[key];
    assert.ok(value, `manifest.${key} is required`);
    const paths = Array.isArray(value) ? value : [value];
    for (const p of paths) {
      assert.ok(!p.startsWith("/") && !p.includes(".."), `manifest.${key} path must be repo-relative: ${p}`);
      assert.ok(
        existsSync(join(root, p.replace(/^\.\//, ""))),
        `manifest.${key} points at a missing path: ${p}`
      );
    }
  }

  // skills/ must contain at least one SKILL.md per skill directory.
  const skillDirs = readdirSync(join(root, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  assert.ok(skillDirs.length >= 2, "expected at least two skills");
  for (const dir of skillDirs) {
    assert.ok(
      existsSync(join(root, "skills", dir, "SKILL.md")),
      `skills/${dir}/SKILL.md is missing`
    );
  }
});

test("cursor mcp.json matches the repo's .mcp.json server definition", () => {
  const pluginMcp = readJSON("mcp.json");
  const dotMcp = readJSON(".mcp.json");

  assert.deepEqual(Object.keys(pluginMcp.mcpServers), ["tessera"]);
  const server = pluginMcp.mcpServers.tessera;
  assert.equal(server.type, "stdio", "Agent Plugins stdio servers must declare type: stdio");
  assert.equal(server.command, "npx");
  assert.deepEqual(server.args, ["-y", "-p", "tessera-storage-mcp", "tessera-mcp"]);

  const dotServer = dotMcp.mcpServers.tessera;
  assert.equal(dotServer.command, server.command);
  assert.deepEqual(dotServer.args, server.args);
});

test("plugin manifest version is locked to package.json and server.json", () => {
  const pkg = readJSON("package.json");
  const server = readJSON("server.json");
  const manifest = readJSON(".cursor-plugin/plugin.json");

  assert.equal(manifest.version, pkg.version);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].version, pkg.version);
});

test("npm package ships the plugin manifest, mcp.json and logo", () => {
  const pkg = readJSON("package.json");
  for (const entry of [".cursor-plugin", "mcp.json", "assets", "skills", ".claude-plugin"]) {
    assert.ok(pkg.files.includes(entry), `package.json files[] is missing "${entry}"`);
  }
  assert.equal(pkg.license, "MIT");
});

test("public plugin copy stays backend-opaque", () => {
  const manifest = readJSON(".cursor-plugin/plugin.json");
  const pluginMcp = readJSON("mcp.json");
  const blob = JSON.stringify(manifest) + JSON.stringify(pluginMcp);
  assert.doesNotMatch(blob, LEAK_RE);
});
