use std::{borrow::Cow, collections::HashMap, fmt::Debug, sync::Arc};

use graft::{GraftErr, LogicalErr, rt::runtime::Runtime};
use parking_lot::Mutex;
use sqlite_plugin::{
    flags::{AccessFlags, CreateMode, LockLevel, OpenKind, OpenMode, OpenOpts},
    vars::{
        self, SQLITE_BUSY, SQLITE_BUSY_SNAPSHOT, SQLITE_CANTOPEN, SQLITE_INTERNAL, SQLITE_IOERR,
        SQLITE_NOTFOUND,
    },
    vfs::{Pragma, PragmaErr, SqliteErr, UriParams, Vfs, VfsResult},
};
use thiserror::Error;

use crate::{
    file::{FileHandle, VfsFile, mem_file::MemFile, vol_file::VolFile},
    pragma::GraftPragma,
};

#[derive(Debug, Error)]
pub enum ErrCtx {
    #[error("Graft error: {0}")]
    Graft(#[from] GraftErr),

    #[error("Unknown Pragma")]
    UnknownPragma,

    #[error("Pragma error: {0}")]
    PragmaErr(Cow<'static, str>),

    #[error("Tag not found")]
    TagNotFound,

    #[error("Graft token is required")]
    TokenRequired,

    #[error("Graft token not found")]
    TokenNotFound,

    #[error("Transaction is busy")]
    Busy,

    #[error("The transaction snapshot is no longer current")]
    BusySnapshot,

    #[error("Invalid lock transition")]
    InvalidLockTransition,

    #[error("Invalid volume state")]
    InvalidVolumeState,

    #[error(transparent)]
    IoErr(#[from] std::io::Error),

    #[error(transparent)]
    FmtErr(#[from] std::fmt::Error),
}

impl ErrCtx {
    #[inline]
    fn wrap<T>(cb: impl FnOnce() -> Result<T, ErrCtx>) -> VfsResult<T> {
        match cb() {
            Ok(t) => Ok(t),
            Err(err) => Err(err.sqlite_err()),
        }
    }

    fn sqlite_err(&self) -> SqliteErr {
        match self {
            ErrCtx::UnknownPragma => SQLITE_NOTFOUND,
            ErrCtx::TagNotFound => SQLITE_CANTOPEN,
            ErrCtx::TokenRequired => SQLITE_CANTOPEN,
            ErrCtx::TokenNotFound => SQLITE_CANTOPEN,
            ErrCtx::Busy => SQLITE_BUSY,
            ErrCtx::BusySnapshot => SQLITE_BUSY_SNAPSHOT,
            ErrCtx::Graft(err) => Self::map_graft_err(err),
            _ => SQLITE_INTERNAL,
        }
    }

    fn map_graft_err(err: &GraftErr) -> SqliteErr {
        match err {
            GraftErr::Storage(_) => SQLITE_IOERR,
            GraftErr::Remote(_) => SQLITE_IOERR,
            GraftErr::Logical(err) => match err {
                LogicalErr::VolumeNotFound(_) => SQLITE_IOERR,
                LogicalErr::VolumeConcurrentWrite(_) => SQLITE_BUSY_SNAPSHOT,
                LogicalErr::VolumeNeedsRecovery(_)
                | LogicalErr::VolumeDiverged(_)
                | LogicalErr::VolumeRemoteMismatch { .. } => SQLITE_INTERNAL,
            },
        }
    }
}

#[derive(Clone, Default)]
pub struct GraftRuntimeRegistry {
    runtimes: Arc<Mutex<HashMap<String, Runtime>>>,
}

impl GraftRuntimeRegistry {
    pub fn insert(&self, token: String, runtime: Runtime) {
        self.runtimes.lock().insert(token, runtime);
    }

    pub fn remove(&self, token: &str) -> Option<Runtime> {
        self.runtimes.lock().remove(token)
    }

    fn get(&self, token: &str) -> Option<Runtime> {
        self.runtimes.lock().get(token).cloned()
    }
}

enum RuntimeMode {
    Single(Runtime),
    TokenRegistry {
        default_runtime: Option<Runtime>,
        registry: GraftRuntimeRegistry,
    },
}

pub struct GraftVfs {
    runtime: RuntimeMode,
    // VolFile locks keyed by tag
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl GraftVfs {
    fn resolve(
        &self,
        path: &str,
        uri: Option<&UriParams<'_>>,
    ) -> Result<(Runtime, String, String), ErrCtx> {
        match &self.runtime {
            RuntimeMode::Single(runtime) => Ok((runtime.clone(), path.to_owned(), path.to_owned())),
            RuntimeMode::TokenRegistry { default_runtime, registry } => {
                let token = uri
                    .map(|uri| uri.get("token").map_err(|_| ErrCtx::TokenRequired))
                    .transpose()?
                    .flatten()
                    .map(Cow::into_owned);

                let Some(token) = token else {
                    let Some(runtime) = default_runtime else {
                        return Err(ErrCtx::TokenRequired);
                    };
                    return Ok((runtime.clone(), path.to_owned(), path.to_owned()));
                };

                let runtime = registry.get(&token).ok_or(ErrCtx::TokenNotFound)?;
                let tag = path.to_owned();
                let lock_key = format!("{token}:{tag}");
                Ok((runtime, tag, lock_key))
            }
        }
    }

    pub fn new_with_token_registry(
        default_runtime: Option<Runtime>,
        registry: GraftRuntimeRegistry,
    ) -> Self {
        Self {
            runtime: RuntimeMode::TokenRegistry { default_runtime, registry },
            locks: Default::default(),
        }
    }

    pub fn new(runtime: Runtime) -> Self {
        Self {
            runtime: RuntimeMode::Single(runtime),
            locks: Default::default(),
        }
    }
}

impl GraftVfs {
    fn open_inner(
        &self,
        path: Option<&str>,
        uri: Option<&UriParams<'_>>,
        opts: OpenOpts,
    ) -> VfsResult<FileHandle> {
        tracing::trace!("open: path={path:?}, opts={opts:?}");
        ErrCtx::wrap(move || {
            // we only open a Volume for main database files
            if opts.kind() == OpenKind::MainDb
                && let Some(tag) = path
            {
                let (runtime, tag, lock_key) = self.resolve(tag, uri)?;
                let can_create = matches!(
                    opts.mode(),
                    OpenMode::ReadWrite {
                        create: CreateMode::Create | CreateMode::MustCreate
                    }
                );

                let vid = if can_create {
                    // create the volume if needed
                    if let Some(vid) = runtime.tag_get(&tag)? {
                        vid
                    } else {
                        let volume = runtime.volume_open(None, None, None)?;
                        runtime.tag_replace(&tag, volume.vid.clone())?;
                        volume.vid
                    }
                } else {
                    // just get the existing volume
                    runtime.tag_get(&tag)?.ok_or(ErrCtx::TagNotFound)?
                };

                // get or create a reserved lock for this Volume
                let reserved_lock = self
                    .locks
                    .lock()
                    .entry(lock_key.clone())
                    .or_default()
                    .clone();

                return Ok(VolFile::new_with_lock_key(
                    runtime,
                    tag,
                    lock_key,
                    vid,
                    opts,
                    reserved_lock,
                )
                .into());
            }

            // all other files use in-memory storage
            Ok(MemFile::default().into())
        })
    }
}

impl Vfs for GraftVfs {
    type Handle = FileHandle;

    fn device_characteristics(&self, _handle: &mut Self::Handle) -> VfsResult<i32> {
        Ok(
            // writes up to a single page are atomic
            vars::SQLITE_IOCAP_ATOMIC512 |
            vars::SQLITE_IOCAP_ATOMIC1K |
            vars::SQLITE_IOCAP_ATOMIC2K |
            vars::SQLITE_IOCAP_ATOMIC4K |
            // after reboot following a crash or power loss, the only bytes in a file that were written
            // at the application level might have changed and that adjacent bytes, even bytes within
            // the same sector are guaranteed to be unchanged
            vars::SQLITE_IOCAP_POWERSAFE_OVERWRITE |
            // when data is appended to a file, the data is appended first then the size of the file is
            // extended, never the other way around
            vars::SQLITE_IOCAP_SAFE_APPEND |
            // information is written to disk in the same order as calls to xWrite()
            vars::SQLITE_IOCAP_SEQUENTIAL,
        )
    }

    fn access_uri(&self, path: &str, uri: UriParams<'_>, flags: AccessFlags) -> VfsResult<bool> {
        tracing::trace!("access: path={path:?}; flags={flags:?}");
        ErrCtx::wrap(move || {
            let (runtime, tag, _) = self.resolve(path, Some(&uri))?;
            Ok(runtime.tag_exists(&tag)?)
        })
    }

    fn access(&self, path: &str, flags: AccessFlags) -> VfsResult<bool> {
        tracing::trace!("access: path={path:?}; flags={flags:?}");
        ErrCtx::wrap(move || {
            let (runtime, tag, _) = self.resolve(path, None)?;
            Ok(runtime.tag_exists(&tag)?)
        })
    }

    fn open(&self, path: Option<&str>, opts: OpenOpts) -> VfsResult<Self::Handle> {
        self.open_inner(path, None, opts)
    }

    fn open_uri(
        &self,
        path: Option<&str>,
        uri: UriParams<'_>,
        opts: OpenOpts,
    ) -> VfsResult<Self::Handle> {
        self.open_inner(path, Some(&uri), opts)
    }

    fn delete(&self, path: &str) -> VfsResult<()> {
        // nothing to do, SQLite only calls xDelete on secondary
        // files, which in this VFS are in-memory and delete on close
        tracing::trace!("delete: path={path:?}");
        Ok(())
    }

    fn close(&self, handle: Self::Handle) -> VfsResult<()> {
        tracing::trace!("close: file={handle:?}");
        ErrCtx::wrap(move || {
            match handle {
                FileHandle::MemFile(_) => Ok(()),
                FileHandle::VolFile(vol_file) => {
                    if vol_file.opts().delete_on_close() {
                        // TODO: delete volume on close if requested
                        // TODO: do we want to actually delete volumes? or mark them for deletion?
                    }

                    // retrieve a reference to the reserved lock for the volume
                    let mut locks = self.locks.lock();
                    let reserved_lock = locks
                        .get(&vol_file.lock_key)
                        .expect("reserved lock missing from lock manager");

                    // clean up the lock if this was the last reference
                    // SAFETY: we are holding a lock on the lock manager,
                    // preventing any concurrent opens from incrementing the
                    // reference count
                    if Arc::strong_count(reserved_lock) == 1 {
                        locks.remove(&vol_file.lock_key);
                    }

                    Ok(())
                }
            }
        })
    }

    fn pragma(
        &self,
        handle: &mut Self::Handle,
        pragma: Pragma<'_>,
    ) -> Result<Option<String>, PragmaErr> {
        tracing::trace!("pragma: file={handle:?}, pragma={pragma:?}");
        if let FileHandle::VolFile(file) = handle {
            let runtime = file.runtime().clone();
            match GraftPragma::try_from(&pragma)?.eval(&runtime, file) {
                Ok(val) => Ok(val),
                Err(err) => Err(PragmaErr::Fail(err.sqlite_err(), Some(format!("{err}")))),
            }
        } else {
            Err(PragmaErr::NotFound)
        }
    }

    fn lock(&self, handle: &mut Self::Handle, level: LockLevel) -> VfsResult<()> {
        tracing::trace!("lock: file={handle:?}, level={level:?}");
        ErrCtx::wrap(move || handle.lock(level))
    }

    fn unlock(&self, handle: &mut Self::Handle, level: LockLevel) -> VfsResult<()> {
        tracing::trace!("unlock: file={handle:?}, level={level:?}");
        ErrCtx::wrap(move || handle.unlock(level))
    }

    fn check_reserved_lock(&self, handle: &mut Self::Handle) -> VfsResult<bool> {
        tracing::trace!("check_reserved_lock: file={handle:?}");
        ErrCtx::wrap(move || handle.check_reserved_lock())
    }

    fn file_size(&self, handle: &mut Self::Handle) -> VfsResult<usize> {
        tracing::trace!("file_size: handle={handle:?}");
        ErrCtx::wrap(move || handle.file_size())
    }

    fn truncate(&self, handle: &mut Self::Handle, size: usize) -> VfsResult<()> {
        tracing::trace!("truncate: handle={handle:?}, size={size}");
        ErrCtx::wrap(move || handle.truncate(size))
    }

    fn write(&self, handle: &mut Self::Handle, offset: usize, data: &[u8]) -> VfsResult<usize> {
        tracing::trace!(
            "write: handle={handle:?}, offset={offset}, len={}",
            data.len()
        );
        ErrCtx::wrap(move || handle.write(offset, data))
    }

    fn read(&self, handle: &mut Self::Handle, offset: usize, data: &mut [u8]) -> VfsResult<usize> {
        tracing::trace!(
            "read: handle={handle:?}, offset={offset}, len={}",
            data.len()
        );
        ErrCtx::wrap(move || handle.read(offset, data))
    }
}
