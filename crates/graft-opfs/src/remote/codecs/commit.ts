const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface EncodedCommit {
  version: 1
  logId: string
  lsn: string
  baseLsn: string | null
  pageCount: number
  segmentId: string | null
  checkpoints: string[]
}

export function encodeCommit(commit: EncodedCommit): Uint8Array {
  return textEncoder.encode(JSON.stringify(commit))
}

export function decodeCommit(bytes: Uint8Array): EncodedCommit {
  return JSON.parse(textDecoder.decode(bytes)) as EncodedCommit
}
