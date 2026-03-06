use std::{
    ops::{BitOrAssign, RangeBounds, RangeInclusive, SubAssign},
    sync::OnceLock,
};

use bytes::Bytes;
use splinter_rs::{
    CowSplinter, Cut, Encodable, Optimizable, PartitionRead, PartitionWrite, Splinter,
};

use crate::core::{PageCount, PageIdx};
use crate::derive_newtype_proxy;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageSet {
    splinter: CowSplinter<Bytes>,
}

impl PageSet {
    pub const EMPTY: Self = Self {
        splinter: CowSplinter::Owned(Splinter::EMPTY),
    };

    pub const FULL: Self = Self {
        splinter: CowSplinter::Owned(Splinter::FULL),
    };

    #[inline]
    pub fn new(splinter: CowSplinter<Bytes>) -> Self {
        assert!(
            !splinter.contains(0),
            "Invalid PageSet: Splinter contains PageIdx 0"
        );
        Self { splinter }
    }

    #[inline]
    pub fn from_range(range: RangeInclusive<PageIdx>) -> Self {
        Self {
            splinter: Splinter::from(range.start().to_u32()..=range.end().to_u32()).into(),
        }
    }

    #[inline]
    pub fn cardinality(&self) -> usize {
        self.splinter.cardinality()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.splinter.is_empty()
    }

    #[inline]
    pub fn first(&self) -> Option<PageIdx> {
        self.splinter
            .select(0)
            // SAFETY: The PageSet type verifies that `0` is not contained by the
            // Splinter at creation time.
            .map(|n| unsafe { PageIdx::new_unchecked(n) })
    }

    #[inline]
    pub fn last(&self) -> Option<PageIdx> {
        self.splinter
            .last()
            // SAFETY: The PageSet type verifies that `0` is not contained by the
            // Splinter at creation time.
            .map(|n| unsafe { PageIdx::new_unchecked(n) })
    }

    #[inline]
    pub fn insert(&mut self, pageidx: PageIdx) -> bool {
        self.splinter.insert(pageidx.to_u32())
    }

    #[inline]
    pub fn contains(&self, pageidx: PageIdx) -> bool {
        self.splinter.contains(pageidx.to_u32())
    }

    #[inline]
    pub fn contains_all<R: RangeBounds<PageIdx>>(&self, pages: &R) -> bool {
        let r = (
            pages.start_bound().map(|start| start.to_u32()),
            pages.end_bound().map(|end| end.to_u32()),
        );
        self.splinter.contains_all(r)
    }

    #[inline]
    pub fn contains_any<R: RangeBounds<PageIdx>>(&self, pages: &R) -> bool {
        let r = (
            pages.start_bound().map(|start| start.to_u32()),
            pages.end_bound().map(|end| end.to_u32()),
        );
        self.splinter.contains_any(r)
    }

    /// Truncates the `PageSet` to the specified number of pages.
    pub fn truncate(&mut self, page_count: PageCount) {
        if page_count == PageCount::ZERO {
            self.splinter = CowSplinter::Owned(Splinter::EMPTY);
        } else if let Some(last_pageidx) = page_count.last_pageidx()
            && last_pageidx != PageIdx::LAST
        {
            self.remove_page_range(last_pageidx.saturating_next()..);
        }
    }

    pub fn remove_page_range<R: RangeBounds<PageIdx>>(&mut self, pages: R) {
        let r = (
            pages.start_bound().map(|start| start.to_u32()),
            pages.end_bound().map(|end| end.to_u32()),
        );

        self.splinter.remove_range(r);
    }

    /// Returns the intersection between self and rhs while removing the
    /// intersection from self
    pub fn cut(&mut self, rhs: &PageSet) -> PageSet {
        self.splinter.to_mut().cut(&rhs.splinter).into()
    }

    pub fn iter(&self) -> impl Iterator<Item = PageIdx> {
        self.splinter.iter().map(|v| {
            // SAFETY: The PageSet type verifies that `0` is not contained by the
            // Splinter at creation time.
            unsafe { PageIdx::new_unchecked(v) }
        })
    }

    pub fn splinter(&self) -> &CowSplinter<Bytes> {
        &self.splinter
    }

    pub fn splinter_mut(&mut self) -> &CowSplinter<Bytes> {
        &mut self.splinter
    }
}

