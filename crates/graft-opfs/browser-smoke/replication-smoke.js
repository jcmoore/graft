const output = document.querySelector('#output')

class PeerClient {
  constructor(worker) {
    this.worker = worker
    this.pending = new Map()
    this.nextId = 1
    this.worker.addEventListener('message', (event) => {
      const message = event.data ?? {}
      const pending = this.pending.get(message.id)
      if (!pending) {
        return
      }
      this.pending.delete(message.id)
      if (message.ok) {
        pending.resolve(message.result)
      } else {
        const error = new Error(message.error?.message ?? 'Worker error')
        error.name = message.error?.name ?? 'Error'
        error.stack = message.error?.stack
        pending.reject(error)
      }
    })
  }

  request(method, payload) {
    const id = String(this.nextId++)
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, method, payload })
    })
  }

  terminate() {
    this.worker.terminate()
  }
}

async function main() {
  const unique = new URL(location.href).searchParams.get('ts') ?? Date.now().toString()
  const endpoint = `${location.origin}`
  const remote = {
    endpoint,
    region: 'us-east-1',
    bucket: `cryptograft-e2e-${unique}`,
    accessKeyId: 'some_access_key1',
    secretAccessKey: 'some_secret_key1',
    forcePathStyle: true,
  }

  const peerA = new PeerClient(
    new Worker(new URL('./replication-peer-worker.js', import.meta.url), { type: 'module' }),
  )
  const peerB = new PeerClient(
    new Worker(new URL('./replication-peer-worker.js', import.meta.url), { type: 'module' }),
  )

  try {
    await peerA.request('init', {
      volumeId: 'smoke-volume',
      localLogId: `browser-log-a-${unique}`,
      remoteLogId: 'browser-shared-remote',
      localDatabaseName: `graft-opfs-peer-a-${unique}.sqlite3`,
      localVfsName: `graft-opfs-peer-a-${unique}`,
      remote,
    })
    await peerB.request('init', {
      volumeId: 'smoke-volume',
      localLogId: `browser-log-b-${unique}`,
      remoteLogId: 'browser-shared-remote',
      localDatabaseName: `graft-opfs-peer-b-${unique}.sqlite3`,
      localVfsName: `graft-opfs-peer-b-${unique}`,
      remote,
    })

    const aWrite = await peerA.request('writePage', { pageNo: 1, text: 'from-peer-a' })
    const aPush = await peerA.request('push', {})
    const bPull = await peerB.request('pull', {})
    const bReadAfterPull = await peerB.request('readPage', { pageNo: 1 })

    const bWrite = await peerB.request('writePage', { pageNo: 2, text: 'from-peer-b' })
    const bPush = await peerB.request('push', {})
    const aPull = await peerA.request('pull', {})
    const aReadOne = await peerA.request('readPage', { pageNo: 1 })
    const aReadTwo = await peerA.request('readPage', { pageNo: 2 })

    output.textContent = JSON.stringify(
      {
        ok: true,
        aWrite,
        aPush,
        bPull,
        bReadAfterPull,
        bWrite,
        bPush,
        aPull,
        aReadOne,
        aReadTwo,
      },
      null,
      2,
    )
    document.body.dataset.status = 'ok'
  } finally {
    await peerA.request('close', {}).catch(() => {})
    await peerB.request('close', {}).catch(() => {})
    peerA.terminate()
    peerB.terminate()
  }
}

main().catch((error) => {
  output.textContent = JSON.stringify(
    {
      ok: false,
      name: error?.name ?? 'Error',
      message: error?.message ?? String(error),
      stack: error?.stack,
    },
    null,
    2,
  )
  document.body.dataset.status = 'error'
})
