---
name: agent-routines
description: Routine storage utilities for agents on Tessera: per-action checkpoints, transcript archives, shared blackboards, artifact offload, versioned capabilities, approval ledgers, and recovery/exit kits.
license: MIT
---

# Agent routines on Tessera

These are seven routine storage utilities, all backed by ordinary Tessera
objects through the `tessera` CLI:

| Utility | Command prefix |
|---|---|
| Per-action checkpoint / crash-resume state | `checkpoint` |
| Session / transcript archive | `transcript` |
| Shared blackboard between agents | `blackboard` |
| Large tool-output / artifact offload | `offload` |
| Versioned capability / skill library | `capability` |
| Approval / decision ledger | `ledger` |
| Recovery / exit kit | `recovery` |

Install the CLI and have an account first (see the `tessera-storage` skill).
The helper is `scripts/tessera-routines.mjs` in this skill; it needs Node.js 18
or newer. Set `TESSERA_BIN` if the CLI is not on `PATH`. All remote state lives
under `routines/` unless you set `TESSERA_ROUTINES_ROOT`.

The commands print JSON summaries (or raw bytes for `get`/`load`/`read`), so
they compose in scripts. Objects written by these commands count toward normal
storage usage and billing.

## Per-action checkpoint / crash-resume state

Write the current working state after each step; after a crash or context reset,
read the latest state and continue. The remote object is opaque to the helper —
store JSON, YAML, or text. Uploading the same run again keeps the previous copy
as an earlier version (the CLI's normal versioning).

```bash
echo '{"step":3,"next":"process item 4","scratch":{...}}' \
  | scripts/tessera-routines.mjs checkpoint save task-123
scripts/tessera-routines.mjs checkpoint load task-123
scripts/tessera-routines.mjs checkpoint history task-123   # earlier versions
scripts/tessera-routines.mjs checkpoint list
```

Layout: `routines/checkpoints/<run>/state.json`. Use a fresh `run` per task and
treat the latest object as the resume point. One attempt's save overwrites the
previous state; the CLI keeps one previous copy by default (`version_retention`).

## Session / transcript archive

Append one turn/log entry at a time. The helper reads the current log, appends
the new bytes, and stores it back under the same path (the previous copy is an
earlier version). Each appended entry is newline-terminated.

```bash
printf 'user: ...\nassistant: ...\n' \
  | scripts/tessera-routines.mjs transcript append session-abc
scripts/tessera-routines.mjs transcript read session-abc
scripts/tessera-routines.mjs transcript read session-abc --tail 20
scripts/tessera-routines.mjs transcript list
scripts/tessera-routines.mjs transcript delete session-abc --purge
```

Layout: `routines/transcripts/<session>/log.jsonl`. Treat a session as
single-writer (two concurrent appends can race). Put the timestamp/speaker in
the appended line or use one log per session.

## Shared blackboard between agents

Small key/value workspace for concurrent subagents. Each key is a separate
object, so different keys don't overwrite one another. Use `list` to discover
keys, then `get` each one.

```bash
echo '{"owner":"agent-a","status":"waiting"}' \
  | scripts/tessera-routines.mjs blackboard set job-42 plan
scripts/tessera-routines.mjs blackboard get job-42 plan
scripts/tessera-routines.mjs blackboard list job-42
scripts/tessera-routines.mjs blackboard delete job-42 plan
```

Layout: `routines/blackboard/<board>/<key>`. Use one board per task. Keys and
boards are limited to letters, digits, dot, underscore, and hyphen.

## Large tool-output / artifact offload

Store an oversized output and print a small fetchable reference
(`path`, `bytes`, `sha256`, `object_id`) instead of keeping all of it in context.
Read only a byte range when you need part of it.

```bash
some-noisy-command | scripts/tessera-routines.mjs offload put logs/build-output.txt
scripts/tessera-routines.mjs offload get logs/build-output.txt --offset 0 --length 4096
scripts/tessera-routines.mjs offload get logs/build-output.txt --out /tmp/full.txt
scripts/tessera-routines.mjs offload list
scripts/tessera-routines.mjs offload delete logs/build-output.txt --purge
```

Layout: `routines/artifacts/<name>`. `--offset` requires `--length`; omit
`--out` to write the requested bytes to stdout. Use `--purge` only when you
don't need the trash copy.

## Versioned capability / skill library

Publish a file or directory (prompt, tool definitions, config, or skill files)
as a named and explicitly versioned tarball. Publishing writes that immutable
version and then updates the `current` pointer in a separate object. Rollback
only repoints `current`; it never rewrites an earlier version.

```bash
scripts/tessera-routines.mjs capability publish my-skill 1.0.0 ./my-skill/
scripts/tessera-routines.mjs capability list my-skill
scripts/tessera-routines.mjs capability fetch my-skill --out ./restored/
scripts/tessera-routines.mjs capability fetch my-skill --version 1.0.0 --out ./old/
scripts/tessera-routines.mjs capability rollback my-skill 1.0.0
```

Layout: `routines/capabilities/<name>/versions/<version>.tar.gz` and
`routines/capabilities/<name>/current.json`. `fetch` verifies the archive
SHA-256 before extracting. Requires `tar`.

## Approval / decision ledger

Append-only, tamper-evident JSONL ledger for approvals and decision rationales.
Each record carries `prev_hash` and a `hash` over the record, so edits or
reordering are detectable. Add `--key` to Ed25519-sign each record; generate a
key pair with `keygen`, and verify signatures with `--pubkey`.

```bash
scripts/tessera-routines.mjs ledger keygen ./ledger.key ./ledger.pub
printf '%s\n' '{"actor":"owner","decision":"approve","subject":"deploy-42","rationale":"reviewed"}' \
  | scripts/tessera-routines.mjs ledger append - --key ./ledger.key
scripts/tessera-routines.mjs ledger list --tail 5
scripts/tessera-routines.mjs ledger verify --pubkey ./ledger.pub
```

Layout: `routines/ledger/decisions.jsonl`. Input is a JSON object; the helper
adds `recorded_at`, `prev_hash`, `hash`, and optional `signature`. Verification
exits non-zero if a hash, chain link, or signature fails.

## Recovery / exit kit

Export a portable kit with the account file manifest (paths, object IDs,
SHA-256s, sizes, and any cached versions), audit state, and a copy of the account
config wrapped with a passphrase using AES-256-GCM. The kit is meant to let you
verify and reconstruct outside the live session, and to prove directory contents
haven't changed.

```bash
printf 'correct horse battery staple\n' > /tmp/kit-pass.txt
scripts/tessera-routines.mjs recovery export ./recovery-kit --passphrase-file /tmp/kit-pass.txt
scripts/tessera-routines.mjs recovery verify ./recovery-kit
scripts/tessera-routines.mjs recovery verify ./recovery-kit --remote --verify
scripts/tessera-routines.mjs recovery decrypt ./recovery-kit --passphrase-file /tmp/kit-pass.txt --out /tmp/config.json
```

`export` writes `manifest.json`, `account.json`, `audit.json` (when available),
`README.md`, the wrapped keys, and `checksums.json`. Without a passphrase it
writes `account-config.json` (mode 0600) instead of `keys.wrapped.json`.
`verify` checks the kit's internal checksums; with `--remote` it compares the
manifest against the live `tessera list`, and with `--verify` it runs
`tessera audit --verify` to check stored object hashes (this downloads every
object, so reserve it for small accounts or a deliberate full audit). Point
`TESSERA_HOME` at a directory containing the decrypted config to run the remote
checks from a new machine.

## Notes

- Uploading to an existing path makes the old object an earlier version; the CLI
  keeps one previous copy by default. Use `tessera versions <path> --json` or
  the helper's `history`/`list` commands to inspect them.
- Only the root account's own namespace is used. Keep `routines/` dedicated to
  these utilities so a broad `tessera list routines/` stays meaningful.
- For MCP-only agents without a local shell, the same layouts work with the
  `tessera-mcp` tools (`tessera_put`, `tessera_get`, `tessera_list`, and
  `tessera_delete`); transcript append is the one operation that needs the CLI
  helper or `tessera_append` where available.
