// Vendored JS modules do not ship TypeScript declarations on these paths.
// @ts-ignore
import SQLiteESMFactory from '../../../../../../../rhashimoto/wa-sqlite/v/1/dist/wa-sqlite.mjs'
// @ts-ignore
import * as SQLite from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/sqlite-api.js'
// @ts-ignore
import { OPFSCoopSyncVFS } from '../../../../../../../rhashimoto/wa-sqlite/v/1/src/examples/OPFSCoopSyncVFS.js'

import type { AsyncSqliteDatabase, SqliteBindParams, SqliteRunResult } from './driver.js'
import { migrateGraftOpfsSchemaAsync } from './migrations.js'

export interface WaSqliteFactoryOptions {
  workerUrl?: string | URL
  databaseName?: string
  vfsName?: string
}

export async function createWaSqliteFactory(
  options: WaSqliteFactoryOptions = {},
): Promise<AsyncSqliteDatabase> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('wa-sqlite OPFS requires a worker environment with navigator.storage.getDirectory()')
  }

  const module = await SQLiteESMFactory()
  const sqlite3 = SQLite.Factory(module)
  const vfs = await OPFSCoopSyncVFS.create(options.vfsName ?? 'graft-opfs', module)
  const vfsName = options.vfsName ?? vfs.name
  sqlite3.vfs_register(vfs as any, true)

  const dbName = options.databaseName ?? 'graft-opfs.sqlite3'
  const db = await sqlite3.open_v2(dbName, undefined, vfsName)

  const database: AsyncSqliteDatabase = {
    async exec(sql: string): Promise<void> {
      await sqlite3.exec(db, sql)
    },
    async get<T extends object>(
      sql: string,
      params: SqliteBindParams = [],
    ): Promise<T | undefined> {
      const rows = await queryRows<T>(sqlite3, db, sql, params)
      return rows[0]
    },
    async all<T extends object>(sql: string, params: SqliteBindParams = []) {
      return queryRows<T>(sqlite3, db, sql, params)
    },
    async run(sql: string, params: SqliteBindParams = []): Promise<SqliteRunResult> {
      await runStatement(sqlite3, db, sql, params)
      return {
        changes: sqlite3.changes(db),
        lastInsertRowid: 0,
      }
    },
    async close(): Promise<void> {
      await sqlite3.close(db)
      await vfs.close()
    },
  }

  await migrateGraftOpfsSchemaAsync(database)
  return database
}

async function runStatement(
  sqlite3: any,
  db: number,
  sql: string,
  params: SqliteBindParams,
): Promise<void> {
  for await (const stmt of sqlite3.statements(db, sql, { unscoped: true })) {
    try {
      sqlite3.bind_collection(stmt, params)
      while ((await sqlite3.step(stmt)) === SQLite.SQLITE_ROW) {
        // no-op
      }
    } finally {
      await sqlite3.finalize(stmt)
    }
  }
}

async function queryRows<T extends object>(
  sqlite3: any,
  db: number,
  sql: string,
  params: SqliteBindParams,
): Promise<T[]> {
  const rows: T[] = []
  for await (const stmt of sqlite3.statements(db, sql, { unscoped: true })) {
    try {
      sqlite3.bind_collection(stmt, params)
      const columns = sqlite3.column_names(stmt)
      while ((await sqlite3.step(stmt)) === SQLite.SQLITE_ROW) {
        rows.push(rowToObject<T>(columns, sqlite3.row(stmt)))
      }
    } finally {
      await sqlite3.finalize(stmt)
    }
  }
  return rows
}

function rowToObject<T extends object>(columns: string[], row: unknown[]): T {
  const out: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    out[column] = row[index]
  })
  return out as T
}
