export interface EncodedSegmentPage {
  pageNo: number
  dataBase64: string
}

export interface EncodedSegment {
  version: 1
  segmentId: string
  pages: EncodedSegmentPage[]
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeSegment(segment: EncodedSegment): Uint8Array {
  return textEncoder.encode(JSON.stringify(segment))
}

export function decodeSegment(bytes: Uint8Array): EncodedSegment {
  return JSON.parse(textDecoder.decode(bytes)) as EncodedSegment
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(value, 'base64'))
  }
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index)
  }
  return out
}
