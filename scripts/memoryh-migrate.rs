//! Replay the original transactions into a *new* store, preserving both
//! revision numbers and MCP idempotency receipts. See MemoryH examples/reindex.rs.
use memoryh::engine::{EngineModels, MemoryEngine};
use memoryh::migration::{REQUESTS, ReservedKeyMap};
use memoryh::{Error, Mutation, Options, Store};
use std::path::PathBuf;

fn replay(
    source: &Store,
    mut apply: impl FnMut(&[Mutation]) -> memoryh::Result<u64>,
) -> memoryh::Result<()> {
    source.visit_mutations(|revision, batch| {
        if apply(batch)? != revision {
            return Err(Error::Corrupt("MemoryH revision mismatch".into()));
        }
        Ok(())
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let [src, dst] = args.as_slice() else {
        return Err("expected source and new directory".into());
    };
    let first = "0000000000000001.mhl";
    if !src.join(first).exists() && !src.join(".memoryh-archive").join(first).exists() {
        return Err("missing source WAL".into());
    }
    std::fs::create_dir(dst)?;
    let source = Store::open(src, Options::default())?;
    let keys = ReservedKeyMap::plan(&source, None)?;
    if let Some(enc) = std::env::var_os("MEMORYH_ENCODER_DIR") {
        let rank = std::env::var_os("MEMORYH_RERANKER_DIR").ok_or("missing reranker")?;
        let models = EngineModels::load(
            PathBuf::from(enc),
            PathBuf::from(rank),
            "libonnxruntime.dylib",
            2,
        )?
        .with_derived_views(false);
        let target = MemoryEngine::open(dst, Options::default(), models)?;
        replay(&source, |batch| target.apply(batch))?;
    } else {
        let mut target = Store::open(dst, Options::default())?;
        replay(&source, |batch| target.apply(batch))?;
    }
    let req_dir = src.join(REQUESTS);
    if req_dir.join(first).exists() || req_dir.join(".memoryh-archive").join(first).exists() {
        let history = Store::open(&req_dir, Options::default())?;
        let mut target = Store::open(dst.join(REQUESTS), Options::default())?;
        replay(&history, |batch| target.apply(batch))?;
    }
    keys.save(dst)?;
    #[cfg(not(windows))]
    std::fs::File::open(dst)?.sync_all()?;
    Ok(())
}
