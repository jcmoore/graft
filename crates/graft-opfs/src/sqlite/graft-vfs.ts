// @ts-ignore
import * as VFS from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/VFS.js'
// @ts-ignore
import { FacadeVFS } from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/FacadeVFS.js'

import type { GraftOPFSLocalStore, OPFSSnapshot, OPFSWriteTxn } from '../store/types.js'

export interface GraftSqliteVfsOptions {
  store: GraftOPFSLocalStore
  volumeId: string
  pageSize: number
  fileName?: string
  sectorSize?: number
}

interface MainFileState {
  snapshot: OPFSSnapshot
  writeTxn: OPFSWriteTxn | null
  pageCountOverride: number
  dirty: boolean
  lockType: number
}

interface TempFileState {
  bytes: Uint8Array
}

type FileState =
  | { kind: 'main'; filename: string; state: MainFileState }
  | { kind: 'temp'; filename: string; state: TempFileState }

export class GraftSqliteVfs extends FacadeVFS {
  private readonly store: GraftOPFSLocalStore
  private readonly volumeId: string
  private readonly pageSize: number
  private readonly mainFilename: string
  private readonly sectorSize: number
  private readonly files = new Map<number, FileState>()
  private readonly tempFiles = new Map<string, TempFileState>()
  private mainOpen = false

  constructor(name: string, module: object, options: GraftSqliteVfsOptions) {
    super(name, module)
    this.store = options.store
    this.volumeId = options.volumeId
    this.pageSize = options.pageSize
    this.mainFilename = options.fileName ?? `${options.volumeId}.sqlite3`
    this.sectorSize = options.sectorSize ?? 4096
  }

  getFilename(fileId: number): string {
    return this.files.get(fileId)?.filename ?? ''
  }

  jOpen(filename: string | null, fileId: number, flags: number, pOutFlags: DataView): number {
    const resolved = normalizeFilename(filename ?? this.mainFilename)
    if (isMainDb(flags, resolved, this.mainFilename)) {
      if (this.mainOpen) {
        return VFS.SQLITE_BUSY
      }
      const snapshot = this.store.beginReadSnapshot(this.volumeId)
      this.files.set(fileId, {
        kind: 'main',
        filename: this.mainFilename,
        state: {
          snapshot,
          writeTxn: null,
          pageCountOverride: snapshot.pageCount,
          dirty: false,
          lockType: VFS.SQLITE_LOCK_NONE,
        },
      })
      this.mainOpen = true
    } else {
      const tempState = this.tempFiles.get(resolved) ?? { bytes: new Uint8Array() }
      this.tempFiles.set(resolved, tempState)
      this.files.set(fileId, {
        kind: 'temp',
        filename: resolved,
        state: tempState,
      })
    }
    pOutFlags.setInt32(0, flags, true)
    return VFS.SQLITE_OK
  }

  jDelete(filename: string, _syncDir: number): number {
    const resolved = normalizeFilename(filename)
    if (resolved === this.mainFilename) {
      return VFS.SQLITE_IOERR_DELETE
    }
    this.tempFiles.delete(resolved)
    return VFS.SQLITE_OK
  }

  jAccess(filename: string, _flags: number, pResOut: DataView): number {
    const resolved = normalizeFilename(filename)
    const exists =
      resolved === this.mainFilename
        ? currentMainPageCount(this.store.beginReadSnapshot(this.volumeId)) > 0
        : this.tempFiles.has(resolved)
    pResOut.setInt32(0, exists ? 1 : 0, true)
    return VFS.SQLITE_OK
  }

  jClose(fileId: number): number {
    const file = this.files.get(fileId)
    this.files.delete(fileId)
    if (!file) {
      return VFS.SQLITE_OK
    }
    if (file.kind === 'main') {
      if (file.state.writeTxn && file.state.dirty) {
        file.state.writeTxn.rollback()
      }
      this.mainOpen = false
    }
    return VFS.SQLITE_OK
  }

  jRead(fileId: number, pData: Uint8Array, iOffset: number): number {
    const file = this.files.get(fileId)
    if (!file) {
      return VFS.SQLITE_IOERR_SHORT_READ
    }
    const bytes = file.kind === 'main' ? this.readMainBytes(file.state, iOffset, pData.length) : readTempBytes(file.state, iOffset, pData.length)
    pData.fill(0)
    pData.set(bytes.subarray(0, Math.min(bytes.length, pData.length)))
    return bytes.length < pData.length ? VFS.SQLITE_IOERR_SHORT_READ : VFS.SQLITE_OK
  }

  jWrite(fileId: number, pData: Uint8Array, iOffset: number): number {
    const file = this.files.get(fileId)
    if (!file) {
      return VFS.SQLITE_IOERR_WRITE
    }
    if (file.kind === 'main') {
      this.writeMainBytes(file.state, pData, iOffset)
    } else {
      writeTempBytes(file.state, pData, iOffset)
    }
    return VFS.SQLITE_OK
  }

  jTruncate(fileId: number, size: number): number {
    const file = this.files.get(fileId)
    if (!file) {
      return VFS.SQLITE_OK
    }
    if (file.kind === 'main') {
      const pageCount = Math.ceil(size / this.pageSize)
      const txn = this.ensureWriteTxn(file.state)
      txn.softTruncate(pageCount)
      file.state.pageCountOverride = pageCount
      file.state.dirty = true
    } else {
      file.state.bytes = file.state.bytes.subarray(0, size)
    }
    return VFS.SQLITE_OK
  }

