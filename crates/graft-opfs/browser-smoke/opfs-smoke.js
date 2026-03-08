import { WorkerBackedGraftOpfsStore } from '../dist/bridge/main-thread-bridge.js'

const output = document.querySelector('#output')

async function main() {
  const worker = new Worker(new URL('../dist/bridge/browser-worker-entry.js', import.meta.url), {
    type: 'module',
  })
  worker.addEventListener('error', (event) => {
    output.textContent = JSON.stringify(
      {
        ok: false,
        phase: 'worker-error',
        message: event.message,
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      },
      null,
      2,
    )
    document.body.dataset.status = 'error'
  })
  worker.addEventListener('messageerror', () => {
    output.textContent = JSON.stringify(
      {
        ok: false,
        phase: 'worker-messageerror',
      },
      null,
      2,
    )
    document.body.dataset.status = 'error'
  })

  const store = new WorkerBackedGraftOpfsStore(worker)
  try {
    await withTimeout(store.init(), 'init')

    const tx = await withTimeout(store.beginWrite('smoke-volume'), 'beginWrite')
    await withTimeout(tx.writePage(1, new TextEncoder().encode('smoke-page')), 'writePage')
    const { snapshot, commitLsn } = await withTimeout(tx.commit(), 'commit')
    const bytes = await withTimeout(
      store.readPage('smoke-volume', 1, snapshot),
      'readPage',
    )

    output.textContent = JSON.stringify(
      {
        ok: true,
        commitLsn: commitLsn.toString(),
        snapshot,
        pageText: bytes ? new TextDecoder().decode(bytes) : null,
      },
      jsonReplacer,
      2,
    )
    document.body.dataset.status = 'ok'
  } finally {
    await store.close().catch(() => {})
    await worker.terminate()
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
    jsonReplacer,
    2,
  )
  document.body.dataset.status = 'error'
})

function withTimeout(promise, phase, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`Timed out during ${phase}`)), ms)
    }),
  ])
}

function jsonReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value
}
