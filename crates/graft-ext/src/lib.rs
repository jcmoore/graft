use std::{
    borrow::Cow,
    ffi::{CString, c_char, c_void},
    fmt::Display,
    fs::OpenOptions,
    mem,
    num::NonZero,
    os::raw::c_int,
    path::{Path, PathBuf},
    slice,
    sync::{
        Arc, Mutex, Once, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
};

use config::{Config, FileFormat};
use graft::{
    remote::RemoteConfig,
    setup::{GraftConfig, setup_graft},
};
use graft_sqlite::vfs::{GraftRuntimeRegistry, GraftVfs};
use graft_tracing::{SubscriberInitExt, TracingConsumer, setup_tracing_with_writer};
use serde::Deserialize;
use sqlite_plugin::{
    logger::{SqliteLogLevel, SqliteLogger},
    vars,
    vfs::{RegisterOpts, SqliteErr},
};

static SQLITE_API: AtomicUsize = AtomicUsize::new(0);
static TRACING_INIT: Once = Once::new();
static GRAFT_REGISTRY: OnceLock<GraftRuntimeRegistry> = OnceLock::new();

#[cfg(feature = "dynamic")]
type SqliteDb = c_void;
#[cfg(feature = "dynamic")]
type SqliteContext = c_void;
#[cfg(feature = "dynamic")]
type SqliteValue = c_void;

#[cfg(feature = "dynamic")]
type SqliteCreateFunction = unsafe extern "C" fn(
    *mut SqliteDb,
    *const c_char,
    c_int,
    c_int,
    *mut c_void,
    Option<unsafe extern "C" fn(*mut SqliteContext, c_int, *mut *mut SqliteValue)>,
    Option<unsafe extern "C" fn(*mut SqliteContext, c_int, *mut *mut SqliteValue)>,
    Option<unsafe extern "C" fn(*mut SqliteContext)>,
    Option<unsafe extern "C" fn(*mut c_void)>,
) -> c_int;
#[cfg(feature = "dynamic")]
type SqliteValueText = unsafe extern "C" fn(*mut SqliteValue) -> *const u8;
#[cfg(feature = "dynamic")]
type SqliteValueBytes = unsafe extern "C" fn(*mut SqliteValue) -> c_int;
#[cfg(feature = "dynamic")]
type SqliteResultError = unsafe extern "C" fn(*mut SqliteContext, *const c_char, c_int);
#[cfg(feature = "dynamic")]
type SqliteResultNull = unsafe extern "C" fn(*mut SqliteContext);

fn default_data_dir() -> PathBuf {
    platform_dirs::AppDirs::new(Some("graft"), true)
        .expect("must specify explicit data_dir on this platform")
        .data_dir
}

#[derive(Debug, Deserialize)]
pub struct ExtensionConfig {
    remote: RemoteConfig,

    #[serde(default = "default_data_dir")]
    data_dir: PathBuf,

    log_file: Option<PathBuf>,

    #[serde(default = "bool::default")]
    make_default: bool,

    /// if set, specifies the autosync interval in seconds
    #[serde(default = "Option::default")]
    autosync: Option<NonZero<u64>>,
}

impl ExtensionConfig {
    pub fn graft_config(&self) -> GraftConfig {
        GraftConfig {
            remote: self.remote.clone(),
            data_dir: self.data_dir.clone(),
            autosync: self.autosync,
        }
    }
}

fn setup_tracing_once(logger: SqliteLogger, log_file: Option<&Path>) {
    TRACING_INIT.call_once(|| {
        if let Some(path) = log_file {
            setup_log_file(path);
        } else {
            setup_logger(logger);
        }
    });
}

fn setup_log_file(path: &Path) {
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("failed to open log file");

    setup_tracing_with_writer(TracingConsumer::Tool, Mutex::new(file), None).init();

    tracing::info!("Log file opened");
}

#[allow(dead_code, reason = "msg is unused in static build")]
struct InitErr(SqliteErr, Cow<'static, str>);

impl<T: Display> From<T> for InitErr {
    fn from(err: T) -> Self {
        InitErr(vars::SQLITE_INTERNAL, err.to_string().into())
    }
}

/// Write an error message to the `SQLite` error message pointer if it is not null.
#[cfg(feature = "dynamic")]
fn write_err_msg(
    p_api: *mut sqlite_plugin::sqlite3_api_routines,
    msg: &str,
    out: *mut *const std::ffi::c_char,
) -> Result<(), SqliteErr> {
    if !out.is_null() {
        // SAFETY: p_api must be aligned and valid
        // SAFETY: out is not null
        unsafe {
            let p_api = p_api.as_ref().ok_or(vars::SQLITE_INTERNAL)?;
            let api = sqlite_plugin::vfs::SqliteApi::new_dynamic(p_api)?;
            api.mprintf(msg, out)?;
        }
    }
    Ok(())
}

fn resolve_config() -> Result<ExtensionConfig, InitErr> {
    // a priority ordered list of config paths, the first path found will be used
    let paths = [
        std::env::var("GRAFT_CONFIG").ok().map(|s| s.into()),
        Some("graft.toml".into()),
        platform_dirs::AppDirs::new(Some("graft"), true)
            .map(|app_dirs| app_dirs.config_dir.join("graft.toml")),
    ];

    // find the first path that is Some and resolves to a file
    let path = paths
        .into_iter()
        .flatten()
        .find(|p: &PathBuf| p.is_file())
        .and_then(|p| p.to_str().map(|s| s.to_string()));

    // build the config
    let mut config = Config::builder();

    // add the config file if it exists
    if let Some(path) = path {
        config = config.add_source(config::File::new(&path, FileFormat::Toml).required(true));
    }

    config = config.add_source(
        config::Environment::with_prefix("GRAFT")
            .prefix_separator("_")
            .separator("__")
            .try_parsing(true),
    );

    Ok(config.build()?.try_deserialize()?)
}

#[cfg(feature = "dynamic")]
fn graft_registry() -> GraftRuntimeRegistry {
    GRAFT_REGISTRY
        .get_or_init(GraftRuntimeRegistry::default)
        .clone()
}

#[cfg(feature = "dynamic")]
fn register_graft_vfs(
    default_runtime: Option<graft::rt::runtime::Runtime>,
    opts: RegisterOpts,
) -> Result<SqliteLogger, InitErr> {
    let p_api = SQLITE_API.load(Ordering::SeqCst) as *mut sqlite_plugin::sqlite3_api_routines;
    if p_api.is_null() {
        return Err("Graft extension has not been loaded by SQLite yet".into());
    }

    let vfs = GraftVfs::new_with_token_registry(default_runtime, graft_registry());

    // Safety: `p_api` must be a valid, aligned pointer to a `sqlite3_api_routines` struct
    let result =
        unsafe { sqlite_plugin::vfs::register_dynamic(p_api, c"graft".to_owned(), vfs, opts) };
    // Safety: `p_api` is captured from SQLite's extension initialization and kept
    // for the process lifetime, matching SQLite's extension API pattern.
    result.map_err(|err| InitErr(err, "Failed to register Graft VFS".into()))
}

fn setup_logger(logger: SqliteLogger) {
    #[derive(Clone)]
    struct Writer(Arc<Mutex<SqliteLogger>>);

    impl std::io::Write for Writer {
        #[inline]
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let msg = str::from_utf8(data).map_err(std::io::Error::other)?;
            let logger = self.0.lock().expect("logger mutex poisoned");
            for line in msg.lines() {
                logger.log(SqliteLogLevel::Notice, line);
            }
            Ok(data.len())
        }

        #[inline]
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let writer = Writer(Arc::new(Mutex::new(logger)));
    let make_writer = move || writer.clone();

    setup_tracing_with_writer(TracingConsumer::Tool, make_writer, None).init();
}

#[cfg(feature = "static")]
fn graft_static_init_inner() -> Result<(), InitErr> {
    let config = resolve_config()?;

    // initialize graft
    let runtime = setup_graft(config.graft_config())?;
    let vfs = GraftVfs::new(runtime);
    let opts = RegisterOpts { make_default: config.make_default };

    // Safety: `p_api` must be a valid, aligned pointer to a `sqlite3_api_routines` struct
    let result = sqlite_plugin::vfs::register_static(c"graft".to_owned(), vfs, opts);
    let logger = result.map_err(|err| InitErr(err, "Failed to register Graft VFS".into()))?;

    if let Some(path) = &config.log_file {
        setup_log_file(path);
    } else {
        setup_logger(logger);
    }

    Ok(())
}

#[cfg(feature = "dynamic")]
fn dynamic_init(
    db: *mut c_void,
    p_api: *mut sqlite_plugin::sqlite3_api_routines,
) -> Result<(), InitErr> {
    SQLITE_API.store(p_api as usize, Ordering::SeqCst);
    register_config_function(db, p_api)?;

    let config = resolve_config().ok();
    let default_runtime = config
        .as_ref()
        .map(|config| setup_graft(config.graft_config()))
        .transpose()?;
    let logger = register_graft_vfs(
        default_runtime,
        RegisterOpts {
            make_default: config.as_ref().is_some_and(|config| config.make_default),
        },
    )?;
    setup_tracing_once(
        logger,
        config
            .as_ref()
            .and_then(|config| config.log_file.as_deref()),
    );

    Ok(())
}

#[cfg(feature = "dynamic")]
fn register_config_function(
    db: *mut c_void,
    p_api: *mut sqlite_plugin::sqlite3_api_routines,
) -> Result<(), InitErr> {
    let api = unsafe { p_api.as_ref() }.ok_or(vars::SQLITE_INTERNAL)?;
    let create_function = api.create_function_v2.ok_or(vars::SQLITE_INTERNAL)?;
    let create_function: SqliteCreateFunction = unsafe { mem::transmute(create_function) };
    let flags = vars::SQLITE_UTF8 | vars::SQLITE_DIRECTONLY;
    let rc = unsafe {
        create_function(
            db,
            c"graft_register_config".as_ptr(),
            2,
            flags,
            std::ptr::null_mut(),
            Some(graft_register_config_sql),
            None,
            None,
            None,
        )
    };
    if rc == vars::SQLITE_OK {
        Ok(())
    } else {
        Err(InitErr(
            rc,
            "Failed to register Graft config function".into(),
        ))
    }
}

#[cfg(feature = "dynamic")]
unsafe extern "C" fn graft_register_config_sql(
    ctx: *mut SqliteContext,
    argc: c_int,
    argv: *mut *mut SqliteValue,
) {
    if argc != 2 {
        set_sql_result_error(ctx, "graft_register_config expects 2 arguments");
        return;
    }

    let result = (|| {
        let token = unsafe { sqlite_arg_text(argv, 0)? };
        let config_json = unsafe { sqlite_arg_text_opt(argv, 1)? };
        register_graft_config_inner(token, config_json)
    })();

    if let Err(err) = result {
        set_sql_result_error(ctx, err.1.as_ref());
        return;
    }

    set_sql_result_null(ctx);
}

#[cfg(feature = "dynamic")]
fn register_graft_config_inner(token: &[u8], config_json: Option<&[u8]>) -> Result<(), InitErr> {
    let token = std::str::from_utf8(token)
        .map_err(|_| vars::SQLITE_MISUSE)?
        .to_owned();
    let Some(config_json) = config_json else {
        graft_registry().remove(&token);
        return Ok(());
    };

    let config: GraftConfig = serde_json::from_slice(config_json)?;
    let runtime = setup_graft(config)?;
    graft_registry().insert(token, runtime);
    Ok(())
}

#[cfg(feature = "dynamic")]
unsafe fn sqlite_api<'a>() -> Result<&'a sqlite_plugin::sqlite3_api_routines, SqliteErr> {
    let p_api = SQLITE_API.load(Ordering::SeqCst) as *mut sqlite_plugin::sqlite3_api_routines;
    unsafe { p_api.as_ref() }.ok_or(vars::SQLITE_INTERNAL)
}

#[cfg(feature = "dynamic")]
unsafe fn sqlite_arg_text<'a>(
    argv: *mut *mut SqliteValue,
    idx: usize,
) -> Result<&'a [u8], InitErr> {
    unsafe { sqlite_arg_text_opt(argv, idx)? }.ok_or_else(|| vars::SQLITE_MISUSE.into())
}

