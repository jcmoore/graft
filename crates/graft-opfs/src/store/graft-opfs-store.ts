import { randomId } from '../core/random-id.js'
import type { SyncSqliteDatabase } from '../sqlite/driver.js'
import type {
  GraftOPFSLocalStore,
  OPFSCommitResult,
  OPFSSnapshot,
  OPFSWriteTxn,
} from './types.js'

interface VolumeRow {
  head_lsn: number | null
  page_count: number
}

interface PageVersionRow {
  inline_bytes: Uint8Array
}

class CommitConflictError extends Error {
  constructor(volumeId: string) {
    super(`Concurrent write detected for volume '${volumeId}'`)
    this.name = 'CommitConflictError'
  }
}

class ClosedTxnError extends Error {
  constructor(txnId: string) {
    super(`Transaction '${txnId}' is already closed`)
    this.name = 'ClosedTxnError'
  }
}

export interface GraftOpfsStoreOptions {
  db: SyncSqliteDatabase
  now?: () => number
}

export class GraftOpfsStore implements GraftOPFSLocalStore {
  readonly db: SyncSqliteDatabase
  private readonly now: () => number

  constructor(options: GraftOpfsStoreOptions) {
    this.db = options.db
    this.now = options.now ?? Date.now
  }

  init(): void {}

  close(): void {
    this.db.close()
  }

  beginReadSnapshot(volumeId: string): OPFSSnapshot {
    this.ensureVolume(volumeId)
    return this.snapshotForVolume(volumeId)
  }

  beginWrite(volumeId: string): OPFSWriteTxn {
    this.ensureVolume(volumeId)
    const baseSnapshot = this.beginReadSnapshot(volumeId)
    const txnId = randomId()

    this.db.run(
      `INSERT INTO gopfs_txn (txn_id, volume_id, base_lsn, base_page_count, status, created_at_ms)
       VALUES (?, ?, ?, ?, 'open', ?)`,
      [
        txnId,
        volumeId,
        baseSnapshot.lsnUpperBound === null ? null : Number(baseSnapshot.lsnUpperBound),
        baseSnapshot.pageCount,
        this.now(),
      ],
    )

    return new SqliteWriteTxn(this, txnId, volumeId, baseSnapshot)
  }

  readPage(
    volumeId: string,
    pageNo: number,
    snapshot: OPFSSnapshot,
  ): Uint8Array | null {
    if (snapshot.volumeId !== volumeId) {
      throw new Error('snapshot volume does not match requested volume')
    }
    if (pageNo < 1 || pageNo > snapshot.pageCount) {
      return null
    }
    if (snapshot.lsnUpperBound === null) {
      return null
    }
    return this.readPageAtLsn(volumeId, pageNo, Number(snapshot.lsnUpperBound))
  }

  getHeadLSN(volumeId: string): bigint | null {
    this.ensureVolume(volumeId)
    const row = this.db.get<{ head_lsn: number | null }>(
      `SELECT head_lsn FROM gopfs_volume WHERE volume_id = ?`,
      [volumeId],
    )
    return row?.head_lsn === null || row?.head_lsn === undefined ? null : BigInt(row.head_lsn)
  }

