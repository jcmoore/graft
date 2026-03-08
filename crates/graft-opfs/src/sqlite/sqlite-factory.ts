import { openNodeSqliteDatabase } from './node-sqlite-driver.js'
import { migrateGraftOpfsSchema } from './migrations.js'
import type { SyncSqliteDatabase } from './driver.js'

export interface SqliteFactoryOptions {
  path?: string
}

export function createNodeSqliteFactory(
  options: SqliteFactoryOptions = {},
): SyncSqliteDatabase {
  const db = openNodeSqliteDatabase(options.path)
  migrateGraftOpfsSchema(db)
  return db
}
