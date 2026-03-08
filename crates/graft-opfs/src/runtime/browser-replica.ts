import { createWaSqliteFactory } from '../sqlite/wa-sqlite-factory.js'
import { AsyncGraftOpfsStore } from '../store/async-graft-opfs-store.js'
import type { AsyncSqliteDatabase } from '../sqlite/driver.js'
import { buildCheckpointRemotePath, buildCommitRemotePath, buildSegmentRemotePath } from '../remote/object-keys.js'
import { S3Client, type S3ClientConfig } from '../remote/s3-client.js'
import { decodeCheckpoint, encodeCheckpoint, type EncodedCheckpoint } from '../remote/codecs/checkpoint.js'
import { decodeCommit, encodeCommit } from '../remote/codecs/commit.js'
import { base64ToBytes, bytesToBase64, decodeSegment, encodeSegment } from '../remote/codecs/segment.js'

export interface GraftRemoteS3Config extends S3ClientConfig {}

export interface BrowserGraftReplicaOptions {
  volumeId: string
  localLogId: string
  remoteLogId: string
  localDatabaseName?: string
  localVfsName?: string
  remote: GraftRemoteS3Config
}

export interface GraftPullResult {
  headLsn: bigint | null
  commitsApplied: number
  remoteCheckpointId: string | null
}

export interface GraftPushResult {
  headLsn: bigint | null
  commitsUploaded: number
  remoteCheckpointId: string | null
}

export interface BrowserGraftReplica {
  readonly volumeId: string
  readonly localLogId: string
  readonly remoteLogId: string
  readonly sqliteVfsName: string
  readonly sqliteFilename: string
  pull(): Promise<GraftPullResult>
  push(): Promise<GraftPushResult>
  getHeadLSN(): bigint | null
  close(): Promise<void>
}

export async function createBrowserGraftReplica(
  options: BrowserGraftReplicaOptions,
): Promise<BrowserGraftReplica> {
  const db = await createWaSqliteFactory({
    databaseName: options.localDatabaseName,
    vfsName: options.localVfsName,
  })
  const store = new AsyncGraftOpfsStore({ db })
  await store.init()
  const replica = new BrowserReplicaRuntime(options, db, store)
  await replica.init()
  return replica
}

class BrowserReplicaRuntime implements BrowserGraftReplica {
  readonly volumeId: string
  readonly localLogId: string
  readonly remoteLogId: string
  readonly sqliteVfsName: string
  readonly sqliteFilename: string

  private readonly db: AsyncSqliteDatabase
  private readonly store: AsyncGraftOpfsStore
  private readonly remote: S3Client
  private cachedHeadLsn: bigint | null = null

  constructor(
    options: BrowserGraftReplicaOptions,
    db: AsyncSqliteDatabase,
    store: AsyncGraftOpfsStore,
  ) {
    this.volumeId = options.volumeId
    this.localLogId = options.localLogId
    this.remoteLogId = options.remoteLogId
    this.sqliteVfsName = options.localVfsName ?? 'graft-opfs'
    this.sqliteFilename = `${this.volumeId}.sqlite3`
    this.db = db
    this.store = store
    this.remote = new S3Client(options.remote)
  }

  async init(): Promise<void> {
    await this.remote.ensureBucket()
    await this.store.beginReadSnapshot(this.volumeId)
    await this.db.run(
      `INSERT INTO gopfs_replica_state (
         volume_id, local_log_id, remote_log_id, local_head_lsn, pushed_lsn, pulled_lsn, remote_checkpoint_id, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(volume_id) DO UPDATE SET
         local_log_id = excluded.local_log_id,
         remote_log_id = excluded.remote_log_id,
         updated_at_ms = excluded.updated_at_ms`,
      [this.volumeId, this.localLogId, this.remoteLogId, null, null, null, null, Date.now()],
    )
    this.cachedHeadLsn = await this.store.getHeadLSN(this.volumeId)
    await this.updateReplicaState({ localHeadLsn: this.cachedHeadLsn })
  }

  getHeadLSN(): bigint | null {
    return this.cachedHeadLsn
  }

