import type { BridgePort } from './bridge-port.js'

interface NodeMessageLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (data: unknown) => void): void
  off(event: 'message', listener: (data: unknown) => void): void
}

export function wrapNodeMessagePort(port: NodeMessageLike): BridgePort {
  return {
    postMessage(message: unknown) {
      port.postMessage(message)
    },
    addEventListener(_type, listener) {
      const wrapped = (data: unknown) => listener({ data } as MessageEvent<unknown>)
      nodeListenerMap.set(listener, wrapped)
      port.on('message', wrapped)
    },
    removeEventListener(_type, listener) {
      const wrapped = nodeListenerMap.get(listener)
      if (!wrapped) {
        return
      }
      nodeListenerMap.delete(listener)
      port.off('message', wrapped)
    },
  }
}

const nodeListenerMap = new WeakMap<
  (event: MessageEvent<unknown>) => void,
  (data: unknown) => void
>()
