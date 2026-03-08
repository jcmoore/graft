export interface GraftOPFSLocalStore {
  init(): void
  beginReadSnapshot(volumeId: string): OPFSSnapshot
  beginWrite(volumeId: string): OPFSWriteTxn
  readPage(
    volumeId: string,
    pageNo: number,
    snapshot: OPFSSnapshot,
  ): Uint8Array | null
  getHeadLSN(volumeId: string): bigint | null
  close(): void
}

export interface AsyncGraftOPFSStore {
  init(): Promise<void>
  beginReadSnapshot(volumeId: string): Promise<OPFSSnapshot>
  beginWrite(volumeId: string): Promise<AsyncOPFSWriteTxn>
  readPage(
    volumeId: string,
    pageNo: number,
    snapshot: OPFSSnapshot,
  ): Promise<Uint8Array | null>
  getHeadLSN(volumeId: string): Promise<bigint | null>
  close(): Promise<void>
}

export interface OPFSSnapshot {
  readonly volumeId: string
  readonly snapshotId: string
  readonly lsnUpperBound: bigint | null
  readonly pageCount: number
}

export interface OPFSCommitResult {
  commitLsn: bigint
  snapshot: OPFSSnapshot
}

export interface OPFSWriteTxn {
  readonly txnId: string
  readonly volumeId: string
  readonly baseSnapshot: OPFSSnapshot
  readPage(pageNo: number): Uint8Array | null
  writePage(pageNo: number, data: Uint8Array): void
  softTruncate(pageCount: number): void
  commit(): OPFSCommitResult
  rollback(): void
}

export interface AsyncOPFSWriteTxn {
  readonly txnId: string
  readonly volumeId: string
  readonly baseSnapshot: OPFSSnapshot
  readPage(pageNo: number): Promise<Uint8Array | null>
  writePage(pageNo: number, data: Uint8Array): Promise<void>
  softTruncate(pageCount: number): Promise<void>
  commit(): Promise<OPFSCommitResult>
  rollback(): Promise<void>
}