  jSync(fileId: number, _flags: number): number {
    const file = this.files.get(fileId)
    if (!file || file.kind !== 'main') {
      return VFS.SQLITE_OK
    }
    if (!file.state.writeTxn || !file.state.dirty) {
      return VFS.SQLITE_OK
    }
    const result = file.state.writeTxn.commit()
    file.state.snapshot = result.snapshot
    file.state.pageCountOverride = result.snapshot.pageCount
    file.state.writeTxn = null
    file.state.dirty = false
    return VFS.SQLITE_OK
  }

  jFileSize(fileId: number, pSize: DataView): number {
    const file = this.files.get(fileId)
    const size =
      !file ? 0
      : file.kind === 'main' ? file.state.pageCountOverride * this.pageSize
      : file.state.bytes.length
    pSize.setBigInt64(0, BigInt(size), true)
    return VFS.SQLITE_OK
  }

  jLock(fileId: number, lockType: number): number {
    const file = this.files.get(fileId)
    if (file?.kind === 'main') {
      file.state.lockType = lockType
    }
    return VFS.SQLITE_OK
  }

  jUnlock(fileId: number, lockType: number): number {
    const file = this.files.get(fileId)
    if (file?.kind === 'main') {
      file.state.lockType = lockType
    }
    return VFS.SQLITE_OK
  }

  jCheckReservedLock(fileId: number, pResOut: DataView): number {
    const file = this.files.get(fileId)
    const hasReserved = file?.kind === 'main' && file.state.lockType >= VFS.SQLITE_LOCK_RESERVED
    pResOut.setInt32(0, hasReserved ? 1 : 0, true)
    return VFS.SQLITE_OK
  }

  jSectorSize(_fileId: number): number {
    return this.sectorSize
  }

  private ensureWriteTxn(state: MainFileState): OPFSWriteTxn {
    if (!state.writeTxn) {
      state.writeTxn = this.store.beginWrite(this.volumeId)
      state.pageCountOverride = state.writeTxn.baseSnapshot.pageCount
    }
    return state.writeTxn
  }

  private readMainBytes(state: MainFileState, offset: number, length: number): Uint8Array {
    const size = state.pageCountOverride * this.pageSize
    if (offset >= size) {
      return new Uint8Array()
    }
    const end = Math.min(size, offset + length)
    const out = new Uint8Array(end - offset)
    let outOffset = 0
    let cursor = offset
    while (cursor < end) {
      const pageNo = Math.floor(cursor / this.pageSize) + 1
      const pageOffset = cursor % this.pageSize
      const copyLength = Math.min(end - cursor, this.pageSize - pageOffset)
      const page = state.writeTxn
        ? state.writeTxn.readPage(pageNo)
        : this.store.readPage(this.volumeId, pageNo, state.snapshot)
      if (page) {
        out.set(page.subarray(pageOffset, pageOffset + copyLength), outOffset)
      }
      cursor += copyLength
      outOffset += copyLength
    }
    return out
  }

  private writeMainBytes(state: MainFileState, bytes: Uint8Array, offset: number): void {
    const txn = this.ensureWriteTxn(state)
    let cursor = 0
    while (cursor < bytes.length) {
      const absoluteOffset = offset + cursor
      const pageNo = Math.floor(absoluteOffset / this.pageSize) + 1
      const pageOffset = absoluteOffset % this.pageSize
      const copyLength = Math.min(bytes.length - cursor, this.pageSize - pageOffset)
      const existingPage = txn.readPage(pageNo) ?? new Uint8Array(this.pageSize)
      const page = new Uint8Array(this.pageSize)
      page.set(existingPage)
      page.set(bytes.subarray(cursor, cursor + copyLength), pageOffset)
      txn.writePage(pageNo, page)
      cursor += copyLength
      state.pageCountOverride = Math.max(state.pageCountOverride, pageNo)
    }
    state.dirty = true
  }
}

export function createGraftSqliteVfs(name: string, module: object, options: GraftSqliteVfsOptions): GraftSqliteVfs {
  return new GraftSqliteVfs(name, module, options)
}

function currentMainPageCount(snapshot: OPFSSnapshot): number {
  return snapshot.pageCount
}

function normalizeFilename(filename: string): string {
  try {
    return new URL(filename, 'file://').pathname || filename
  } catch {
    return filename
  }
}

function isMainDb(flags: number, filename: string, mainFilename: string): boolean {
  return (flags & VFS.SQLITE_OPEN_MAIN_DB) !== 0 || filename === mainFilename
}

function readTempBytes(state: TempFileState, offset: number, length: number): Uint8Array {
  if (offset >= state.bytes.length) {
    return new Uint8Array()
  }
  return state.bytes.subarray(offset, Math.min(state.bytes.length, offset + length))
}

function writeTempBytes(state: TempFileState, bytes: Uint8Array, offset: number): void {
  const size = Math.max(state.bytes.length, offset + bytes.length)
  const next = new Uint8Array(size)
  next.set(state.bytes)
  next.set(bytes, offset)
  state.bytes = next
}
