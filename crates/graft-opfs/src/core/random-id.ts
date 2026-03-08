export function randomId(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  throw new Error('crypto.randomUUID() is required')
}
