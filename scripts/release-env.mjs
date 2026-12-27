import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

// Keep the builder's Cargo registry and source paths out of panic messages.
export function releaseEnv() {
  const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  const flags =
    process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS?.trim().replace(/\s+/g, "\x1f");
  const remaps = [`--remap-path-prefix=${homedir()}=~`, `--remap-path-prefix=${root}=.`];
  const args = flags ? flags.split("\x1f") : [];
  for (const flag of remaps) if (!args.includes(flag)) args.push(flag);
  return { ...process.env, CARGO_ENCODED_RUSTFLAGS: args.join("\x1f") };
}
