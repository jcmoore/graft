import test from 'node:test'
import assert from 'node:assert/strict'

import { decodeCheckpoint, encodeCheckpoint } from '../remote/codecs/checkpoint.js'
import { decodeCommit, encodeCommit } from '../remote/codecs/commit.js'
import {
  base64ToBytes,
  bytesToBase64,
  decodeSegment,
  encodeSegment,
} from '../remote/codecs/segment.js'

test('commit codec round-trips', () => {
  const encoded = encodeCommit({
    version: 1,
    logId: 'log-1',
    lsn: '9',
    baseLsn: '8',
    pageCount: 4,
    segmentId: 'segment-1',
    checkpoints: ['9'],
  })
  assert.deepEqual(decodeCommit(encoded), {
    version: 1,
    logId: 'log-1',
    lsn: '9',
    baseLsn: '8',
    pageCount: 4,
    segmentId: 'segment-1',
    checkpoints: ['9'],
  })
})

test('segment codec round-trips page payloads', () => {
  const payload = new Uint8Array([1, 2, 3, 4])
  const encoded = encodeSegment({
    version: 1,
    segmentId: 'segment-1',
    pages: [
      {
        pageNo: 1,
        dataBase64: bytesToBase64(payload),
      },
    ],
  })
  const decoded = decodeSegment(encoded)
  assert.equal(decoded.segmentId, 'segment-1')
  assert.equal(decoded.pages[0]?.pageNo, 1)
  assert.deepEqual(base64ToBytes(decoded.pages[0]?.dataBase64 ?? ''), payload)
})

test('checkpoint codec round-trips', () => {
  const encoded = encodeCheckpoint({
    version: 1,
    checkpointId: 'cp-1',
    logId: 'log-1',
    headLsn: '44',
  })
  assert.deepEqual(decodeCheckpoint(encoded), {
    version: 1,
    checkpointId: 'cp-1',
    logId: 'log-1',
    headLsn: '44',
  })
})