#[cfg(feature = "dynamic")]
unsafe fn sqlite_arg_text_opt<'a>(
    argv: *mut *mut SqliteValue,
    idx: usize,
) -> Result<Option<&'a [u8]>, InitErr> {
    let api = unsafe { sqlite_api()? };
    let value_text: SqliteValueText =
        unsafe { mem::transmute(api.value_text.ok_or(vars::SQLITE_INTERNAL)?) };
    let value_bytes: SqliteValueBytes =
        unsafe { mem::transmute(api.value_bytes.ok_or(vars::SQLITE_INTERNAL)?) };
    let value = unsafe { *argv.add(idx) };
    let ptr = unsafe { value_text(value) };
    if ptr.is_null() {
        return Ok(None);
    }
    let len: usize = unsafe { value_bytes(value) }
        .try_into()
        .map_err(|_| vars::SQLITE_MISUSE)?;
    Ok(Some(unsafe { slice::from_raw_parts(ptr, len) }))
}

#[cfg(all(test, feature = "dynamic"))]
mod tests {
    use std::sync::atomic::AtomicU64;

    use super::*;

    static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn unique_token() -> String {
        let id = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("test-token-{id}")
    }

    fn memory_config_json(data_dir: &Path) -> Vec<u8> {
        let config = GraftConfig {
            remote: RemoteConfig::Memory,
            data_dir: data_dir.to_path_buf(),
            autosync: None,
        };
        serde_json::to_vec(&config).unwrap()
    }

