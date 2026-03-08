import { createBrowserGraftReplica } from '../dist/runtime/browser-replica.js'
import { createWaSqliteFactory } from '../dist/sqlite/wa-sqlite-factory.js'
import { AsyncGraftOpfsStore } from '../dist/store/async-graft-opfs-store.js'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

let replica = null
let store = null

self.addEventListener('message', async (event) => {
  const { id, method, payload } = event.data ?? {}
  if (!id || !method) {
    return
  }

  try {
    const result = await handle(method, payload ?? {})
    self.postMessage({ id, ok: true, result })
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        stack: error?.stack,
      },
    })
  }
})

async function handle(method, payload) {
  switch (method) {
    case 'init': {
      replica = await createBrowserGraftReplica(payload)
      const db = await createWaSqliteFactory({
        databaseName: payload.localDatabaseName,
        vfsName: payload.localVfsName,
      })
      store = new AsyncGraftOpfsStore({ db })
      await store.init()
      return {
        sqliteFilename: replica.sqliteFilename,
        sqliteVfsName: replica.sqliteVfsName,
      }
    }
    case 'writePage': {
      ensureReady()
      const tx = await store.beginWrite(replica.volumeId)
      await tx.writePage(payload.pageNo, textEncoder.encode(payload.text))
      const commit = await tx.commit()
      return {
        commitLsn: commit.commitLsn.toString(),
      }
    }
    case 'readPage': {
      ensureReady()
      const snapshot = await store.beginReadSnapshot(replica.volumeId)
      const bytes = await store.readPage(replica.volumeId, payload.pageNo, snapshot)
      return bytes ? textDecoder.decode(bytes) : null
    }
    case 'push':
      ensureReady()
      return serializeBigints(await replica.push())
    case 'pull':
      ensureReady()
      return serializeBigints(await replica.pull())
    case 'head':
      ensureReady()
      return replica.getHeadLSN()?.toString() ?? null
    case 'close': {
      if (store) {
        await store.close()
        store = null
      }
      if (replica) {
        await replica.close()
        replica = null
      }
      return null
    }
    default:
      throw new Error(`Unknown method '${method}'`)
  }
}

function ensureReady() {
  if (!replica || !store) {
    throw new Error('peer worker is not initialized')
  }
}

function serializeBigints(value) {
  return JSON.parse(
    JSON.stringify(value, (_key, current) =>
      typeof current === 'bigint' ? current.toString() : current,
    ),
  )
}
