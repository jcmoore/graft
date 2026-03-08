use graft_test::{GraftTestRuntime, ensure_test_env};
use rusqlite::params;

fn env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(default)
}

fn main() {
    ensure_test_env();

    let sqlite_page_size = env_usize("REPRO_SQLITE_PAGE_SIZE", 16_384);
    let blob_size = env_usize("REPRO_BLOB_SIZE", 8_192);
    let rows = env_usize("REPRO_ROWS", 10_000);

    println!("config sqlite_page_size={sqlite_page_size} blob_size={blob_size} rows={rows}");

    let mut runtime = GraftTestRuntime::with_memory_remote();
    let sqlite = runtime.open_sqlite("repro16k", None);

    println!("stage=init pragmas");
    sqlite
        .execute_batch(&format!(
            r#"
            PRAGMA journal_mode=MEMORY;
            PRAGMA synchronous=NORMAL;
            PRAGMA page_size={sqlite_page_size};
            "#
        ))
        .expect("failed to set sqlite pragmas");

    let actual_page_size: i64 = sqlite
        .query_row("PRAGMA page_size", [], |row| row.get(0))
        .expect("failed to query sqlite page_size");
    assert_eq!(
        actual_page_size as usize, sqlite_page_size,
        "unexpected sqlite page size"
    );
    println!("sqlite page_size={actual_page_size}");

    println!("stage=create table");
    sqlite
        .execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS chunks (
              chunk_index INTEGER PRIMARY KEY,
              data BLOB NOT NULL
            );
            "#,
        )
        .expect("failed to create chunks table");

    println!("stage=write blob rows");
    let payload = vec![0x5a_u8; blob_size];
    for i in 0_i64..rows as i64 {
        sqlite
            .execute(
                "INSERT OR REPLACE INTO chunks (chunk_index, data) VALUES (?1, ?2)",
                params![i, payload],
            )
            .expect("failed to write blob");
    }

    let count: i64 = sqlite
        .query_row("SELECT COUNT(*) FROM chunks", [], |row| row.get(0))
        .expect("failed to count chunks");
    let total: i64 = sqlite
        .query_row("SELECT SUM(length(data)) FROM chunks", [], |row| row.get(0))
        .expect("failed to sum chunk bytes");

    println!("rows={count}, total_blob_bytes={total}");
    println!("OK: sqlite pages with blob workload completed");

    runtime.shutdown().expect("failed to shutdown runtime");
}
