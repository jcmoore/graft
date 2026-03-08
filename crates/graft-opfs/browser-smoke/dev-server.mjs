import http from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { lookup } from 'node:dns/promises'

const port = Number.parseInt(process.env.PORT ?? '4173', 10)
const repoRoot = path.resolve(new URL('../../../../../../../../', import.meta.url).pathname)
const bucketPrefix = process.env.SEAWEEDFS_BUCKET_PREFIX ?? 'cryptograft-e2e'
const upstreamBase = process.env.SEAWEEDFS_ENDPOINT ?? 'http://127.0.0.1:8333'

const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.wasm', 'application/wasm'],
])

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (url.pathname === '/__health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    const firstSegment = url.pathname.split('/').filter(Boolean)[0] ?? ''
    if (firstSegment.startsWith(bucketPrefix)) {
      await proxyToSeaweedFs(req, res, url)
      return
    }

    await serveStatic(req, res, url)
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end((error instanceof Error ? error.stack : String(error)) ?? 'internal error')
  }
})

server.listen(port, async () => {
  const { address } = await lookup('127.0.0.1')
  console.log(`graft-opfs dev server listening on http://${address}:${port}`)
})

async function serveStatic(req, res, url) {
  let filePath = path.join(repoRoot, decodeURIComponent(url.pathname))
  if (url.pathname === '/') {
    filePath = path.join(
      repoRoot,
      'modules/github.com/orbitinghail/graft/v/0/graft-opfs/browser-smoke/replication-smoke.html',
    )
  }
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html')
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const ext = path.extname(filePath)
  res.writeHead(200, {
    'content-type': contentTypes.get(ext) ?? 'application/octet-stream',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'cache-control': 'no-store',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(filePath).pipe(res)
}

async function proxyToSeaweedFs(req, res, url) {
  const upstreamUrl = new URL(url.pathname + url.search, upstreamBase)
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.toLowerCase() === 'connection') {
      continue
    }
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  if (req.headers.host) {
    headers.host = req.headers.host
  }

  const body = await readRequestBody(req)
  await new Promise((resolve, reject) => {
    const upstreamReq = http.request(
      upstreamUrl,
      {
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,HEAD,PUT,POST,DELETE,OPTIONS',
          'access-control-allow-headers': '*',
          'cache-control': 'no-store',
          ...upstreamRes.headers,
        })
        upstreamRes.pipe(res)
        upstreamRes.on('end', resolve)
      },
    )
    upstreamReq.on('error', reject)
    if (body.byteLength > 0 && req.method !== 'GET' && req.method !== 'HEAD') {
      upstreamReq.write(body)
    }
    upstreamReq.end()
  })
}

async function readRequestBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
