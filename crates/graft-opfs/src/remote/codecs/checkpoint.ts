const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface EncodedCheckpoint {
  version: 1
  checkpointId: string
  logId: string
  headLsn: string | null
}

export function encodeCheckpoint(checkpoint: EncodedCheckpoint): Uint8Array {
  return textEncoder.encode(JSON.stringify(checkpoint))
}

export function decodeCheckpoint(bytes: Uint8Array): EncodedCheckpoint {
  return JSON.parse(textDecoder.decode(bytes)) as EncodedCheckpoint
}
