use std::{env, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=../../../services/server/cmd");
    println!("cargo:rerun-if-changed=../../../services/server/go.mod");
    println!("cargo:rerun-if-changed=../../../services/server/go.sum");
    for file in [
        "sidecars.mjs",
        "one-cli.mjs",
        "one-cli.json",
        "memoryh.mjs",
        "memoryh-windows.patch",
        "memoryh-migrate.rs",
        "release-env.mjs",
    ] {
        println!("cargo:rerun-if-changed=../../../scripts/{file}");
    }
    // Node closes Cargo's jobserver descriptors before launching the MemoryH build.
    assert!(Command::new("node")
        .env_remove("CARGO_MAKEFLAGS")
        .arg("../../../scripts/sidecars.mjs")
        .arg(env::var("TARGET").unwrap())
        .status()
        .expect("Desktop sidecars")
        .success());
    tauri_build::build()
}
