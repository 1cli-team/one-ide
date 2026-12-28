// Build the upstream MCP with both backends. Keep model weights out of the app.
import { execFileSync as run } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { releaseEnv } from "./release-env.mjs";
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const commit = "29191305913460cf2e7f6065b5276ba7e8cf8e70";
const dir = ".one/memoryh-" + commit;
const archive = dir + ".tgz";
const opts = { stdio: "inherit" };
const patch = readFileSync("scripts/memoryh-windows.patch", "utf8").replaceAll("\r\n", "\n");
const revision = commit + ":" + createHash("sha256").update(patch).digest("hex");
if (!existsSync(dir + "/.ready") || readFileSync(dir + "/.ready", "utf8") !== revision) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(archive))
    run(
      "curl",
      [
        "-fsSL",
        "--retry",
        "3",
        "https://codeload.github.com/dumboai-studio/MemoryH/tar.gz/" + commit,
        "-o",
        archive,
      ],
      opts,
    );
  if (
    createHash("sha256").update(readFileSync(archive)).digest("hex") !==
    "5896bff8d27b83ae7ffc9833c19c27c65f4111cbe035aca293ce36ee79943d0b"
  ) {
    rmSync(archive);
    throw Error("MemoryH source checksum mismatch");
  }
  run("tar", ["xzf", archive, "--strip-components", "1", "-C", dir], opts);
  run("git", ["apply", "--directory=" + dir, "-"], { input: patch });
  writeFileSync(dir + "/.ready", revision);
}
const migration = readFileSync("scripts/memoryh-migrate.rs", "utf8");
const example = dir + "/examples/one_migrate.rs";
if (!existsSync(example) || readFileSync(example, "utf8") !== migration)
  writeFileSync(example, migration);
run(
  "cargo",
  [
    "build",
    "--release",
    "--locked",
    "--features",
    "mcp,engine",
    "--bin",
    "memoryh-mcp",
    "--example",
    "one_migrate",
  ],
  { ...opts, cwd: dir, env: releaseEnv() },
);
const bin = "services/server/bin";
mkdirSync(bin, { recursive: true });
const ext = process.platform === "win32" ? ".exe" : "";
cpSync(dir + "/target/release/memoryh-mcp" + ext, bin + "/memoryh-mcp" + ext);
cpSync(dir + "/target/release/examples/one_migrate" + ext, bin + "/memoryh-migrate" + ext);
if (process.argv.includes("--core") || process.platform !== "darwin") process.exit(0);
const llama = dir + "/llama";
if (!existsSync(llama + "/.ready")) {
  const file = ".one/llama-b12779.tar.gz";
  if (!existsSync(file))
    run(
      "curl",
      [
        "-fsSL",
        "--retry",
        "3",
        "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/b12779",
        "-o",
        file,
      ],
      opts,
    );
  if (
    createHash("sha256").update(readFileSync(file)).digest("hex") !==
    "5f211185da2b0588b5422f79c8d6c1c934f68932acdda569efde5edc5a8fb5b5"
  ) {
    rmSync(file);
    throw Error("llama.cpp source checksum mismatch");
  }
  mkdirSync(llama, { recursive: true });
  run("tar", ["xzf", file, "--strip-components", "1", "-C", llama], opts);
  run("patch", ["-p1", "-i", "../native/ggml/llama-b12779.patch"], { ...opts, cwd: llama });
  cpSync(dir + "/native/ggml/memoryh-ggml.cpp", llama + "/memoryh-ggml.cpp");
  writeFileSync(
    llama + "/CMakeLists.txt",
    "\nadd_executable(memoryh-ggml memoryh-ggml.cpp)\ntarget_link_libraries(memoryh-ggml PRIVATE llama)\n",
    { flag: "a" },
  );
  writeFileSync(llama + "/.ready", commit);
}
const cmake = (...args) =>
  run(
    "uv",
    ["run", "--no-project", "--with", "cmake==4.4.5", "--with", "ninja", "cmake", ...args],
    opts,
  );
const build = dir + "/cpp-build";
cmake(
  "-S",
  llama,
  "-B",
  build,
  "-G",
  "Ninja",
  // uv can recreate its tool environment at a different path between builds.
  "-UCMAKE_MAKE_PROGRAM",
  "-DCMAKE_BUILD_TYPE=Release",
  `-DCMAKE_C_FLAGS=-ffile-prefix-map="${process.cwd()}"=.`,
  `-DCMAKE_CXX_FLAGS=-ffile-prefix-map="${process.cwd()}"=.`,
  "-DBUILD_SHARED_LIBS=OFF",
  "-DGGML_METAL=ON",
  "-DGGML_METAL_EMBED_LIBRARY=ON",
  "-DLLAMA_OPENSSL=OFF",
  "-DLLAMA_BUILD_TESTS=OFF",
  "-DLLAMA_BUILD_EXAMPLES=OFF",
  "-DLLAMA_BUILD_APP=OFF",
  "-DLLAMA_BUILD_UI=OFF",
);
cmake("--build", build, "--target", "memoryh-ggml", "llama-server", "--parallel", "6");
for (const name of ["memoryh-ggml", "llama-server"])
  cpSync(build + "/bin/" + name, bin + "/" + name);