  commitTxn(
    txnId: string,
    volumeId: string,
    baseSnapshot: OPFSSnapshot,
    pageCountOverride: number,
  ): OPFSCommitResult {
    this.ensureTxnOpen(txnId)

    const current = this.snapshotForVolume(volumeId)
    if (current.lsnUpperBound !== baseSnapshot.lsnUpperBound) {
      throw new CommitConflictError(volumeId)
    }

    const commitLsn = Number(current.lsnUpperBound ?? 0n) + 1
    const stageRows = this.db.all<{ page_no: number; page_bytes: Uint8Array }>(
      `SELECT page_no, page_bytes
       FROM gopfs_txn_page_stage
       WHERE txn_id = ?
       ORDER BY page_no ASC`,
      [txnId],
    )

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.run(
        `INSERT INTO gopfs_commit (volume_id, lsn, base_lsn, page_count, committed_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
        [
          volumeId,
          commitLsn,
          baseSnapshot.lsnUpperBound === null ? null : Number(baseSnapshot.lsnUpperBound),
          pageCountOverride,
          this.now(),
        ],
      )

      for (const row of stageRows) {
        this.db.run(
          `INSERT INTO gopfs_page_version (volume_id, page_no, lsn, inline_bytes)
           VALUES (?, ?, ?, ?)`,
          [volumeId, row.page_no, commitLsn, row.page_bytes],
        )
      }

      this.db.run(
        `UPDATE gopfs_volume
         SET head_lsn = ?, page_count = ?
         WHERE volume_id = ?`,
        [commitLsn, pageCountOverride, volumeId],
      )

      this.closeTxn(txnId, 'committed')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    const snapshot = this.snapshotForVolume(volumeId)
    return {
      commitLsn: snapshot.lsnUpperBound ?? 0n,
      snapshot,
    }
  }

  private closeTxn(txnId: string, status: 'committed' | 'rolled_back'): void {
    this.db.run(`UPDATE gopfs_txn SET status = ? WHERE txn_id = ?`, [status, txnId])
    this.db.run(`DELETE FROM gopfs_txn_page_stage WHERE txn_id = ?`, [txnId])
  }

  private ensureTxnOpen(txnId: string): void {
    const row = this.db.get<{ status?: string }>(
      `SELECT status FROM gopfs_txn WHERE txn_id = ?`,
      [txnId],
    )
    if (!row || row.status !== 'open') {
      throw new ClosedTxnError(txnId)
    }
  }

  private ensureVolume(volumeId: string): void {
    this.db.run(
      `INSERT INTO gopfs_volume (volume_id, created_at_ms)
       VALUES (?, ?)
       ON CONFLICT(volume_id) DO NOTHING`,
      [volumeId, this.now()],
    )
  }

  private snapshotForVolume(volumeId: string): OPFSSnapshot {
    const row = this.db.get<VolumeRow>(
      `SELECT head_lsn, page_count
       FROM gopfs_volume
       WHERE volume_id = ?`,
      [volumeId],
    )

    return {
      volumeId,
      snapshotId: randomId(),
      lsnUpperBound: row?.head_lsn === null || row?.head_lsn === undefined ? null : BigInt(row.head_lsn),
      pageCount: row?.page_count ?? 0,
    }
  }

  private readPageAtLsn(
    volumeId: string,
    pageNo: number,
    lsnUpperBound: number,
  ): Uint8Array | null {
    const row = this.db.get<PageVersionRow>(
      `SELECT inline_bytes
       FROM gopfs_page_version
       WHERE volume_id = ?
         AND page_no = ?
         AND lsn <= ?
       ORDER BY lsn DESC
       LIMIT 1`,
      [volumeId, pageNo, lsnUpperBound],
    )
    return row?.inline_bytes ?? null
  }

  rollbackTxn(txnId: string): void {
    this.ensureTxnOpen(txnId)
    this.closeTxn(txnId, 'rolled_back')
  }
}

class SqliteWriteTxn implements OPFSWriteTxn {
  readonly txnId: string
  readonly volumeId: string
  readonly baseSnapshot: OPFSSnapshot

  private readonly store: GraftOpfsStore
  private pageCount: number
  private closed = false

  constructor(
    store: GraftOpfsStore,
    txnId: string,
    volumeId: string,
    baseSnapshot: OPFSSnapshot,
  ) {
    this.store = store
    this.txnId = txnId
    this.volumeId = volumeId
    this.baseSnapshot = baseSnapshot
    this.pageCount = baseSnapshot.pageCount
  }

  readPage(pageNo: number): Uint8Array | null {
    this.assertOpen()
    if (pageNo < 1 || pageNo > this.pageCount) {
      return null
    }
    const staged = this.store.db.get<{ page_bytes?: Uint8Array }>(
      `SELECT page_bytes
       FROM gopfs_txn_page_stage
       WHERE txn_id = ?
         AND page_no = ?`,
      [this.txnId, pageNo],
    )
    if (staged?.page_bytes) {
      return staged.page_bytes
    }
    return this.store.readPage(this.volumeId, pageNo, this.baseSnapshot)
  }

  writePage(pageNo: number, data: Uint8Array): void {
    this.assertOpen()
    if (pageNo < 1) {
      throw new RangeError('pageNo must be >= 1')
    }
    this.pageCount = Math.max(this.pageCount, pageNo)
    this.store.db.run(
      `INSERT INTO gopfs_txn_page_stage (txn_id, page_no, page_bytes)
       VALUES (?, ?, ?)
       ON CONFLICT(txn_id, page_no) DO UPDATE SET page_bytes = excluded.page_bytes`,
      [this.txnId, pageNo, data],
    )
  }

  softTruncate(pageCount: number): void {
    this.assertOpen()
    if (pageCount < 0) {
      throw new RangeError('pageCount must be >= 0')
    }
    this.pageCount = pageCount
    this.store.db.run(
      `DELETE FROM gopfs_txn_page_stage
       WHERE txn_id = ?
         AND page_no > ?`,
      [this.txnId, pageCount],
    )
  }

  commit(): OPFSCommitResult {
    this.assertOpen()
    this.closed = true
    return this.store.commitTxn(this.txnId, this.volumeId, this.baseSnapshot, this.pageCount)
  }

  rollback(): void {
    this.assertOpen()
    this.closed = true
    this.store.rollbackTxn(this.txnId)
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ClosedTxnError(this.txnId)
    }
  }
}

export { ClosedTxnError, CommitConflictError }