  async push(): Promise<GraftPushResult> {
    const state = await this.getReplicaState()
    const commits = await this.db.all<{
      lsn: number
      base_lsn: number | null
      page_count: number
    }>(
      `SELECT lsn, base_lsn, page_count
       FROM gopfs_commit
       WHERE volume_id = ?
         AND (? IS NULL OR lsn > ?)
       ORDER BY lsn ASC`,
      [this.volumeId, state.pushed_lsn, state.pushed_lsn],
    )

    let commitsUploaded = 0
    let remoteCheckpointId = state.remote_checkpoint_id

    for (const commit of commits) {
      const pageRows = await this.db.all<{ page_no: number; inline_bytes: Uint8Array }>(
        `SELECT page_no, inline_bytes
         FROM gopfs_page_version
         WHERE volume_id = ? AND lsn = ?
         ORDER BY page_no ASC`,
        [this.volumeId, commit.lsn],
      )

      const segmentId = `${this.localLogId}-${commit.lsn.toString().padStart(16, '0')}`
      const segmentBytes = encodeSegment({
        version: 1,
        segmentId,
        pages: pageRows.map((row) => ({
          pageNo: row.page_no,
          dataBase64: bytesToBase64(row.inline_bytes),
        })),
      })
      await this.remote.putObject(buildSegmentRemotePath(segmentId), segmentBytes, 'application/json')

      const commitBytes = encodeCommit({
        version: 1,
        logId: this.localLogId,
        lsn: String(commit.lsn),
        baseLsn: commit.base_lsn === null ? null : String(commit.base_lsn),
        pageCount: commit.page_count,
        segmentId,
        checkpoints: pageRows.length === commit.page_count && commit.page_count > 0 ? [String(commit.lsn)] : [],
      })
      await this.remote.putObject(
        buildCommitRemotePath(this.localLogId, BigInt(commit.lsn)),
        commitBytes,
        'application/json',
      )

      remoteCheckpointId = `${this.remoteLogId}:${commit.lsn}`
      const checkpoint: EncodedCheckpoint = {
        version: 1,
        checkpointId: remoteCheckpointId,
        logId: this.localLogId,
        headLsn: String(commit.lsn),
      }
      await this.remote.putObject(
        buildCheckpointRemotePath(this.remoteLogId),
        encodeCheckpoint(checkpoint),
        'application/json',
      )

      await this.db.run(
        `INSERT INTO gopfs_segment (volume_id, lsn, segment_id, uploaded_at_ms, remote_log_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(volume_id, lsn) DO UPDATE SET
           segment_id = excluded.segment_id,
           uploaded_at_ms = excluded.uploaded_at_ms,
           remote_log_id = excluded.remote_log_id`,
        [this.volumeId, commit.lsn, segmentId, Date.now(), this.remoteLogId],
      )

      commitsUploaded += 1
      this.cachedHeadLsn = BigInt(commit.lsn)
    }

    await this.updateReplicaState({
      localHeadLsn: this.cachedHeadLsn,
      pushedLsn: this.cachedHeadLsn,
      remoteCheckpointId,
    })

    return {
      headLsn: this.cachedHeadLsn,
      commitsUploaded,
      remoteCheckpointId,
    }
  }

