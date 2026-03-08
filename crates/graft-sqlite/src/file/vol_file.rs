use std::{
    borrow::Cow,
    fmt::Debug,
    hash::{DefaultHasher, Hash, Hasher},
    mem,
    sync::Arc,
};

use bytes::BytesMut;
use graft::core::{
    PageIdx, VolumeId,
    page::{PAGESIZE, Page},
    page_count::PageCount,
};
use graft::{
    rt::runtime::Runtime,
    snapshot::Snapshot,
    volume_reader::{VolumeRead, VolumeReadRef, VolumeReader},
    volume_writer::{VolumeWrite, VolumeWriter},
};
use parking_lot::{Mutex, MutexGuard};
use sqlite_plugin::flags::{LockLevel, OpenOpts};

use crate::vfs::ErrCtx;

use super::VfsFile;

// The byte offset of the SQLite file change counter in the database file
const FILE_CHANGE_COUNTER_OFFSET: usize = 24;
const VERSION_VALID_FOR_NUMBER_OFFSET: usize = 92;

enum VolFileState {
    Idle,
    Shared { reader: VolumeReader },
    Reserved { writer: VolumeWriter },
    Committing,
}

impl VolFileState {
    fn name(&self) -> &'static str {
        match self {
            VolFileState::Idle => "Idle",
            VolFileState::Shared { .. } => "Shared",
            VolFileState::Reserved { .. } => "Reserved",
            VolFileState::Committing => "Committing",
        }
    }
}

impl Debug for VolFileState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VolFileState::Idle => f.write_str("Idle"),
            VolFileState::Shared { reader } => {
                f.debug_tuple("Shared").field(reader.snapshot()).finish()
            }
            VolFileState::Reserved { writer } => {
                f.debug_tuple("Reserved").field(writer.snapshot()).finish()
            }
            VolFileState::Committing => f.write_str("Committing"),
        }
    }
}

pub struct VolFile {
    runtime: Runtime,
    pub tag: String,
    pub vid: VolumeId,
    opts: OpenOpts,

    reserved: Arc<Mutex<()>>,
    state: VolFileState,
}

impl Debug for VolFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VolFile")
            .field("tag", &self.tag)
            .field("vid", &self.vid)
            .field("state", &self.state)
            .finish()
    }
}

impl VolFile {
    pub fn new(
        runtime: Runtime,
        tag: String,
        vid: VolumeId,
        opts: OpenOpts,
        reserved: Arc<Mutex<()>>,
    ) -> Self {
        Self {
            runtime,
            tag,
            vid,
            opts,
            reserved,
            state: VolFileState::Idle,
        }
    }

    pub fn snapshot_or_latest(&self) -> Result<Snapshot, ErrCtx> {
        match &self.state {
            VolFileState::Idle => Ok(self.runtime.volume_snapshot(&self.vid)?),
            VolFileState::Shared { reader } => Ok(reader.snapshot().clone()),
            VolFileState::Reserved { writer } => Ok(writer.snapshot().clone()),
            VolFileState::Committing => Err(ErrCtx::InvalidVolumeState),
        }
    }

    pub fn page_count(&self) -> Result<PageCount, ErrCtx> {
        match &self.state {
            VolFileState::Idle => {
                let snapshot = self.runtime.volume_snapshot(&self.vid)?;
                Ok(self.runtime.snapshot_pages(&snapshot)?)
            }
            VolFileState::Shared { reader } => Ok(reader.page_count()),
            VolFileState::Reserved { writer } => Ok(writer.page_count()),
            VolFileState::Committing => Err(ErrCtx::InvalidVolumeState),
        }
    }

    pub fn is_idle(&self) -> bool {
        matches!(self.state, VolFileState::Idle)
    }

    pub fn opts(&self) -> OpenOpts {
        self.opts
    }

    pub fn switch_volume(&mut self, vid: &VolumeId) -> Result<(), ErrCtx> {
        self.runtime.tag_replace(&self.tag, vid.clone())?;
        self.vid = vid.clone();
        Ok(())
    }

    pub fn reader(&self) -> Result<VolumeReadRef<'_>, ErrCtx> {
        match &self.state {
            VolFileState::Idle => Ok(VolumeReadRef::Reader(Cow::Owned(
                self.runtime.volume_reader(self.vid.clone())?,
            ))),
            VolFileState::Shared { reader, .. } => Ok(VolumeReadRef::Reader(Cow::Borrowed(reader))),
            VolFileState::Reserved { writer, .. } => Ok(VolumeReadRef::Writer(writer)),
            VolFileState::Committing => Err(ErrCtx::InvalidVolumeState),
        }
    }
}

impl VfsFile for VolFile {
    fn readonly(&self) -> bool {
        false
    }

    fn in_memory(&self) -> bool {
        false
    }

