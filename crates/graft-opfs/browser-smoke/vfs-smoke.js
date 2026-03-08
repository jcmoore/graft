const output = document.getElementById('output')

function setOutput(value) {
  output.textContent = JSON.stringify(value, null, 2)
}

async function main() {
  const worker = new Worker('./vfs-smoke-worker.js', { type: 'module' })
  const id = crypto.randomUUID()
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for worker response')), 30000)
    worker.addEventListener('error', (event) => {
      clearTimeout(timeout)
      reject(
        new Error(
          [
            event.message || 'worker bootstrap failed',
            event.filename ? `at ${event.filename}` : null,
            event.lineno ? `line ${event.lineno}` : null,
            event.colno ? `column ${event.colno}` : null,
          ]
            .filter(Boolean)
            .join(' '),
        ),
      )
      worker.terminate()
    })
    worker.addEventListener('messageerror', () => {
      clearTimeout(timeout)
      reject(new Error('worker message serialization failed'))
      worker.terminate()
    })
    worker.addEventListener('message', (event) => {
      if (event.data?.id !== id) {
        return
      }
      clearTimeout(timeout)
      if (event.data.ok) {
        resolve(event.data.result)
      } else {
        reject(
          new Error(
            event.data.error?.stack
              ? `${event.data.error.message}\n${event.data.error.stack}`
              : (event.data.error?.message ?? 'worker failed'),
          ),
        )
      }
      worker.terminate()
    })
    worker.postMessage({
      id,
      method: 'run',
      payload: {
        runId: new URL(window.location.href).searchParams.get('ts') ?? crypto.randomUUID(),
      },
    })
  })
  setOutput({ ok: true, ...result })
}

main().catch((error) => {
  setOutput({
    ok: false,
    error: {
      name: error?.name ?? 'Error',
      message: error?.message ?? String(error),
      stack: error?.stack,
    },
  })
})
