import { getCurrentWindow } from "@tauri-apps/api/window";
import { useState } from "react";
import { tr } from "../i18n";

const themes = { system: "跟随系统", light: "浅色", dark: "深色" } as const;
type Theme = keyof typeof themes;
const saved = localStorage.getItem("appearance");
let current: Theme = saved === "dark" || saved === "light" ? saved : "system";

function apply(value: Theme) {
	current = value;
	if (value === "system") delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = value;
	if ("__TAURI_INTERNALS__" in window) {
		void getCurrentWindow()
			.setTheme(value === "system" ? null : value)
			.catch(() => {
				/* The web view still follows the selected palette. */
			});
	}
}

export function initAppearance() {
	if (current !== "system") apply(current);
}

export function Appearance() {
	const [theme, set] = useState(current);
	return (
		<div className="languages" role="group" aria-label={tr("外观")}>
			{(Object.keys(themes) as Theme[]).map((value) => (
				<button
					key={value}
					aria-pressed={theme === value}
					onClick={() => {
						localStorage.setItem("appearance", value);
						apply(value);
						set(value);
					}}
				>
					{tr(themes[value])}
				</button>
			))}
		</div>
	);
}
