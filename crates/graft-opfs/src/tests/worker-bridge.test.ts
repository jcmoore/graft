import test from 'node:test'
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

import { WorkerBackedGraftOpfsStore } from '../bridge/main-thread-bridge.js'
import { wrapNodeMessagePort } from '../bridge/node-worker-port.js'

function makeWorkerStore(): { store: WorkerBackedGraftOpfsStore; worker: Worker } {
  const workerUrl = new URL('../bridge/node-worker-entry.js', import.meta.url)
  const worker = new Worker(workerUrl)
  const store = new WorkerBackedGraftOpfsStore(wrapNodeMessagePort(worker))
  return { store, worker }
}

function text(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : new TextDecoder().decode(bytes)
}

test('worker bridge preserves snapshot semantics across thread boundary', async () => {
  const { store, worker } = makeWorkerStore()
  try {
    await store.init()

    const tx = await store.beginWrite('vol-worker')
    await tx.writePage(1, new TextEncoder().encode('bridge-alpha'))
    const first = await tx.commit()

    const stable = first.snapshot

    const next = await store.beginWrite('vol-worker')
    await next.writePage(1, new TextEncoder().encode('bridge-beta'))
    await next.commit()

    assert.equal(text(await store.readPage('vol-worker', 1, stable)), 'bridge-alpha')
    const latest = await store.beginReadSnapshot('vol-worker')
    assert.equal(text(await store.readPage('vol-worker', 1, latest)), 'bridge-beta')
  } finally {
    await store.close()
    await worker.terminate()
  }
})
