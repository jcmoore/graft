# PageSet Commit Boundary Repro

## Context
- Repo: `orbitinghail/graft`
- Tested commit (pre-fix): `9bf4406`
- Symptom: panic during local commit path with:
  - `Invalid PageSet: Splinter contains PageIdx 0`

## Minimal Repro (No sqlite/pglite)
Use the standalone example:

```bash
cargo run -p graft --example pageset_commit_boundary_repro
```

To force legacy behavior (disable the pageset canonicalization fix) and
reproduce the old panic signature on a fixed branch:

```bash
PAGESET_PANIC=1 cargo run -p graft --example pageset_commit_boundary_repro
```

The repro writes pages `1..=n` into a new volume and calls `writer.commit()`.

Pre-fix boundary behavior:
- `n=7935` -> OK
- `n=7936` -> PANIC
- `n=8191` -> PANIC
- `n=8192` -> OK

## Backtrace Signal (Pre-fix)
Observed decode path:
- `PageSet::new` assertion
- `PageSet` bilrost proxy decode (`decode_proxy`)
- `Commit::decode`
- `TypedPartitionSnapshot::first`
- `ReadGuard::latest_lsn`
- `ReadWriteGuard::commit`

## Why this matters
- Reproduces in core graft runtime, independent of sqlite3mc, sqlite VFS glue, or pglite.
- Confirms the issue is in commit/pageset serialization path.
- The failing `PageSet` shape is produced by repeated `insert()` calls, while `from_range()` roundtrips cleanly across the same bounds.
