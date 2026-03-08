export const GRAFT_OPFS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gopfs_volume (
  volume_id TEXT PRIMARY KEY,
  created_at_ms INTEGER NOT NULL,
  head_lsn INTEGER,
  page_count INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS gopfs_commit (
  volume_id TEXT NOT NULL,
  lsn INTEGER NOT NULL,
  base_lsn INTEGER,
  page_count INTEGER NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (volume_id, lsn),
  FOREIGN KEY (volume_id) REFERENCES gopfs_volume(volume_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gopfs_page_version (
  volume_id TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  lsn INTEGER NOT NULL,
  inline_bytes BLOB NOT NULL,
  PRIMARY KEY (volume_id, page_no, lsn),
  FOREIGN KEY (volume_id, lsn) REFERENCES gopfs_commit(volume_id, lsn) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS gopfs_page_visible_idx
  ON gopfs_page_version(volume_id, page_no, lsn DESC);

CREATE TABLE IF NOT EXISTS gopfs_txn (
  txn_id TEXT PRIMARY KEY,
  volume_id TEXT NOT NULL,
  base_lsn INTEGER,
  base_page_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (volume_id) REFERENCES gopfs_volume(volume_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gopfs_txn_page_stage (
  txn_id TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  page_bytes BLOB NOT NULL,
  PRIMARY KEY (txn_id, page_no),
  FOREIGN KEY (txn_id) REFERENCES gopfs_txn(txn_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gopfs_replica_state (
  volume_id TEXT PRIMARY KEY,
  local_log_id TEXT NOT NULL,
  remote_log_id TEXT NOT NULL,
  local_head_lsn INTEGER,
  pushed_lsn INTEGER,
  pulled_lsn INTEGER,
  remote_checkpoint_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (volume_id) REFERENCES gopfs_volume(volume_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gopfs_segment (
  volume_id TEXT NOT NULL,
  lsn INTEGER NOT NULL,
  segment_id TEXT NOT NULL,
  uploaded_at_ms INTEGER,
  remote_log_id TEXT,
  PRIMARY KEY (volume_id, lsn),
  UNIQUE (segment_id),
  FOREIGN KEY (volume_id, lsn) REFERENCES gopfs_commit(volume_id, lsn) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gopfs_transfer_state (
  volume_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('push', 'pull')),
  object_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (volume_id, direction, object_key),
  FOREIGN KEY (volume_id) REFERENCES gopfs_volume(volume_id) ON DELETE CASCADE
);
`
