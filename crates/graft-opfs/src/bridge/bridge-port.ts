export interface BridgePort {
  postMessage(message: unknown): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ): void
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ): void
}

export function isBridgePort(value: unknown): value is BridgePort {
  return (
    typeof value === 'object' &&
    value !== null &&
    'postMessage' in value &&
    'addEventListener' in value &&
    'removeEventListener' in value
  )
}
