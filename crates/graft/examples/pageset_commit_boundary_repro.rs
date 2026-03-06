use std::{panic::AssertUnwindSafe, sync::Arc, time::Duration};

use graft::{
    core::{LogId, PageIdx, page::Page},
    local::fjall_storage::FjallStorage,
    remote::RemoteConfig,
    rt::runtime::Runtime,
    volume_reader::VolumeRead,
    volume_writer::VolumeWrite,
};

fn run_case(n: u32) -> Result<u32, String> {
    let tokio_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| format!("tokio runtime build failed: {err}"))?;
    let remote = Arc::new(
        RemoteConfig::Memory
            .build()
            .map_err(|err| format!("remote build failed: {err}"))?,
    );
    let storage = Arc::new(
        FjallStorage::open_temporary().map_err(|err| format!("storage open failed: {err}"))?,
    );
    let runtime = Runtime::new(
        tokio_rt.handle().clone(),
        remote,
        storage,
        Some(Duration::from_secs(3600)),
    );

    let vid = runtime
        .volume_open(None, None, Some(LogId::random()))
        .map_err(|err| format!("volume_open failed: {err}"))?
        .vid;

    let mut writer = runtime
        .volume_writer(vid)
        .map_err(|err| format!("volume_writer failed: {err}"))?;
    for i in 1..=n {
        writer
            .write_page(PageIdx::try_new(i).unwrap(), Page::EMPTY.clone())
            .map_err(|err| format!("write_page failed at i={i}: {err}"))?;
    }

    let reader = writer
        .commit()
        .map_err(|err| format!("commit failed: {err}"))?;
    let pages = reader
        .page_count()
        .map_err(|err| format!("page_count failed: {err}"))?
        .to_u32();
    Ok(pages)
}

fn main() {
    println!("Running PageSet boundary repro...");
    for n in [7935u32, 7936, 8191, 8192] {
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| run_case(n)));
        match result {
            Ok(Ok(page_count)) => println!("n={n}: OK (page_count={page_count})"),
            Ok(Err(err)) => println!("n={n}: ERROR ({err})"),
            Err(_) => println!("n={n}: PANIC"),
        }
    }
}
