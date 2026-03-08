import type { AsyncSqliteDatabase, SyncSqliteDatabase } from './driver.js'
import { GRAFT_OPFS_SCHEMA_SQL } from './schema.js'

export function migrateGraftOpfsSchema(db: SyncSqliteDatabase): void {
  db.exec(GRAFT_OPFS_SCHEMA_SQL)
}

export async function migrateGraftOpfsSchemaAsync(db: AsyncSqliteDatabase): Promise<void> {
  await db.exec(GRAFT_OPFS_SCHEMA_SQL)
}
