# graft-opfs

`graft-opfs` is the first TypeScript/browser-oriented scaffold for the OPFS-backed
Graft proof of concept described in `graft-opfs-browser-poc-handoff.md`.

This package currently implements:

- a storage adapter boundary for a browser-local Graft store,
- a SQLite-backed logical local-store implementation,
- a sync-first core store contract for steady-state operations,
- local snapshot reads,
- staged write transactions with read-your-write semantics,
- serialized commit validation,
- native compatibility helpers for remote object naming,
- a worker bridge for async transport when the store is hosted elsewhere.

The intended contract is:

- async bootstrap:
  - worker startup,
  - OPFS / wa-sqlite initialization,
  - remote transport setup.
- sync steady-state store operations:
  - begin snapshot,
  - read page,
  - begin write txn,
  - stage page writes,
  - commit / rollback.

This package does not yet implement:

- bilrost commit/segment codecs,
- remote pull/push compatibility.

## Current browser replication smoke

There is now an interim browser-to-browser replication smoke path using the
current JSON object codecs:

- `browser-smoke/seaweedfs-smoke-compose.yml`
  - launches a local SeaweedFS S3 endpoint with static credentials
- `browser-smoke/dev-server.mjs`
  - serves the repo with COOP/COEP headers and proxies S3 requests same-origin
- `browser-smoke/replication-smoke.html`
  - opens two browser workers, writes on peer A, pushes, pulls into peer B,
    writes on peer B, pushes, and pulls back into peer A

The expected successful result currently looks like:

- peer A writes page 1 and pushes commit `1`
- peer B pulls commit `1` and reads `from-peer-a`
- peer B writes page 2 and pushes commit `2`
- peer A pulls commit `2` and reads both `from-peer-a` and `from-peer-b`

This smoke path is intentionally provisional:

- it validates SeaweedFS transport and browser peer behavior now,
- it does not claim native Bun compatibility yet,
- and it will be replaced at the codec layer once bilrost/WASM compatibility is wired in.

## Native compatibility references

These native files define the first compatibility targets:

- `crates/graft/src/remote.rs`
  - remote object naming for commits and segments
- `crates/graft/src/core/cbe.rs`
  - descending CBE64 encoding used in commit object names
- `crates/graft/src/core/commit.rs`
  - commit and segment-index structures
- `crates/graft/src/remote/segment.rs`
  - segment framing and zstd compression semantics
- `crates/graft/src/snapshot.rs`
  - snapshot path semantics
- `crates/graft/src/local/fjall_storage.rs`
  - latest-snapshot validation and commit serialization behavior

## Current architecture

- `src/store/graft-opfs-store.ts`
  - sync logical local store semantics and transaction orchestration
- `src/sqlite/node-sqlite-driver.ts`
  - synchronous SQLite driver for local testing using `node:sqlite`
- `src/sqlite/wa-sqlite-factory.ts`
  - async browser bootstrap for vendored `wa-sqlite` + OPFS
- `src/sqlite/wa-sqlite-sync-runtime.ts`
  - experimental async-bootstrap/sync-steady-state runtime seam for worker-local VFS work
- `src/compat/native-contracts.ts`
  - remote naming helpers matching native Graft path conventions
- `src/bridge/main-thread-bridge.ts`
  - async proxy for a store hosted in another worker or thread

## Current VFS status

There is now an experimental browser smoke for opening a SQLite container file
through `src/sqlite/graft-vfs.ts`:

- `browser-smoke/vfs-smoke.html`
- `browser-smoke/vfs-smoke.js`
- `browser-smoke/vfs-smoke-worker.js`

That work established an important constraint:

- `OPFSCoopSyncVFS` still relies on `wa-sqlite`'s async retry machinery beyond
  the initial `open_v2()` bootstrap boundary.
- A naive raw synchronous wrapper over the wasm exports can hit `database is locked`
  during metadata-schema preparation in a real browser worker.

So the sync runtime seam exists now, but it is not yet the production browser
replica path. The working replication/runtime path still uses the async metadata
driver while the container-VFS seam is being hardened.

## Vendored dependency

`wa-sqlite` is vendored as a repository submodule at:

- `modules/github.com/rhashimoto/wa-sqlite/v/1`

The browser path is intended to consume that vendored source directly so the
project can target `OPFSCoopSyncVFS` instead of the reduced npm package surface.

## Testing

The current tests focus on Milestone 1 local-store semantics:

- snapshot isolation across commits,
- read-your-write behavior inside a staged transaction,
- commit conflict detection for stale snapshots,
- worker transport preserving those semantics across a thread boundary.