    fn lock(&mut self, level: LockLevel) -> Result<(), ErrCtx> {
        match level {
            LockLevel::Unlocked => {
                // SQLite should never request an Unlocked lock
                unreachable!("bug: invalid request lock(Unlocked)");
            }
            LockLevel::Shared => {
                if let VolFileState::Idle = self.state {
                    // Transition Idle -> Shared
                    let reader = self.runtime.volume_reader(self.vid.clone())?;
                    self.state = VolFileState::Shared { reader };
                } else {
                    tracing::error!("invalid lock request Shared in state {}", self.state.name());
                    return Err(ErrCtx::InvalidLockTransition);
                }
            }
            LockLevel::Reserved => {
                if let VolFileState::Shared { ref reader } = self.state {
                    // Transition Shared -> Reserved

                    // Ensure that this VolFile is not readonly
                    if self.opts.mode().is_readonly() {
                        tracing::error!(
                            "invalid lock request: Shared -> Reserved: file is read-only"
                        );
                        return Err(ErrCtx::InvalidLockTransition);
                    }

                    // try to acquire the reserved lock or fail if another thread has it
                    let Some(reserved) = self.reserved.try_lock() else {
                        return Err(ErrCtx::Busy);
                    };

                    // check to see if the snapshot is latest. if it
                    // has changed we can immediately reject the lock upgrade
                    if !self
                        .runtime
                        .snapshot_is_latest(&self.vid, reader.snapshot())?
                    {
                        tracing::trace!("unable to lock: Shared -> Reserved: snapshot changed");
                        return Err(ErrCtx::BusySnapshot);
                    }

                    // convert the reader into a writer
                    self.state = VolFileState::Reserved {
                        writer: VolumeWriter::from(reader.clone()),
                    };

                    // Explicitly leak the reserved lock
                    // SAFETY: we depend on SQLite to release the lock when it's done
                    MutexGuard::leak(reserved);
                } else {
                    tracing::error!(
                        "invalid lock request Reserved in state {}",
                        self.state.name()
                    );
                    return Err(ErrCtx::InvalidLockTransition);
                }
            }
            LockLevel::Pending | LockLevel::Exclusive => {
                // SQLite should only request these transitions while we are in the Reserved state
                assert!(
                    matches!(self.state, VolFileState::Reserved { .. }),
                    "bug: invalid lock request {:?} in state {}",
                    level,
                    self.state.name()
                );
            }
        }

        Ok(())
    }

    fn unlock(&mut self, level: LockLevel) -> Result<(), ErrCtx> {
        match level {
            LockLevel::Unlocked => match self.state {
                VolFileState::Idle | VolFileState::Shared { .. } | VolFileState::Committing => {
                    self.state = VolFileState::Idle;
                }
                VolFileState::Reserved { .. } => {
                    tracing::error!("invalid unlock request Unlocked in state Reserved");
                    return Err(ErrCtx::InvalidLockTransition);
                }
            },
            LockLevel::Shared => {
                if let VolFileState::Reserved { writer } =
                    mem::replace(&mut self.state, VolFileState::Committing)
                {
                    // Transition Reserved -> Shared through the Committing state
                    // If we fail the commit, SQLite will subsequently issue an
                    // Unlocked request after handling the error

                    // Commit the writer, downgrading to a reader
                    let reader = writer.commit()?;
                    self.state = VolFileState::Shared { reader };

                    // release the reserved lock
                    // between threads while holding the lock
                    // TODO: find a way to assert that this thread actually owns the lock
                    assert!(self.reserved.is_locked(), "reserved lock must be locked");
                    // SAFETY: we are in the Reserved state, thus we are holding the lock
                    // SAFETY: we depend on the connection not being passed
                    unsafe { self.reserved.force_unlock() };
                } else {
                    tracing::error!(
                        "invalid unlock request Shared in state {}",
                        self.state.name()
                    );
                    return Err(ErrCtx::InvalidLockTransition);
                }
            }
            LockLevel::Reserved | LockLevel::Pending | LockLevel::Exclusive => {
                // SQLite should only request these transitions using the lock method
                unreachable!(
                    "bug: invalid unlock request {:?} in state {}",
                    level,
                    self.state.name()
                );
            }
        }

        Ok(())
    }

    fn check_reserved_lock(&mut self) -> Result<bool, ErrCtx> {
        Ok(self.reserved.is_locked())
    }

    fn file_size(&mut self) -> Result<usize, ErrCtx> {
        Ok(PAGESIZE.as_usize() * self.page_count()?.to_usize())
    }

