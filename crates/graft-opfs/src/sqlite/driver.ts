export type SqliteBindValue =
  | string
  | number
  | bigint
  | Uint8Array
  | null

export type SqliteBindParams = SqliteBindValue[]

export interface SqliteRunResult {
  changes: number
  lastInsertRowid: number | bigint
}

export interface SyncSqliteDatabase {
  exec(sql: string): void
  get<T extends object = Record<string, unknown>>(
    sql: string,
    params?: SqliteBindParams,
  ): T | undefined
  all<T extends object = Record<string, unknown>>(
    sql: string,
    params?: SqliteBindParams,
  ): T[]
  run(sql: string, params?: SqliteBindParams): SqliteRunResult
  close(): void
}

export interface AsyncSqliteDatabase {
  exec(sql: string): Promise<void>
  get<T extends object = Record<string, unknown>>(
    sql: string,
    params?: SqliteBindParams,
  ): Promise<T | undefined>
  all<T extends object = Record<string, unknown>>(
    sql: string,
    params?: SqliteBindParams,
  ): Promise<T[]>
  run(sql: string, params?: SqliteBindParams): Promise<SqliteRunResult>
  close(): Promise<void>
}
