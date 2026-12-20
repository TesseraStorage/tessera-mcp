import { execFile } from "node:child_process";

const DEFAULT_TIMEOUT_MS = Number(process.env.TESSERA_MCP_TIMEOUT_MS || 180_000);

export function cliBin() {
  return process.env.TESSERA_BIN || "tessera";
}

// Runs the tessera CLI and resolves (never rejects) with
// { ok, code, stdout, stderr }.
//
// `env` adds/overrides environment variables for this one call only (used by
// the hosted server to point each caller at its own TESSERA_HOME).
export function runCli(args, { timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      cliBin(),
      args,
      {
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1", TERM: "dumb", ...(env ?? {}) },
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "");
        const err = String(stderr ?? "");
        if (!error) {
          resolve({ ok: true, code: 0, stdout: out, stderr: err });
          return;
        }
        if (error.code === "ENOENT") {
          resolve({
            ok: false,
            code: null,
            stdout: "",
            stderr:
              `tessera CLI not found (looked for "${cliBin()}" on PATH). ` +
              `Install it with:\n  curl -fsSL https://tessera.storage/install.sh | sh\n` +
              `or point TESSERA_BIN at an existing tessera binary.`,
          });
          return;
        }
        if (error.killed) {
          resolve({
            ok: false,
            code: null,
            stdout: out,
            stderr:
              `tessera ${args[0] ?? ""} timed out after ${Math.round(timeoutMs / 1000)}s ` +
              `(raise TESSERA_MCP_TIMEOUT_MS for slow transfers).`,
          });
          return;
        }
        resolve({
          ok: false,
          code: typeof error.code === "number" ? error.code : 1,
          stdout: out,
          stderr: err,
        });
      },
    );
  });
}
