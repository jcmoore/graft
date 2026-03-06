use crate::core::{PageCount, PageIdx, VolumeId, commit::SegmentIdx, page::Page};
use culprit::{Result, ResultExt};
use splinter_rs::PartitionRead;
use std::sync::OnceLock;

use crate::{
    GraftErr,
    rt::runtime::Runtime,
    snapshot::Snapshot,
    volume_reader::{VolumeRead, VolumeReader},
};

/// A type which can write to a Volume
pub trait VolumeWrite {
    fn write_page(&mut self, pageidx: PageIdx, page: Page) -> Result<(), GraftErr>;
    fn truncate(&mut self, page_count: PageCount) -> Result<(), GraftErr>;
    fn commit(self) -> Result<VolumeReader, GraftErr>;
}

#[derive(Debug)]
pub struct VolumeWriter {
    runtime: Runtime,
    vid: VolumeId,
    snapshot: Snapshot,
    page_count: PageCount,
    segment: SegmentIdx,
}

impl VolumeWriter {
    pub(crate) fn new(
        runtime: Runtime,
        vid: VolumeId,
        snapshot: Snapshot,
        page_count: PageCount,
    ) -> Self {
        let segment = runtime.create_staged_segment();
        Self {
            runtime,
            vid,
            snapshot,
            page_count,
            segment,
        }
    }
}

#[inline]
fn debug_pageset_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("GRAFT_DEBUG_PAGESET").is_some())
}

#[inline]
fn debug_pageset_log(msg: &str) {
    if debug_pageset_enabled() {
        eprintln!("[graft-debug-pageset] {msg}");
    }
}

impl VolumeRead for VolumeWriter {
    fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    fn page_count(&self) -> Result<PageCount, GraftErr> {
        Ok(self.page_count)
    }

    fn read_page(&self, pageidx: PageIdx) -> Result<Page, GraftErr> {
        if !self.page_count.contains(pageidx) {
            Ok(Page::EMPTY)
        } else if self.segment.contains(pageidx) {
            self.runtime
                .storage()
                .read()
                .read_page(self.segment.sid().clone(), pageidx)
                .transpose()
                .expect("BUG: Staged segment out of sync with storage")
                .or_into_ctx()
        } else {
            self.runtime.read_page(&self.snapshot, pageidx)
        }
    }
}

impl VolumeWrite for VolumeWriter {
    fn write_page(&mut self, pageidx: PageIdx, page: Page) -> Result<(), GraftErr> {
        self.page_count = self.page_count.max(pageidx.pages());
        self.segment.insert(pageidx);
        self.runtime
            .storage()
            .write_page(self.segment.sid().clone(), pageidx, page)
            .or_into_ctx()
    }

    fn truncate(&mut self, page_count: PageCount) -> Result<(), GraftErr> {
        let start = page_count
            .last_pageidx()
            .unwrap_or_default()
            .saturating_next();
        self.page_count = page_count;
        self.segment.remove_page_range(start..=PageIdx::LAST);
        self.runtime
            .storage()
            .remove_page_range(self.segment.sid(), start..=PageIdx::LAST)
            .or_into_ctx()
    }

    fn commit(self) -> Result<VolumeReader, GraftErr> {
        if debug_pageset_enabled() {
            debug_pageset_log(&format!(
                "volume_writer.commit vid={} page_count={} seg_cardinality={} seg_first={:?} seg_last={:?} seg_has_zero={}",
                self.vid,
                self.page_count.to_u32(),
                self.segment.cardinality(),
                self.segment.first().map(|p| p.to_u32()),
                self.segment.last().map(|p| p.to_u32()),
                self.segment.splinter().contains(0),
            ));
        }
        let snapshot = self
            .runtime
            .storage()
            .read_write()
            .commit(&self.vid, self.snapshot, self.page_count, self.segment)
            .or_into_ctx()?;
        Ok(VolumeReader::new(self.runtime, self.vid, snapshot))
    }
}
