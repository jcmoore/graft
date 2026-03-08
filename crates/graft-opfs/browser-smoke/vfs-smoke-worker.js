self.addEventListener('message', async (event) => {
  const { id, method, payload } = event.data ?? {}
  if (!id || method !== 'run') {
    return
  }
  const runId = payload?.runId ?? 'default'

  let runtime = null
  let containerDb = null
  try {
    const [{ createWaSqliteSyncRuntime }, { GraftOpfsStore }, { GraftSqliteVfs }] = await Promise.all([
      import('../dist/sqlite/wa-sqlite-sync-runtime.js'),
      import('../dist/store/graft-opfs-store.js'),
      import('../dist/sqlite/graft-vfs.js'),
    ])
    runtime = await createWaSqliteSyncRuntime({
      databaseName: `vfs-smoke-local-${runId}.sqlite3`,
      vfsName: `graft-opfs-smoke-meta-${runId}`,
    })
    const store = new GraftOpfsStore({ db: runtime.db })
    store.init()

    const graftVfs = new GraftSqliteVfs(`graft-opfs-smoke-container-${runId}`, runtime.module, {
      store,
      volumeId: `vfs-smoke-volume-${runId}`,
      pageSize: 4096,
      fileName: `vfs-smoke-container-${runId}.sqlite3`,
    })
    runtime.sqlite3.vfs_register(graftVfs, false)

    containerDb = await runtime.openDatabase(`vfs-smoke-container-${runId}.sqlite3`, graftVfs.name)
    containerDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE IF NOT EXISTS smoke_items (
        id INTEGER PRIMARY KEY,
        body TEXT NOT NULL
      );
      DELETE FROM smoke_items;
      INSERT INTO smoke_items(body) VALUES ('through-graft-vfs');
    `)
    containerDb.close()
    await runtime.close()
    runtime = null
    runtime = await createWaSqliteSyncRuntime({
      databaseName: `vfs-smoke-local-${runId}.sqlite3`,
      vfsName: `graft-opfs-smoke-meta-${runId}`,
    })
    const reopenedStore = new GraftOpfsStore({ db: runtime.db })
    reopenedStore.init()
    const reopenedVfs = new GraftSqliteVfs(`graft-opfs-smoke-container-reopen-${runId}`, runtime.module, {
      store: reopenedStore,
      volumeId: `vfs-smoke-volume-${runId}`,
      pageSize: 4096,
      fileName: `vfs-smoke-container-${runId}.sqlite3`,
    })
    runtime.sqlite3.vfs_register(reopenedVfs, false)
    containerDb = await runtime.openDatabase(`vfs-smoke-container-${runId}.sqlite3`, reopenedVfs.name)
    const row = containerDb.get(
      'SELECT body FROM smoke_items ORDER BY id ASC LIMIT 1',
    )
    const snapshot = reopenedStore.beginReadSnapshot(`vfs-smoke-volume-${runId}`)
    const headLsn = reopenedStore.getHeadLSN(`vfs-smoke-volume-${runId}`)
    self.postMessage({
      id,
      ok: true,
      result: {
        row,
        snapshot: {
          volumeId: snapshot.volumeId,
          pageCount: snapshot.pageCount,
          lsnUpperBound: snapshot.lsnUpperBound?.toString() ?? null,
        },
        headLsn: headLsn?.toString() ?? null,
      },
    })
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        stack: error?.stack,
      },
    })
  } finally {
    try {
      containerDb?.close()
    } catch {}
    try {
      await runtime?.close()
    } catch {}
  }
})