#[inline]
fn debug_pageset_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("GRAFT_DEBUG_PAGESET").is_some())
}

#[inline]
fn pageset_panic_mode_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var("PAGESET_PANIC")
            .ok()
            .is_some_and(|v| v == "1")
    })
}

#[inline]
fn debug_pageset_log(msg: &str) {
    if debug_pageset_enabled() {
        eprintln!("[graft-debug-pageset] {msg}");
    }
}

impl From<Splinter> for PageSet {
    #[inline]
    fn from(value: Splinter) -> Self {
        Self::new(CowSplinter::Owned(value))
    }
}

impl From<PageSet> for Splinter {
    fn from(value: PageSet) -> Self {
        value.splinter.into_owned()
    }
}

derive_newtype_proxy!(
    newtype (PageSet)
    with empty value (PageSet::EMPTY)
    with proxy type (Bytes) and encoding (bilrost::encoding::General)
    with sample value (PageSet::new(CowSplinter::from_iter(1u32..10)))
    into_proxy(&self) {
        if pageset_panic_mode_enabled() {
            if debug_pageset_enabled() {
                debug_pageset_log("PAGESET_PANIC=1 enabled; using legacy (unoptimized) pageset encoding");
            }
            return self.splinter.encode_to_bytes();
        }

        let mut canonical = self.splinter.clone().into_owned();
        if debug_pageset_enabled() {
            debug_pageset_log(&format!(
                "encode pre-opt card={} first={:?} last={:?} has_zero={}",
                canonical.cardinality(),
                canonical.select(0),
                canonical.last(),
                canonical.contains(0),
            ));
        }
        canonical.optimize();
        let encoded = canonical.encode_to_bytes();
        if debug_pageset_enabled() {
            debug_pageset_log(&format!(
                "encode post-opt card={} first={:?} last={:?} has_zero={} encoded_len={}",
                canonical.cardinality(),
                canonical.select(0),
                canonical.last(),
                canonical.contains(0),
                encoded.len(),
            ));
        }
        encoded
    }
    from_proxy(&mut self, proxy) {
        let proxy_len = proxy.len();
        let decoded = CowSplinter::from_bytes(proxy)
            .map_err(|_| bilrost::DecodeErrorKind::InvalidValue)?;
        if debug_pageset_enabled() {
            debug_pageset_log(&format!(
                "decode proxy_len={} card={} first={:?} last={:?} has_zero={}",
                proxy_len,
                decoded.cardinality(),
                decoded.select(0),
                decoded.last(),
                decoded.contains(0),
            ));
        }
        *self = PageSet::new(decoded);
        Ok(())
    }
);

impl SubAssign<&Self> for PageSet {
    fn sub_assign(&mut self, rhs: &Self) {
        self.splinter.to_mut().sub_assign(&rhs.splinter);
    }
}

impl BitOrAssign<Self> for PageSet {
    fn bitor_assign(&mut self, rhs: Self) {
        self.splinter.to_mut().bitor_assign(rhs.splinter);
    }
}

#[cfg(test)]
mod tests {
    use bilrost::{Message, OwnedMessage};

    use crate::core::{
        LogId, SegmentId,
        commit::{Commit, SegmentIdx},
        lsn::LSN,
    };

    use super::*;

    fn decode_has_zero(pageset: PageSet) -> bool {
        let segment = SegmentIdx::new(SegmentId::random(), pageset);
        let commit = Commit::new(LogId::random(), LSN::new(1), PageCount::new(1))
            .with_segment_idx(Some(segment));
        let encoded = commit.encode_to_bytes();
        let decoded = Commit::decode(encoded).expect("failed to decode Commit");
        decoded
            .segment_idx
            .as_ref()
            .is_some_and(|seg| seg.pageset.splinter().contains(0))
    }

    #[graft_test::test]
    fn pageset_insert_roundtrip_boundary() {
        for n in [7935u32, 7936, 8191, 8192] {
            let mut pageset = PageSet::default();
            for i in 1..=n {
                pageset.insert(PageIdx::try_new(i).expect("invalid PageIdx"));
            }
            assert!(
                !decode_has_zero(pageset),
                "decoded pageset unexpectedly contained 0 for n={n}"
            );
        }
    }
}
