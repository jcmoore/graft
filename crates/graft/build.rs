use std::{env, fs, path::PathBuf};

const DEFAULT_PAGESIZE_KB: u64 = 4;
const ALLOWED_PAGESIZES_KB: [u64; 5] = [4, 8, 16, 32, 64];

fn parse_pagesize_kb(value: &str) -> Result<u64, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("must not be empty".to_owned());
    }

    let parsed = trimmed
        .parse::<u64>()
        .map_err(|err| format!("must be an integer: {err}"))?;

    if !ALLOWED_PAGESIZES_KB.contains(&parsed) {
        return Err(format!(
            "must be one of: {}",
            ALLOWED_PAGESIZES_KB
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    Ok(parsed)
}

fn main() {
    println!("cargo:rerun-if-env-changed=GRAFT_PAGESIZE_KB");

    let pagesize_kb = match env::var("GRAFT_PAGESIZE_KB") {
        Ok(raw) => parse_pagesize_kb(&raw).unwrap_or_else(|reason| {
            panic!("invalid GRAFT_PAGESIZE_KB='{raw}': {reason}");
        }),
        Err(_) => DEFAULT_PAGESIZE_KB,
    };

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR must be set"));
    let out_file = out_dir.join("graft_pagesize_kb.rs");
    fs::write(&out_file, format!("{pagesize_kb}u64\n")).expect("write generated pagesize file");

    println!("cargo:rustc-env=GRAFT_PAGESIZE_KB_EFFECTIVE={pagesize_kb}");
    println!("cargo:warning=Building graft with page size {pagesize_kb}KiB");
}
