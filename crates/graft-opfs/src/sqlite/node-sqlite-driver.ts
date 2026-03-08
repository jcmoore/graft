import { DatabaseSync } from 'node:sqlite'

import type { SqliteBindParams, SyncSqliteDatabase } from './driver.js'

export function openNodeSqliteDatabase(path = ':memory:'): SyncSqliteDatabase {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA journal_mode = WAL;')
  return {
    exec(sql) {
      db.exec(sql)
    },
    get<T extends object>(sql: string, params: SqliteBindParams = []): T | undefined {
      const stmt = db.prepare(sql)
      return stmt.get(...(params as any[])) as T | undefined
    },
    all<T extends object>(sql: string, params: SqliteBindParams = []): T[] {
      const stmt = db.prepare(sql)
      return stmt.all(...(params as any[])) as T[]
    },
    run(sql, params: SqliteBindParams = []) {
      const stmt = db.prepare(sql)
      const result = stmt.run(...(params as any[]))
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      }
    },
    close() {
      db.close()
    },
  }
}
