import { invoke } from "@tauri-apps/api/core";
import { QueryClient } from "@tanstack/react-query";
import { phone, phoneProjectFile, phoneRequest } from "./phone/bridge";
import { attachmentForm, legacySubmission, type Upload } from "./uploads";

export interface Project {
	id: string;
	name: string;
	path: string;
	total: number;
	active: number;
	resting: number;
	archived: number;
	running?: boolean;
}
export interface Agent {
	name: string;
	version: string;
	installing: boolean;
	loggingIn: boolean;
}
export type ResultStatus = "in_progress" | "at_risk" | "achieved";
interface Revision {
	version: number;
	turn: number;
	updatedAt: number;
	progress: string;
}
export interface KeyResult extends Revision {
	key: string;
	description: string;
	target: string;
	status: ResultStatus;
}
export interface GoalSummary extends Revision {
	decision: string;
	nextFocus: string;
}
export type OkrTarget = { version: number; text: string } & (
	| { kind: "keyResult"; key: string; status: ResultStatus }
	| { kind: "summary"; key: "progress" | "decision" | "nextFocus" }
);
export interface GoalArtifact {
	goal: string;
	path: string;
	title: string;
	summary: string;
	kind: string;
	turn: number;
	created: number;
	updatedAt: number;
}
export interface ProjectFileMeta {
	name: string;
	path: string;
	size: number;
	mime: string;
	kind: string;
	text: boolean;
	modTime: number;
}
export interface Goal {
	okr?: {
		keyResults: KeyResult[];
		summary: GoalSummary | null;
		summaryNeedsReview?: boolean;
		recentFailures?: { count: number; turn: number };
	};
	artifacts?: GoalArtifact[];
	id: string;
	project: string;
	title: string;
	prompt: string;
	agent: string;
	session: string;
	execution: { cwd?: string; options?: Record<string, string> };
	attachments?: Attachment[];
	minutes: number;
	reminder: string;
	next: number;
	created: number;
	status: "active" | "resting" | "archived";
	busy?: boolean;
	error: string;
	approval?: {
		id: string;
		title: string;
		options: { optionId: string; name: string; kind: string }[];
	};
}
export type TurnEventKind = "judgment" | "decision" | "action" | "summary";
export interface TurnEvent {
	id: string;
	goal: string;
	turn: number;
	kind: TurnEventKind;
	text: string;
	created: number;
}
export interface ExecutionTurn {
	id: string;
	goal: string;
	turn: number;
	source: "goal" | "comment" | "reminder";
	status: "in_progress" | "completed" | "failed" | "interrupted";
	created: number;
	callCount: number;
	started: number;
	ended: number | null;
	prompt: string;
	body: string;
	error: string;
	commentId?: string | null;
	events?: TurnEvent[];
}
export interface Attachment {
	id: string;
	name?: string;
	mime: string;
	size: number;
}
export interface WorkspaceFile {
	path: string;
	name: string;
	dir: string;
	folder: boolean;
}
export interface Entry {
	okrTarget?: OkrTarget;
	id: string;
	goal: string;
	body: string;
	author: string;
	created: number;
	turnId?: string;
	quote?: string;
	quoteStart?: number;
	thread?: string;
	delivery?: "queued" | "running" | "sent" | "failed";
	resolved?: number;
	attachments?: Attachment[];
}
export interface State {
	mobile?: {
		pairingRef?: string;
		root: string;
		commands: boolean;
		revision?: string;
		multipart?: boolean;
	};
	projects: Project[];
	project: string;
	goals: Goal[];
	turns: ExecutionTurn[];
	comments: Entry[];
	agents: Agent[];
}
export const client = new QueryClient({
	// The desktop uses loopback and Android uses a native private connection.
	// An offline WebView can still reach either. Never queue a user action
	// for the next time the OS reports internet access.
	defaultOptions: {
		queries: {
			networkMode: "always",
			retry: false,
			refetchOnWindowFocus: false,
			refetchOnReconnect: true,
		},
		mutations: { networkMode: "always", retry: false },
	},
});
let refreshTimer: number | undefined;
function invalidateWorkspace(cancelRefetch: boolean) {
	void client.invalidateQueries(
		{
			predicate: ({ queryKey }) =>
				["state", "usage", "runs", "tools"].includes(String(queryKey[0])),
		},
		{ cancelRefetch },
	);
}
export const refresh = () => {
	if (refreshTimer != null) return;
	refreshTimer = window.setTimeout(() => {
		refreshTimer = undefined;
		invalidateWorkspace(true);
	}, 80);
};
let connection: Promise<{ url: string; token: string }> | undefined;
async function request(path: string, body?: unknown, signal?: AbortSignal) {
	if (phone) return phoneRequest(path, body, signal);
	if (!connection) {
		connection = invoke<{ url: string; token: string }>("connection").catch((err) => {
			connection = undefined;
			throw err;
		});
	}
	const { url, token } = await connection;
	return fetch(url + path, {
		method: body ? "POST" : "GET",
		headers: {
			Authorization: "Bearer " + token,
			...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
		},
		body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
		signal,
	});
}
export class ApiError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export async function api<T = { id: string }>(
	path: string,
	body?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	const res = await request(path, body, signal);
	const raw = await res.text();
	let data: { error?: string } | undefined;
	if (raw) {
		try {
			data = JSON.parse(raw);
		} catch {
			if (!res.ok) throw new ApiError(res.status, raw.trim() || "操作失败");
			throw Error("操作失败");
		}
	}
	if (!res.ok) throw new ApiError(res.status, data?.error || "操作失败");
	if (
		body &&
		path !== "/agents/options" &&
		path !== "/memory/probe" &&
		path !== "/projects/file/ticket"
	)
		refresh();
	return data as T;
}
export async function fetchBlob(path: string, signal?: AbortSignal): Promise<Blob> {
	const res = await request(path, undefined, signal);
	if (!res.ok) throw Error("操作失败");
	return res.blob();
}
export async function fetchProjectFileBlob(
	project: string,
	path: string,
	signal?: AbortSignal,
): Promise<Blob> {
	if (phone) {
		const res = await fetch(phoneProjectFile(project, path), { signal });
		if (!res.ok) throw Error("文件读取失败");
		return res.blob();
	}
	return fetchBlob(
		"/projects/file?project=" + encodeURIComponent(project) + "&path=" + encodeURIComponent(path),
		signal,
	);
}
export async function projectFileMediaUrl(
	project: string,
	path: string,
	signal?: AbortSignal,
): Promise<string> {
	if (phone) return phoneProjectFile(project, path);
	if (!connection) {
		connection = invoke<{ url: string; token: string }>("connection").catch((err) => {
			connection = undefined;
			throw err;
		});
	}
	const { url } = await connection;
	const { ticket } = await api<{ ticket: string }>(
		"/projects/file/ticket",
		{ project, path },
		signal,
	);
	return url + "/projects/file?ticket=" + encodeURIComponent(ticket);
}
// One phone session connects to one desktop. Its first snapshot advertises
// whether it understands binary uploads, before the workspace can be edited.
let multipartUploads = !phone;
export async function submitWithAttachments(
	path: "/goals" | "/goals/edit" | "/comments",
	fields: object,
	files: Upload[],
) {
	if (!files.length) return api(path, fields);
	const body = multipartUploads
		? attachmentForm(fields, files)
		: await legacySubmission(fields, files);
	return api(path, body);
}

