import { randomId } from '../core/random-id.js'
import type { AsyncSqliteDatabase } from '../sqlite/driver.js'
import type {
  AsyncGraftOPFSStore,
  AsyncOPFSWriteTxn,
  OPFSCommitResult,
  OPFSSnapshot,
} from './types.js'
import { ClosedTxnError, CommitConflictError } from './graft-opfs-store.js'

interface VolumeRow {
  head_lsn: number | null
  page_count: number
}

interface PageVersionRow {
  inline_bytes: Uint8Array
}

export interface AsyncGraftOpfsStoreOptions {
  db: AsyncSqliteDatabase
  now?: () => number
}

export class AsyncGraftOpfsStore implements AsyncGraftOPFSStore {
  readonly db: AsyncSqliteDatabase
  private readonly now: () => number
  private commitQueue: Promise<void> = Promise.resolve()

  constructor(options: AsyncGraftOpfsStoreOptions) {
    this.db = options.db
    this.now = options.now ?? Date.now
  }

  async init(): Promise<void> {}

  async close(): Promise<void> {
    await this.db.close()
  }

  async beginReadSnapshot(volumeId: string): Promise<OPFSSnapshot> {
    await this.ensureVolume(volumeId)
    return this.snapshotForVolume(volumeId)
  }

  async beginWrite(volumeId: string): Promise<AsyncOPFSWriteTxn> {
    await this.ensureVolume(volumeId)
    const baseSnapshot = await this.beginReadSnapshot(volumeId)
    const txnId = randomId()

    await this.db.run(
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

    return new AsyncSqliteWriteTxn(this, txnId, volumeId, baseSnapshot)
  }

  async readPage(
    volumeId: string,
    pageNo: number,
    snapshot: OPFSSnapshot,
  ): Promise<Uint8Array | null> {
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

  async getHeadLSN(volumeId: string): Promise<bigint | null> {
    await this.ensureVolume(volumeId)
    const row = await this.db.get<{ head_lsn: number | null }>(
      `SELECT head_lsn FROM gopfs_volume WHERE volume_id = ?`,
      [volumeId],
    )
    return row?.head_lsn === null || row?.head_lsn === undefined ? null : BigInt(row.head_lsn)
  }

  async commitTxn(
    txnId: string,
    volumeId: string,
    baseSnapshot: OPFSSnapshot,
    pageCountOverride: number,
  ): Promise<OPFSCommitResult> {
    return this.withCommitLock(async () => {
      await this.ensureTxnOpen(txnId)

      const current = await this.snapshotForVolume(volumeId)
      if (current.lsnUpperBound !== baseSnapshot.lsnUpperBound) {
        throw new CommitConflictError(volumeId)
      }

      const commitLsn = Number(current.lsnUpperBound ?? 0n) + 1
      const stageRows = await this.db.all<{ page_no: number; page_bytes: Uint8Array }>(
        `SELECT page_no, page_bytes
         FROM gopfs_txn_page_stage
         WHERE txn_id = ?
         ORDER BY page_no ASC`,
        [txnId],
      )

      await this.db.exec('BEGIN IMMEDIATE')
      try {
        await this.db.run(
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
          await this.db.run(
            `INSERT INTO gopfs_page_version (volume_id, page_no, lsn, inline_bytes)
             VALUES (?, ?, ?, ?)`,
            [volumeId, row.page_no, commitLsn, row.page_bytes],
          )
        }

        await this.db.run(
          `UPDATE gopfs_volume
           SET head_lsn = ?, page_count = ?
           WHERE volume_id = ?`,
          [commitLsn, pageCountOverride, volumeId],
        )

        await this.closeTxn(txnId, 'committed')
        await this.db.exec('COMMIT')
      } catch (error) {
        await this.db.exec('ROLLBACK')
        throw error
      }

      const snapshot = await this.snapshotForVolume(volumeId)
      return {
        commitLsn: snapshot.lsnUpperBound ?? 0n,
        snapshot,
      }
    })
  }

  async rollbackTxn(txnId: string): Promise<void> {
    await this.ensureTxnOpen(txnId)
    await this.closeTxn(txnId, 'rolled_back')
  }

  private async closeTxn(txnId: string, status: 'committed' | 'rolled_back'): Promise<void> {
    await this.db.run(`UPDATE gopfs_txn SET status = ? WHERE txn_id = ?`, [status, txnId])
    await this.db.run(`DELETE FROM gopfs_txn_page_stage WHERE txn_id = ?`, [txnId])
  }

  private async ensureTxnOpen(txnId: string): Promise<void> {
    const row = await this.db.get<{ status?: string }>(
      `SELECT status FROM gopfs_txn WHERE txn_id = ?`,
      [txnId],
    )
    if (!row || row.status !== 'open') {
      throw new ClosedTxnError(txnId)
    }
  }

  private async ensureVolume(volumeId: string): Promise<void> {
    await this.db.run(
      `INSERT INTO gopfs_volume (volume_id, created_at_ms)
       VALUES (?, ?)
       ON CONFLICT(volume_id) DO NOTHING`,
      [volumeId, this.now()],
    )
  }

  private async snapshotForVolume(volumeId: string): Promise<OPFSSnapshot> {
    const row = await this.db.get<VolumeRow>(
      `SELECT head_lsn, page_count
       FROM gopfs_volume
       WHERE volume_id = ?`,
      [volumeId],
    )

    return {
      volumeId,
      snapshotId: randomId(),
      lsnUpperBound:
        row?.head_lsn === null || row?.head_lsn === undefined ? null : BigInt(row.head_lsn),
      pageCount: row?.page_count ?? 0,
    }
  }

  private async readPageAtLsn(
    volumeId: string,
    pageNo: number,
    lsnUpperBound: number,
  ): Promise<Uint8Array | null> {
    const row = await this.db.get<PageVersionRow>(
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

  private async withCommitLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.commitQueue
    let release!: () => void
    this.commitQueue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

class AsyncSqliteWriteTxn implements AsyncOPFSWriteTxn {
  readonly txnId: string
  readonly volumeId: string
  readonly baseSnapshot: OPFSSnapshot

  private readonly store: AsyncGraftOpfsStore
  private pageCount: number
  private closed = false

  constructor(
    store: AsyncGraftOpfsStore,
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

  async readPage(pageNo: number): Promise<Uint8Array | null> {
    this.assertOpen()
    if (pageNo < 1 || pageNo > this.pageCount) {
      return null
    }
    const staged = await this.store.db.get<{ page_bytes?: Uint8Array }>(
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

  async writePage(pageNo: number, data: Uint8Array): Promise<void> {
    this.assertOpen()
    if (pageNo < 1) {
      throw new RangeError('pageNo must be >= 1')
    }
    this.pageCount = Math.max(this.pageCount, pageNo)
    await this.store.db.run(
      `INSERT INTO gopfs_txn_page_stage (txn_id, page_no, page_bytes)
       VALUES (?, ?, ?)
       ON CONFLICT(txn_id, page_no) DO UPDATE SET page_bytes = excluded.page_bytes`,
      [this.txnId, pageNo, data],
    )
  }

  async softTruncate(pageCount: number): Promise<void> {
    this.assertOpen()
    if (pageCount < 0) {
      throw new RangeError('pageCount must be >= 0')
    }
    this.pageCount = pageCount
    await this.store.db.run(
      `DELETE FROM gopfs_txn_page_stage
       WHERE txn_id = ?
         AND page_no > ?`,
      [this.txnId, pageCount],
    )
  }

  async commit(): Promise<OPFSCommitResult> {
    this.assertOpen()
    this.closed = true
    return this.store.commitTxn(this.txnId, this.volumeId, this.baseSnapshot, this.pageCount)
  }

  async rollback(): Promise<void> {
    this.assertOpen()
    this.closed = true
    await this.store.rollbackTxn(this.txnId)
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ClosedTxnError(this.txnId)
    }
  }
}
