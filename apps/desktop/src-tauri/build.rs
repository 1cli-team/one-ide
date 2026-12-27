use std::{env, fs, process::Command};
fn main() {
    let target = env::var("TARGET").unwrap();
    let ext = env::consts::EXE_SUFFIX;
    fs::create_dir_all("binaries").unwrap();
    let dest = fs::canonicalize("binaries").unwrap();
    println!("cargo:rerun-if-changed=../../../services/server/cmd");
    println!("cargo:rerun-if-changed=../../../services/server/go.mod");
    println!("cargo:rerun-if-changed=../../../services/server/go.sum");
    let out = dest.join(format!("one-ide-server-{target}{ext}"));
    assert!(Command::new("go")
        .current_dir("../../../services/server")
        .env("CGO_ENABLED", "1")
        .arg("build")
        .arg("-trimpath")
        .arg("-o")
        .arg(out)
        .arg("./cmd/server")
        .status()
        .expect("Go toolchain")
        .success());
    let one = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|dir| dir.join(format!("one{ext}")))
        .find(|p| p.is_file())
        .expect("Install One CLI");
    println!("cargo:rerun-if-changed={}", one.display());
    fs::copy(one, dest.join(format!("one-{target}{ext}"))).unwrap();
    for file in ["memoryh.mjs", "memoryh-migrate.rs", "release-env.mjs"] {
        println!("cargo:rerun-if-changed=../../../scripts/{file}");
    }
    let mut memory = Command::new("node");
    memory.arg("../../../scripts/memoryh.mjs");
    let mut workers = vec!["memoryh-mcp", "memoryh-migrate"];
    if cfg!(windows) {
        memory.arg("--core");
    } else {
        workers.extend(["memoryh-ggml", "llama-server"]);
    }
    assert!(memory.status().expect("MemoryH build").success());
    for name in workers {
        fs::copy(
            format!("../../../services/server/bin/{name}{ext}"),
            dest.join(format!("{name}-{target}{ext}")),
        )
        .unwrap();
    }
    tauri_build::build()
}