// A reply started before Android resumed cannot confirm the current grants.
// Keep this local to the view, independent of the desktop's snapshot revision.
let foreground = 0;
export const currentForeground = () => (phone && document.hidden ? null : foreground);
type WorkspaceSnapshot = { state: State; foreground: number };

export async function workspaceState(
	project: string,
	signal: AbortSignal,
): Promise<WorkspaceSnapshot> {
	const started = foreground;
	const cached = phone
		? client.getQueryData<WorkspaceSnapshot>(["state", project])?.state
		: undefined;
	const query = new URLSearchParams({ project });
	if (cached?.mobile?.revision) query.set("since", cached.mobile.revision);
	const state = await api<State | null>("/state?" + query, undefined, signal);
	if (state) {
		if (phone) multipartUploads = !!state.mobile?.multipart;
		return { state, foreground: started };
	}
	if (cached?.mobile?.revision) return { state: cached, foreground: started };
	throw Error("操作失败");
}
export function subscribe(changed: () => void) {
	if (phone) {
		// Mobile listeners do not expose desktop SSE. Reuse query invalidation
		// and leave any in-flight fetch intact on a slow connection.
		const sync = () => {
			if (!document.hidden) invalidateWorkspace(false);
		};
		const visibility = () => {
			foreground++;
			changed();
			if (!document.hidden) invalidateWorkspace(true);
		};
		const timer = window.setInterval(sync, 4000);
		document.addEventListener("visibilitychange", visibility);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", visibility);
		};
	}
	const controller = new AbortController();
	async function connect() {
		try {
			const res = await request("/events", undefined, controller.signal);
			if (!res.ok || !res.body) throw Error("连接中断");
			const reader = res.body.getReader();
			while (!(await reader.read()).done) refresh();
		} catch {
			if (!controller.signal.aborted) refresh();
		}
		if (!controller.signal.aborted)
			setTimeout(() => {
				if (!controller.signal.aborted) void connect();
			}, 2500);
	}
	void connect();
	return () => controller.abort();
}
