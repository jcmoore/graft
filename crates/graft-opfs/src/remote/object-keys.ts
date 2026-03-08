import { buildCommitRemotePath as buildNativeCommitRemotePath } from '../compat/native-contracts.js'

export function buildCommitRemotePath(logId: string, lsn: bigint): string {
  return buildNativeCommitRemotePath(logId, lsn)
}

export function buildSegmentRemotePath(segmentId: string): string {
  return `segments/${segmentId}`
}

export function buildCheckpointRemotePath(logId: string): string {
  return `logs/${logId}/checkpoints/latest.json`
}

export function parseCommitRemotePath(path: string): { logId: string; encodedLsn: string } | null {
  const match = /^logs\/([^/]+)\/commits\/([0-9a-f]{16})$/.exec(path)
  if (!match) {
    return null
  }
  return {
    logId: match[1],
    encodedLsn: match[2],
  }
}