    fn read(&mut self, offset: usize, data: &mut [u8]) -> Result<usize, ErrCtx> {
        // SQLite can issue reads spanning multiple pages. Split into per-page chunks.
        let mut read = 0usize;
        while read < data.len() {
            let abs_offset = offset + read;
            let pageidx: PageIdx = ((abs_offset / PAGESIZE.as_usize()) + 1)
                .try_into()
                .expect("offset out of volume range");
            let local_offset = abs_offset % PAGESIZE;
            let chunk_len = (PAGESIZE - local_offset).as_usize().min(data.len() - read);

            let page = match &mut self.state {
                VolFileState::Idle => {
                    // sqlite sometimes reads the database header without holding a
                    // lock, in this case we are expected to read from the latest
                    // snapshot
                    let reader = self.runtime.volume_reader(self.vid.clone())?;
                    reader.read_page(pageidx)?
                }
                VolFileState::Shared { reader } => reader.read_page(pageidx)?,
                VolFileState::Reserved { writer } => writer.read_page(pageidx)?,
                VolFileState::Committing => return Err(ErrCtx::InvalidVolumeState),
            };

            let src_range = local_offset.as_usize()..(local_offset + chunk_len).as_usize();
            let dst_range = read..read + chunk_len;
            data[dst_range].copy_from_slice(&page[src_range]);
            read += chunk_len;
        }

        // check to see if SQLite is reading the file change counter, and if so,
        // overwrite it with a counter derived from the current snapshot
        let first_page_idx: PageIdx = ((offset / PAGESIZE.as_usize()) + 1)
            .try_into()
            .expect("offset out of volume range");
        let first_local_offset = offset % PAGESIZE;
        if first_page_idx == PageIdx::FIRST
            && first_local_offset <= FILE_CHANGE_COUNTER_OFFSET
            && first_local_offset + data.len() >= FILE_CHANGE_COUNTER_OFFSET + 4
        {
            // find the location of the file change counter within the out buffer
            let fcc_offset = FILE_CHANGE_COUNTER_OFFSET - first_local_offset.as_usize();

            // compute the file change counter by hashing the snapshot.
            // IMPORTANT: we use DefaultHasher which has a fixed seed/secret of
            // 0 to ensure that the same snapshot gives the same result
            let snapshot = self.snapshot_or_latest()?;
            let mut hasher = DefaultHasher::new();
            snapshot.hash(&mut hasher);
            let hash = hasher.finish();
            let change_counter = &hash.to_be_bytes()[..4];

            // write the latest change counter to the buffer
            data[fcc_offset..fcc_offset + 4].copy_from_slice(change_counter);
        }

        Ok(data.len())
    }

    fn truncate(&mut self, size: usize) -> Result<(), ErrCtx> {
        let VolFileState::Reserved { writer, .. } = &mut self.state else {
            tracing::error!("must hold reserved lock to truncate");
            return Err(ErrCtx::InvalidVolumeState);
        };

        assert_eq!(
            size % PAGESIZE.as_usize(),
            0,
            "size must be an even multiple of {PAGESIZE}"
        );

        let pages: PageCount = (size / PAGESIZE.as_usize())
            .try_into()
            .expect("size too large");

        writer.soft_truncate(pages)?;
        Ok(())
    }

    fn write(&mut self, offset: usize, data: &[u8]) -> Result<usize, ErrCtx> {
        let VolFileState::Reserved { writer, .. } = &mut self.state else {
            tracing::error!("must hold reserved lock to write");
            return Err(ErrCtx::InvalidVolumeState);
        };

        // SQLite can issue writes spanning multiple pages. Split into per-page chunks.
        let mut written = 0usize;
        while written < data.len() {
            let abs_offset = offset + written;
            let page_idx: PageIdx = ((abs_offset / PAGESIZE.as_usize()) + 1)
                .try_into()
                .expect("offset out of volume range");
            let local_offset = abs_offset % PAGESIZE;
            let chunk_len = (PAGESIZE - local_offset)
                .as_usize()
                .min(data.len() - written);
            let chunk = &data[written..written + chunk_len];

            // If this is a full write to page 1 and only the header counters changed,
            // we can safely ignore it.
            if page_idx == PageIdx::FIRST && chunk_len == PAGESIZE && local_offset == 0 {
                let existing: Page = writer.read_page(page_idx)?;

                debug_assert_eq!(chunk.len(), existing.len(), "page size mismatch");

                let fcc = FILE_CHANGE_COUNTER_OFFSET..FILE_CHANGE_COUNTER_OFFSET + 4;
                let vvf = VERSION_VALID_FOR_NUMBER_OFFSET..VERSION_VALID_FOR_NUMBER_OFFSET + 4;

                let unchanged = chunk[..fcc.start] == existing[..fcc.start]
                    && chunk[fcc.end..vvf.start] == existing[fcc.end..vvf.start]
                    && chunk[vvf.end..] == existing[vvf.end..];

                if unchanged {
                    tracing::trace!(
                        "ignoring write to header page, as only file change counter and version valid for number changed"
                    );
                    written += chunk_len;
                    continue;
                }
            }

            let page = if chunk_len == PAGESIZE {
                Page::try_from(chunk).expect("chunk is a full page")
            } else {
                let mut page: BytesMut = writer.read_page(page_idx)?.into();
                let range = local_offset.as_usize()..(local_offset + chunk_len).as_usize();
                page[range].copy_from_slice(chunk);
                page.try_into().expect("we did not change the page size")
            };

            writer.write_page(page_idx, page)?;
            written += chunk_len;
        }

        Ok(data.len())
    }
}
