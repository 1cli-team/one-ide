import { execFileSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function sourceRevision() {
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: import.meta.dirname,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return /^[a-f0-9]{40,64}$/.test(head) ? head.slice(0, 10) : "";
	} catch {
		// Source archives can still show the installed app's name and version.
		return "";
	}
}

export default defineConfig({
	plugins: [react()],
	define: { __SOURCE_REVISION__: JSON.stringify(sourceRevision()) },
	resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