    fn expect_ok(result: Result<(), InitErr>) {
        if let Err(err) = result {
            panic!("{}", err.1);
        }
    }

    #[test]
    fn register_graft_config_inner_registers_and_deregisters_token() {
        let token = unique_token();
        graft_registry().remove(&token);

        let temp_dir = tempfile::tempdir().unwrap();
        let config_json = memory_config_json(&temp_dir.path().join("registered"));
        expect_ok(register_graft_config_inner(
            token.as_bytes(),
            Some(&config_json),
        ));
        assert!(graft_registry().remove(&token).is_some());

        let config_json = memory_config_json(&temp_dir.path().join("deregistered"));
        expect_ok(register_graft_config_inner(
            token.as_bytes(),
            Some(&config_json),
        ));
        expect_ok(register_graft_config_inner(token.as_bytes(), None));
        assert!(graft_registry().remove(&token).is_none());
    }
}

#[cfg(feature = "dynamic")]
fn set_sql_result_error(ctx: *mut SqliteContext, msg: &str) {
    if let Ok(api) = unsafe { sqlite_api() }
        && let Some(result_error) = api.result_error
    {
        let result_error: SqliteResultError = unsafe { mem::transmute(result_error) };
        let msg = CString::new(msg).unwrap_or_else(|_| c"Invalid Graft error".to_owned());
        unsafe { result_error(ctx, msg.as_ptr(), -1) };
    }
}

