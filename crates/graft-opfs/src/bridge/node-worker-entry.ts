import { parentPort } from 'node:worker_threads'

import { wrapNodeMessagePort } from './node-worker-port.js'
import { attachStoreWorkerBridge } from './worker-bridge.js'
import { createNodeSqliteFactory } from '../sqlite/sqlite-factory.js'
import { GraftOpfsStore } from '../store/graft-opfs-store.js'

if (!parentPort) {
  throw new Error('node-worker-entry must run inside a worker thread')
}

const db = createNodeSqliteFactory()
const store = new GraftOpfsStore({ db })
attachStoreWorkerBridge(wrapNodeMessagePort(parentPort), store)
