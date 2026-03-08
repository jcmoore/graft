import test from 'node:test'
import assert from 'node:assert/strict'

import { createNodeSqliteFactory } from '../sqlite/sqlite-factory.js'
import { GraftOpfsStore, CommitConflictError } from '../store/graft-opfs-store.js'
import { buildCommitRemotePath, encodeCbe64 } from '../compat/native-contracts.js'

function makeStore(): GraftOpfsStore {
  return new GraftOpfsStore({ db: createNodeSqliteFactory() })
}

function text(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : new TextDecoder().decode(bytes)
}

test('snapshot reads remain stable after later commits', async () => {
  const store = makeStore()
  store.init()

  const tx1 = store.beginWrite('vol-a')
  tx1.writePage(1, new TextEncoder().encode('alpha'))
  const commit1 = tx1.commit()

  const stableSnapshot = commit1.snapshot

  const tx2 = store.beginWrite('vol-a')
  tx2.writePage(1, new TextEncoder().encode('beta'))
  tx2.commit()

  assert.equal(store.getHeadLSN('vol-a'), 2n)
  assert.equal(text(store.readPage('vol-a', 1, stableSnapshot)), 'alpha')

  const latest = store.beginReadSnapshot('vol-a')
  assert.equal(text(store.readPage('vol-a', 1, latest)), 'beta')

  store.close()
})

test('write transactions provide read-your-write semantics and soft truncation', async () => {
  const store = makeStore()
  store.init()

  const tx = store.beginWrite('vol-b')
  tx.writePage(1, new TextEncoder().encode('one'))
  tx.writePage(2, new TextEncoder().encode('two'))
  assert.equal(text(tx.readPage(2)), 'two')

  tx.softTruncate(1)
  assert.equal(tx.readPage(2), null)

  const { snapshot } = tx.commit()
  assert.equal(snapshot.pageCount, 1)
  assert.equal(text(store.readPage('vol-b', 1, snapshot)), 'one')
  assert.equal(store.readPage('vol-b', 2, snapshot), null)

  store.close()
})

test('stale base snapshots are rejected during commit serialization', async () => {
  const store = makeStore()
  store.init()

  const tx1 = store.beginWrite('vol-c')
  const tx2 = store.beginWrite('vol-c')

  tx1.writePage(1, new TextEncoder().encode('first'))
  tx1.commit()

  tx2.writePage(1, new TextEncoder().encode('second'))
  assert.throws(() => tx2.commit(), CommitConflictError)

  store.close()
})

test('native remote path helpers match current Rust naming contract', () => {
  assert.equal(encodeCbe64(0n), 'ffffffffffffffff')
  assert.equal(encodeCbe64(1n), 'fffffffffffffffe')
  assert.equal(buildCommitRemotePath('log123', 1n), 'logs/log123/commits/fffffffffffffffe')
})