#[cfg(feature = "dynamic")]
fn set_sql_result_null(ctx: *mut SqliteContext) {
    if let Ok(api) = unsafe { sqlite_api() }
        && let Some(result_null) = api.result_null
    {
        let result_null: SqliteResultNull = unsafe { mem::transmute(result_null) };
        unsafe { result_null(ctx) };
    }
}

/// This function is automatically called by `SQLite` upon loading the extension
/// at runtime.
/// # Safety
/// This function must be called by sqlite's extension loading mechanism.
#[cfg(feature = "dynamic")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sqlite3_extension_init(
    db: *mut std::ffi::c_void,
    pz_err_msg: *mut *const std::ffi::c_char,
    p_api: *mut sqlite_plugin::sqlite3_api_routines,
) -> c_int {
    match dynamic_init(db, p_api) {
        Ok(()) => sqlite_plugin::vars::SQLITE_OK_LOAD_PERMANENTLY,
        Err(err) => match write_err_msg(p_api, err.1.as_ref(), pz_err_msg) {
            Ok(()) => err.0,
            Err(e) => e,
        },
    }
}

/// Register the Graft SQLite extension statically.
#[cfg(feature = "static")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn graft_static_init() -> c_int {
    graft_static_init_inner().map_or_else(|err| err.0, |_| 0)
}
