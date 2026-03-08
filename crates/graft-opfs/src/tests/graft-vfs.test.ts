import test from 'node:test'
import assert from 'node:assert/strict'

import { openNodeSqliteDatabase } from '../sqlite/node-sqlite-driver.js'
import { migrateGraftOpfsSchema } from '../sqlite/migrations.js'
import { GraftOpfsStore } from '../store/graft-opfs-store.js'
import { GraftSqliteVfs } from '../sqlite/graft-vfs.js'

test('graft vfs stages writes and commits on sync', () => {
  const db = openNodeSqliteDatabase()
  migrateGraftOpfsSchema(db)
  const store = new GraftOpfsStore({ db })
  const vfs = new GraftSqliteVfs('graft-test', {}, {
    store,
    volumeId: 'volume-1',
    pageSize: 16,
    fileName: 'volume-1.sqlite3',
  })

  const outFlags = new DataView(new ArrayBuffer(4))
  assert.equal(vfs.jOpen('volume-1.sqlite3', 1, 0x100, outFlags), 0)

  const write = new Uint8Array(16)
  write.set([1, 2, 3, 4])
  assert.equal(vfs.jWrite(1, write, 0), 0)

  const sizeBefore = new DataView(new ArrayBuffer(8))
  assert.equal(vfs.jFileSize(1, sizeBefore), 0)
  assert.equal(Number(sizeBefore.getBigInt64(0, true)), 16)

  const readBeforeSync = new Uint8Array(16)
  assert.equal(vfs.jRead(1, readBeforeSync, 0), 0)
  assert.deepEqual(readBeforeSync, write)

  assert.equal(store.getHeadLSN('volume-1'), null)
  assert.equal(vfs.jSync(1, 0), 0)
  assert.equal(store.getHeadLSN('volume-1'), 1n)

  const snapshot = store.beginReadSnapshot('volume-1')
  assert.deepEqual(store.readPage('volume-1', 1, snapshot), write)
})

test('graft vfs rolls back dirty writes on close without sync', () => {
  const db = openNodeSqliteDatabase()
  migrateGraftOpfsSchema(db)
  const store = new GraftOpfsStore({ db })
  const vfs = new GraftSqliteVfs('graft-test', {}, {
    store,
    volumeId: 'volume-1',
    pageSize: 8,
    fileName: 'volume-1.sqlite3',
  })

  const outFlags = new DataView(new ArrayBuffer(4))
  assert.equal(vfs.jOpen('volume-1.sqlite3', 1, 0x100, outFlags), 0)
  assert.equal(vfs.jWrite(1, new Uint8Array([9, 9, 9, 9]), 0), 0)
  assert.equal(vfs.jClose(1), 0)
  assert.equal(store.getHeadLSN('volume-1'), null)
})
