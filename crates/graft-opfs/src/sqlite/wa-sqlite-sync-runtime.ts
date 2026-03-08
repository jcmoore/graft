// Vendored JS modules do not ship TypeScript declarations on these paths.
// @ts-ignore
import SQLiteESMFactory from '../../../../../../../rhashimoto/wa-sqlite/v/1/dist/wa-sqlite.mjs'
// @ts-ignore
import * as SQLite from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/sqlite-api.js'
// @ts-ignore
import { OPFSCoopSyncVFS } from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/examples/OPFSCoopSyncVFS.js'

import type { SqliteBindParams, SqliteRunResult, SyncSqliteDatabase } from './driver.js'
import { migrateGraftOpfsSchema } from './migrations.js'

export interface WaSqliteSyncRuntimeOptions {
  databaseName?: string
  vfsName?: string
  migrateSchema?: boolean
}

export interface WaSqliteSyncRuntime {
  readonly module: any
  readonly sqlite3: any
  readonly vfs: OPFSCoopSyncVFS
  readonly dbHandle: number
  readonly db: SyncSqliteDatabase
  openDatabase(filename: string, vfsName?: string): Promise<SyncSqliteDatabase>
  close(): Promise<void>
}

interface SqliteSyncPrimitives {
  prepare: (...args: number[]) => number
  step: (stmt: number) => number
  finalize: (stmt: number) => number
  close: (db: number) => number
  errmsg: (db: number) => string
}

export async function createWaSqliteSyncRuntime(
  options: WaSqliteSyncRuntimeOptions = {},
): Promise<WaSqliteSyncRuntime> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('wa-sqlite OPFS requires a worker environment with navigator.storage.getDirectory()')
  }

  const module = await SQLiteESMFactory()
  const sqlite3 = SQLite.Factory(module)
  const vfs = await OPFSCoopSyncVFS.create(options.vfsName ?? 'graft-opfs', module)
  sqlite3.vfs_register(vfs as any, true)

  const dbHandle = await sqlite3.open_v2(
    options.databaseName ?? 'graft-opfs.sqlite3',
    undefined,
    options.vfsName ?? vfs.name,
  )

  const primitives = createSyncPrimitives(module)
  const primaryDb = createSyncDatabase(module, sqlite3, dbHandle, primitives)
  if (options.migrateSchema !== false) {
    migrateGraftOpfsSchema(primaryDb)
  }

  let closed = false
  return {
    module,
    sqlite3,
    vfs,
    dbHandle,
    db: primaryDb,
    async openDatabase(filename: string, vfsName?: string): Promise<SyncSqliteDatabase> {
      const handle = await sqlite3.open_v2(filename, undefined, vfsName ?? vfs.name)
      return createSyncDatabase(module, sqlite3, handle, primitives)
    },
    async close(): Promise<void> {
      if (closed) {
        return
      }
      closed = true
      primaryDb.close()
      await vfs.close()
    },
  }
}

function createSyncPrimitives(module: any): SqliteSyncPrimitives {
  return {
    prepare: module.cwrap(
      'sqlite3_prepare_v3',
      'number',
      ['number', 'number', 'number', 'number', 'number', 'number'],
    ),
    step: module.cwrap('sqlite3_step', 'number', ['number']),
    finalize: module.cwrap('sqlite3_finalize', 'number', ['number']),
    close: module.cwrap('sqlite3_close_v2', 'number', ['number']),
    errmsg: module.cwrap('sqlite3_errmsg', 'string', ['number']),
  }
}

