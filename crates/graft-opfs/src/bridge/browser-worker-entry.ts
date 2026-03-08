import { attachStoreWorkerBridge } from './worker-bridge.js'
import { createWaSqliteFactory } from '../sqlite/wa-sqlite-factory.js'
import { AsyncGraftOpfsStore } from '../store/async-graft-opfs-store.js'

const browserWorkerPort = {
  postMessage(message: unknown) {
    globalThis.postMessage(message)
  },
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ) {
    globalThis.addEventListener(type, listener as EventListener)
  },
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ) {
    globalThis.removeEventListener(type, listener as EventListener)
  },
}

const storePromise = createWaSqliteFactory().then((db) => new AsyncGraftOpfsStore({ db }))
attachStoreWorkerBridge(browserWorkerPort, storePromise)