  async pull(): Promise<GraftPullResult> {
    const state = await this.getReplicaState()
    const checkpointBytes = await this.remote.getObject(buildCheckpointRemotePath(this.remoteLogId))
    let remoteCheckpointId = state.remote_checkpoint_id
    let sourceLogId = this.remoteLogId
    if (checkpointBytes) {
      const checkpoint = decodeCheckpoint(checkpointBytes)
      remoteCheckpointId = checkpoint.checkpointId
      sourceLogId = checkpoint.logId
    }

    const keys = await this.listAllCommitKeys(sourceLogId)
    const pendingKeys = keys.filter((key) => {
      const lsnText = key.split('/').at(-1)
      if (!lsnText) return false
      const decoded = BigInt(`0x${lsnText}`) ^ 0xffff_ffff_ffff_ffffn
      return state.pulled_lsn === null || decoded > BigInt(state.pulled_lsn)
    })

    let commitsApplied = 0
    for (const key of pendingKeys.sort()) {
      const commitBytes = await this.remote.getObject(key)
      if (!commitBytes) {
        continue
      }
      const commit = decodeCommit(commitBytes)
      const lsn = BigInt(commit.lsn)
      const baseLsn = commit.baseLsn === null ? null : BigInt(commit.baseLsn)

      const current = await this.store.getHeadLSN(this.volumeId)
      if (current !== baseLsn) {
        throw new Error(
          `Remote divergence for volume '${this.volumeId}': expected base ${String(baseLsn)}, local head ${String(current)}`,
        )
      }

      const txn = await this.store.beginWrite(this.volumeId)
      try {
        if (commit.segmentId) {
          const segmentBytes = await this.remote.getObject(buildSegmentRemotePath(commit.segmentId))
          if (!segmentBytes) {
            throw new Error(`Missing remote segment '${commit.segmentId}'`)
          }
          const segment = decodeSegment(segmentBytes)
          for (const page of segment.pages) {
            await txn.writePage(page.pageNo, base64ToBytes(page.dataBase64))
          }
        }
        await txn.softTruncate(commit.pageCount)
        const result = await txn.commit()
        this.cachedHeadLsn = result.commitLsn
      } catch (error) {
        await txn.rollback()
        throw error
      }

      commitsApplied += 1
      await this.updateReplicaState({
        localHeadLsn: this.cachedHeadLsn,
        pushedLsn: lsn,
        pulledLsn: lsn,
        remoteCheckpointId,
      })
    }

    return {
      headLsn: this.cachedHeadLsn,
      commitsApplied,
      remoteCheckpointId,
    }
  }

  async close(): Promise<void> {
    await this.store.close()
  }

  private async listAllCommitKeys(logId: string): Promise<string[]> {
    const prefix = `logs/${logId}/commits/`
    const keys: string[] = []
    let continuationToken: string | undefined
    do {
      const page = await this.remote.listPrefix(prefix, continuationToken)
      keys.push(...page.keys.filter((key) => key.startsWith(prefix)))
      continuationToken = page.nextContinuationToken ?? undefined
    } while (continuationToken)
    return keys
  }

  private async getReplicaState(): Promise<{
    local_head_lsn: number | null
    pushed_lsn: number | null
    pulled_lsn: number | null
    remote_checkpoint_id: string | null
  }> {
    const row = await this.db.get<{
      local_head_lsn: number | null
      pushed_lsn: number | null
      pulled_lsn: number | null
      remote_checkpoint_id: string | null
    }>(
      `SELECT local_head_lsn, pushed_lsn, pulled_lsn, remote_checkpoint_id
       FROM gopfs_replica_state
       WHERE volume_id = ?`,
      [this.volumeId],
    )
    return (
      row ?? {
        local_head_lsn: null,
        pushed_lsn: null,
        pulled_lsn: null,
        remote_checkpoint_id: null,
      }
    )
  }

  private async updateReplicaState(values: {
    localHeadLsn?: bigint | null
    pushedLsn?: bigint | null
    pulledLsn?: bigint | null
    remoteCheckpointId?: string | null
  }): Promise<void> {
    const state = await this.getReplicaState()
    await this.db.run(
      `UPDATE gopfs_replica_state
       SET local_head_lsn = ?,
           pushed_lsn = ?,
           pulled_lsn = ?,
           remote_checkpoint_id = ?,
           updated_at_ms = ?
       WHERE volume_id = ?`,
      [
        values.localHeadLsn === undefined ? state.local_head_lsn : bigintToNumber(values.localHeadLsn),
        values.pushedLsn === undefined ? state.pushed_lsn : bigintToNumber(values.pushedLsn),
        values.pulledLsn === undefined ? state.pulled_lsn : bigintToNumber(values.pulledLsn),
        values.remoteCheckpointId === undefined ? state.remote_checkpoint_id : values.remoteCheckpointId,
        Date.now(),
        this.volumeId,
      ],
    )
  }
}

function bigintToNumber(value: bigint | null): number | null {
  return value === null ? null : Number(value)
}
