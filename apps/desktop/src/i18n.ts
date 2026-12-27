import { useSyncExternalStore } from "react";
import english from "../../../shared/en.json";

type Language = "zh-CN" | "en";
type Message = keyof typeof english.messages;
const saved = localStorage.getItem("language");
export let language: Language =
	saved === "en" || saved === "zh-CN"
		? saved
		: navigator.language.startsWith("zh")
			? "zh-CN"
			: "en";
document.documentElement.lang = language;

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useLanguage() {
	return useSyncExternalStore(subscribe, () => language);
}

export function setLanguage(next: Language) {
	localStorage.setItem("language", next);
	language = next;
	document.documentElement.lang = next;
	for (const listener of listeners) listener();
}

export function tr(key: Message, ...args: (string | number)[]) {
	const template = language === "en" ? english.messages[key] : key;
	let i = 0;
	return template.replace(/%@/g, () => String(args[i++]));
}

function escapeRegExp(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Only match known server errors. Keep external diagnostics intact.
const patterns = Object.entries(english.errors).map(([key, format]) => ({
	pattern: new RegExp("^" + escapeRegExp(key).replaceAll("%@", "(.+?)") + "$", "s"),
	format,
	nested: key.endsWith("：%@"),
}));

export function errorText(message: string): string {
	if (language !== "en") return message;
	if (Object.hasOwn(english.messages, message)) return english.messages[message as Message];
	for (const { format, nested, pattern } of patterns) {
		const match = pattern.exec(message);
		if (match) {
			const args = match.slice(1);
			if (nested) args[args.length - 1] = errorText(args[args.length - 1]);
			let i = 0;
			return format.replace(/%@/g, () => args[i++]);
		}
	}
	return message;
}
