import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCheckpointRemotePath,
  buildCommitRemotePath,
  buildSegmentRemotePath,
  parseCommitRemotePath,
} from '../remote/object-keys.js'

test('object key helpers match native commit path contract', () => {
  assert.equal(
    buildCommitRemotePath('74ggc1B6jg-2udz14pbDayZC', 1n),
    'logs/74ggc1B6jg-2udz14pbDayZC/commits/fffffffffffffffe',
  )
  assert.equal(
    buildSegmentRemotePath('segment-1'),
    'segments/segment-1',
  )
  assert.equal(
    buildCheckpointRemotePath('74ggc1B6jg-2udz14pbDayZC'),
    'logs/74ggc1B6jg-2udz14pbDayZC/checkpoints/latest.json',
  )
})

test('parseCommitRemotePath extracts log and encoded lsn', () => {
  assert.deepEqual(
    parseCommitRemotePath('logs/log-1/commits/fffffffffffffffe'),
    { logId: 'log-1', encodedLsn: 'fffffffffffffffe' },
  )
  assert.equal(parseCommitRemotePath('segments/x'), null)
})
