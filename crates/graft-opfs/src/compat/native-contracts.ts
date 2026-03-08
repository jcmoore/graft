const CBE64_MAX = 0xffff_ffff_ffff_ffffn

export function encodeCbe64(lsn: bigint): string {
  if (lsn < 0n || lsn > CBE64_MAX) {
    throw new RangeError(`lsn must be in [0, ${CBE64_MAX}]`)
  }
  const encoded = CBE64_MAX ^ lsn
  return encoded.toString(16).padStart(16, '0')
}

export function buildCommitRemotePath(logId: string, lsn: bigint): string {
  return `logs/${logId}/commits/${encodeCbe64(lsn)}`
}

export function buildSegmentRemotePath(segmentId: string): string {
  return `segments/${segmentId}`
}

export const NATIVE_COMPATIBILITY_PATHS = Object.freeze({
  remote: 'crates/graft/src/remote.rs',
  cbe: 'crates/graft/src/core/cbe.rs',
  commit: 'crates/graft/src/core/commit.rs',
  segment: 'crates/graft/src/remote/segment.rs',
  snapshot: 'crates/graft/src/snapshot.rs',
  storage: 'crates/graft/src/local/fjall_storage.rs',
})
