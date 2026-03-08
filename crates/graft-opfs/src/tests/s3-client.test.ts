import test from 'node:test'
import assert from 'node:assert/strict'

import { S3Client } from '../remote/s3-client.js'

test('s3 client signs object requests', async () => {
  const calls: Array<{ url: string; method?: string; headers: Headers }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      method: init?.method,
      headers: new Headers(init?.headers),
    })
    return new Response(new Uint8Array(), { status: 200 })
  }) as typeof fetch

  try {
    const client = new S3Client({
      endpoint: 'http://127.0.0.1:8333',
      region: 'us-east-1',
      bucket: 'cryptograft-e2e',
      accessKeyId: 'some_access_key1',
      secretAccessKey: 'some_secret_key1',
      forcePathStyle: true,
      prefix: 'demo',
    })
    await client.putObject('logs/log-1/commits/x', new Uint8Array([1, 2, 3]))
  } finally {
    globalThis.fetch = originalFetch
  }

  assert.equal(calls.length, 1)
  assert.match(calls[0]?.url ?? '', /http:\/\/127\.0\.0\.1:8333\/cryptograft-e2e\/demo\/logs\/log-1\/commits\/x/)
  assert.equal(calls[0]?.method, 'PUT')
  assert.match(calls[0]?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /)
  assert.ok(calls[0]?.headers.get('x-amz-content-sha256'))
  assert.ok(calls[0]?.headers.get('x-amz-date'))
})
