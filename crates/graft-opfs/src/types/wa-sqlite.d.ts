declare module '../../../../../../../rhashimoto/wa-sqlite/v/1/dist/wa-sqlite.mjs' {
  export default function SQLiteESMFactory(config?: object): Promise<any>
}

declare module '../../../../../../../rhashimoto/wa-sqlite/v/1/src/sqlite-api.js' {
  export function Factory(module: any): any
}

declare module '../../../../../../../rhashimoto/wa-sqlite/v/1/src/examples/OPFSCoopSyncVFS.js' {
  export class OPFSCoopSyncVFS {
    readonly name: string
    static create(name: string, module: unknown): Promise<OPFSCoopSyncVFS>
    close(): Promise<void>
  }
}