function createSyncDatabase(
  module: any,
  sqlite3: any,
  dbHandle: number,
  primitives: SqliteSyncPrimitives,
): SyncSqliteDatabase {
  let closed = false
  return {
    exec(sql: string): void {
      ensureOpen(closed)
      for (const stmt of prepareStatements(module, dbHandle, sql, primitives)) {
        try {
          stepUntilDone(sqlite3, dbHandle, stmt, primitives)
        } finally {
          finalizeStatement(dbHandle, stmt, primitives)
        }
      }
    },
    get<T extends object = Record<string, unknown>>(
      sql: string,
      params: SqliteBindParams = [],
    ): T | undefined {
      ensureOpen(closed)
      const rows = queryRows<T>(module, sqlite3, dbHandle, sql, params, primitives)
      return rows[0]
    },
    all<T extends object = Record<string, unknown>>(
      sql: string,
      params: SqliteBindParams = [],
    ): T[] {
      ensureOpen(closed)
      return queryRows<T>(module, sqlite3, dbHandle, sql, params, primitives)
    },
    run(sql: string, params: SqliteBindParams = []): SqliteRunResult {
      ensureOpen(closed)
      for (const stmt of prepareStatements(module, dbHandle, sql, primitives)) {
        try {
          sqlite3.bind_collection(stmt, params)
          stepUntilDone(sqlite3, dbHandle, stmt, primitives)
        } finally {
          finalizeStatement(dbHandle, stmt, primitives)
        }
      }
      return {
        changes: sqlite3.changes(dbHandle),
        lastInsertRowid: 0,
      }
    },
    close(): void {
      if (closed) {
        return
      }
      closed = true
      const rc = primitives.close(dbHandle)
      checkSqliteResult(dbHandle, rc, primitives)
    },
  }
}

function queryRows<T extends object>(
  module: any,
  sqlite3: any,
  dbHandle: number,
  sql: string,
  params: SqliteBindParams,
  primitives: SqliteSyncPrimitives,
): T[] {
  const rows: T[] = []
  for (const stmt of prepareStatements(module, dbHandle, sql, primitives)) {
    try {
      sqlite3.bind_collection(stmt, params)
      const columns = sqlite3.column_names(stmt)
      while (true) {
        const rc = primitives.step(stmt)
        if (rc === SQLite.SQLITE_ROW) {
          rows.push(rowToObject<T>(columns, sqlite3.row(stmt)))
          continue
        }
        if (rc === SQLite.SQLITE_DONE) {
          break
        }
        checkSqliteResult(dbHandle, rc, primitives)
      }
    } finally {
      finalizeStatement(dbHandle, stmt, primitives)
    }
  }
  return rows
}

function* prepareStatements(
  module: any,
  dbHandle: number,
  sql: string,
  primitives: SqliteSyncPrimitives,
): Generator<number> {
  const utf8 = new TextEncoder().encode(sql)
  const allocSize = utf8.byteLength - (utf8.byteLength % 4) + 12
  const pzHead = module._sqlite3_malloc(allocSize)
  const pzEnd = pzHead + utf8.byteLength + 1
  const pStmt = pzHead + allocSize - 8
  const pzTail = pzHead + allocSize - 4

  module.HEAPU8.set(utf8, pzHead)
  module.HEAPU8[pzEnd - 1] = 0

  try {
    module.setValue(pzTail, pzHead, '*')
    do {
      const zTail = module.getValue(pzTail, '*')
      const rc = primitives.prepare(dbHandle, zTail, pzEnd - zTail, 0, pStmt, pzTail)
      checkSqliteResult(dbHandle, rc, primitives)
      const stmt = module.getValue(pStmt, '*')
      if (stmt) {
        yield stmt
      } else {
        break
      }
    } while (true)
  } finally {
    module._sqlite3_free(pzHead)
  }
}

function stepUntilDone(
  sqlite3: any,
  dbHandle: number,
  stmt: number,
  primitives: SqliteSyncPrimitives,
): void {
  while (true) {
    const rc = primitives.step(stmt)
    if (rc === SQLite.SQLITE_ROW) {
      sqlite3.row(stmt)
      continue
    }
    if (rc === SQLite.SQLITE_DONE) {
      return
    }
    checkSqliteResult(dbHandle, rc, primitives)
  }
}

function finalizeStatement(
  dbHandle: number,
  stmt: number,
  primitives: SqliteSyncPrimitives,
): void {
  const rc = primitives.finalize(stmt)
  checkSqliteResult(dbHandle, rc, primitives)
}

function checkSqliteResult(
  dbHandle: number,
  rc: number,
  primitives: SqliteSyncPrimitives,
): void {
  if (rc === SQLite.SQLITE_OK || rc === SQLite.SQLITE_ROW || rc === SQLite.SQLITE_DONE) {
    return
  }
  throw new Error(primitives.errmsg(dbHandle))
}

function rowToObject<T extends object>(columns: string[], row: unknown[]): T {
  const out: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    out[column] = row[index]
  })
  return out as T
}

function ensureOpen(closed: boolean): void {
  if (closed) {
    throw new Error('sqlite database is already closed')
  }
}
