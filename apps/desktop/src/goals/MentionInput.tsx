import {
	forwardRef,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ClipboardEvent,
	type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { svg } from "@deernova/material/icons";
import { api, type WorkspaceFile } from "../api";
import { tr } from "../i18n";
import { FileMark } from "../projects/FileMark";
import { Icon, isIMEEvent, Loader } from "../ui";
import { formatMentionToken, mentionDisplayName, splitMentions } from "./mentions";

export type MentionAttachment = {
	id: string;
	name: string;
	isImage?: boolean;
};

export type MentionInputHandle = {
	focus: (options?: FocusOptions) => void;
	scrollIntoView: (options?: ScrollIntoViewOptions) => void;
	openMention: () => void;
};

type MentionKind = "file" | "folder" | "attachment";

type Candidate = {
	key: string;
	group: "attachment" | "workspace";
	path: string;
	name: string;
	dir: string;
	kind: MentionKind;
	isImage?: boolean;
};

type TriggerState = {
	node: Text;
	start: number;
	end: number;
	query: string;
	rect: { left: number; top: number; bottom: number; width: number };
};

function createChipElement(path: string, kind: MentionKind) {
	const chip = document.createElement("span");
	chip.className = "mentionChip";
	chip.contentEditable = "false";
	chip.dataset.mention = path;
	chip.dataset.kind = kind;
	chip.title = path;
	const glyph = document.createElement("span");
	glyph.className = "glyph";
	glyph.setAttribute("aria-hidden", "true");
	glyph.innerHTML = svg(kind === "folder" ? "folder" : kind === "attachment" ? "attach" : "file");
	const label = document.createElement("span");
	label.textContent = mentionDisplayName(path);
	chip.append(glyph, label);
	return chip;
}

function serializeNodes(root: Node): string {
	let out = "";
	const children = Array.from(root.childNodes);
	for (let i = 0; i < children.length; i++) {
		const node = children[i];
		if (node.nodeType === Node.TEXT_NODE) {
			out += (node.textContent ?? "").replaceAll("\u200B", "");
			continue;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) continue;
		const el = node as HTMLElement;
		if (el.dataset.mention) {
			out += formatMentionToken(el.dataset.mention);
			continue;
		}
		if (el.tagName === "BR") {
			// WebKit inserts a trailing placeholder <br> at the end of empty or newline-terminated editors.
			if (i === children.length - 1 && (out.length === 0 || out.endsWith("\n"))) continue;
			out += "\n";
			continue;
		}
		if (el.tagName === "DIV" || el.tagName === "P") {
			if (out.length > 0 && !out.endsWith("\n")) out += "\n";
			out += serializeNodes(el);
			continue;
		}
		out += serializeNodes(el);
	}
	return out;
}

function renderValueInto(root: HTMLElement, value: string, attachmentNames: Set<string>) {
	root.textContent = "";
	if (!value) return;
	const segments = splitMentions(value, attachmentNames);
	for (const seg of segments) {
		if (seg.kind === "text") {
			root.append(document.createTextNode(seg.text));
		} else {
			const kind: MentionKind = attachmentNames.has(seg.path)
				? "attachment"
				: seg.path.endsWith("/")
					? "folder"
					: "file";
			root.append(createChipElement(seg.path, kind));
		}
	}
}

function isSubsequence(needle: string, haystack: string) {
	if (!needle) return true;
	let ni = 0;
	for (let i = 0; i < haystack.length; i++) {
		if (haystack[i] === needle[ni]) {
			ni++;
			if (ni === needle.length) return true;
		}
	}
	return false;
}

function HighlightedName({ name, query }: { name: string; query: string }) {
	if (!query) return <>{name}</>;
	const lower = name.toLowerCase();
	const q = query.toLowerCase();
	const idx = lower.indexOf(q);
	if (idx >= 0) {
		return (
			<>
				{name.slice(0, idx)}
				<mark>{name.slice(idx, idx + query.length)}</mark>
				{name.slice(idx + query.length)}
			</>
		);
	}
	return <>{name}</>;
}

function adjacentChip(root: HTMLElement, direction: "before" | "after"): HTMLElement | null {
	const sel = window.getSelection();
	if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null;
	const { startContainer, startOffset } = sel.getRangeAt(0);
	if (!root.contains(startContainer)) return null;
	if (startContainer.nodeType === Node.TEXT_NODE) {
		const len = (startContainer as Text).length;
		if (direction === "before" && startOffset > 0) return null;
		if (direction === "after" && startOffset < len) return null;
		let sibling =
			direction === "before" ? startContainer.previousSibling : startContainer.nextSibling;
		while (sibling && sibling.nodeType === Node.TEXT_NODE && (sibling.textContent ?? "") === "") {
			sibling = direction === "before" ? sibling.previousSibling : sibling.nextSibling;
		}
		return sibling instanceof HTMLElement && sibling.dataset.mention ? sibling : null;
	}
	if (startContainer instanceof HTMLElement) {
		const idx = direction === "before" ? startOffset - 1 : startOffset;
		const node = idx >= 0 ? startContainer.childNodes[idx] : null;
		return node instanceof HTMLElement && node.dataset.mention ? node : null;
	}
	return null;
}

function clearSelectedChips(root: HTMLElement) {
	for (const chip of root.querySelectorAll<HTMLElement>(".mentionChip[data-selected='true']")) {
		delete chip.dataset.selected;
	}
}

function detectTrigger(root: HTMLElement): TriggerState | null {
	const sel = window.getSelection();
	if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null;
	const range = sel.getRangeAt(0);
	if (!root.contains(range.startContainer)) return null;
	if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;
	const node = range.startContainer as Text;
	const end = range.startOffset;
	const before = node.data.slice(0, end);
	const match = /(?:^|\s)@([^\s]*)$/.exec(before);
	if (!match) return null;
	const query = match[1] ?? "";
	const start = end - query.length - 1;
	// If @ is at offset 0 of this text node, check previous sibling is absent or whitespace (not an email word).
	if (start === 0 && node.previousSibling) {
		const prev = node.previousSibling;
		if (prev.nodeType === Node.TEXT_NODE && !/\s$/.test(prev.textContent ?? "")) return null;
	}
	const caretRange = document.createRange();
	caretRange.setStart(node, start);
	caretRange.setEnd(node, end);
	const rects = caretRange.getClientRects();
	const rawRect = rects[rects.length - 1] ?? root.getBoundingClientRect();
	const editorRect = root.getBoundingClientRect();
	return {
		node,
		start,
		end,
		query,
		rect: {
			left: rawRect.width || rawRect.left ? rawRect.left : editorRect.left,
			top: rawRect.height || rawRect.top ? rawRect.top : editorRect.top,
			bottom: rawRect.height || rawRect.bottom ? rawRect.bottom : editorRect.bottom,
			width: editorRect.width,
		},
	};
}

export const MentionInput = forwardRef<
	MentionInputHandle,
	{
		draftKey: string;
		value: string;
		onChange: (value: string) => void;
		projectId: string;
		cwd?: string;
		attachments?: MentionAttachment[];
		placeholder?: string;
		ariaLabel: string;
		disabled?: boolean;
		multiline?: boolean;
		submitOnEnter?: boolean;
		className?: string;
		onSubmit?: () => void;
		onPasteFiles?: (files: File[]) => void;
	}
>(function MentionInput(
	{
		draftKey,
		value,
		onChange,
		projectId,
		cwd = "",
		attachments = [],
		placeholder,
		ariaLabel,
		disabled = false,
		multiline = false,
		submitOnEnter = false,
		className = "",
		onSubmit,
		onPasteFiles,
	},
	ref,
) {
	const editorRef = useRef<HTMLDivElement>(null);
	const savedSelection = useRef<{ range: Range; backward: boolean } | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const lastSyncedRef = useRef<{ key: string; value: string }>({ key: "", value: "" });
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const composingRef = useRef(false);
	const [trigger, setTrigger] = useState<TriggerState | null>(null);
	const triggerRef = useRef(trigger);
	triggerRef.current = trigger;
	const [activeIndex, setActiveIndex] = useState(0);
	const listboxId = useId();

	const attachmentNames = useMemo(() => new Set(attachments.map((a) => a.name)), [attachments]);

	useLayoutEffect(() => {
		const el = editorRef.current;
		if (!el) return;
		const keyChanged = lastSyncedRef.current.key !== draftKey;
		const externalReset = lastSyncedRef.current.value !== value;
		if (keyChanged || externalReset) {
			savedSelection.current = null;
			renderValueInto(el, value, attachmentNames);
			lastSyncedRef.current = { key: draftKey, value };
			if (keyChanged) setTrigger(null);
		}
	}, [draftKey, value, attachmentNames]);

	// WebKit may clear the selection before blur when tabbing to a quote action.
	useEffect(() => {
		const remember = () => {
			const el = editorRef.current;
			if (!el || document.activeElement !== el) return;
			const selection = window.getSelection();
			const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
			if (selection && range && el.contains(range.commonAncestorContainer)) {
				savedSelection.current = {
					range: range.cloneRange(),
					backward:
						!range.collapsed &&
						selection.anchorNode === range.endContainer &&
						selection.anchorOffset === range.endOffset,
				};
			}
		};
		document.addEventListener("selectionchange", remember);
		return () => document.removeEventListener("selectionchange", remember);
	}, []);

	const open = trigger !== null && !disabled;
	const query = trigger?.query ?? "";

	const filesQuery = useQuery({
		queryKey: ["workspaceFiles", projectId, cwd, query],
		enabled: open && !!projectId,
		staleTime: 5000,
		placeholderData: keepPreviousData,
		queryFn: ({ signal }) => {
			const params = new URLSearchParams({ project: projectId, q: query });
			if (cwd) params.set("cwd", cwd);
			return api<{ items: WorkspaceFile[]; truncated: boolean }>(
				"/projects/files?" + params.toString(),
				undefined,
				signal,
			);
		},
	});

	const candidates = useMemo<Candidate[]>(() => {
		if (!open) return [];
		const q = query.trim().toLowerCase();
		const list: Candidate[] = [];
		const seen = new Set<string>();
		for (const att of attachments) {
			const lower = att.name.toLowerCase();
			if (q && !lower.includes(q) && !isSubsequence(q, lower)) continue;
			if (seen.has("att:" + att.name)) continue;
			seen.add("att:" + att.name);
			list.push({
				key: "att:" + att.id,
				group: "attachment",
				path: att.name,
				name: att.name,
				dir: "",
				kind: "attachment",
				isImage: att.isImage,
			});
		}
		for (const item of filesQuery.data?.items ?? []) {
			list.push({
				key: "ws:" + item.path,
				group: "workspace",
				path: item.path,
				name: item.name,
				dir: item.dir,
				kind: item.folder ? "folder" : "file",
			});
		}
		return list;
	}, [open, query, attachments, filesQuery.data]);

	useEffect(() => {
		setActiveIndex(0);
	}, [query, open]);

	useEffect(() => {
		if (!open) return;
		const option = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
		option?.scrollIntoView({ block: "nearest" });
	}, [activeIndex, open, candidates.length]);

	useEffect(() => {
		if (!open) return;
		const closeOnOutside = (e: MouseEvent) => {
			const target = e.target as Node | null;
			if (editorRef.current?.contains(target) || listRef.current?.contains(target)) return;
			setTrigger(null);
		};
		const closeOnScroll = (e: Event) => {
			if (listRef.current?.contains(e.target as Node | null)) return;
			setTrigger(null);
		};
		const closeOnResize = () => setTrigger(null);
		window.addEventListener("mousedown", closeOnOutside, true);
		window.addEventListener("scroll", closeOnScroll, true);
		window.addEventListener("resize", closeOnResize);
		return () => {
			window.removeEventListener("mousedown", closeOnOutside, true);
			window.removeEventListener("scroll", closeOnScroll, true);
			window.removeEventListener("resize", closeOnResize);
		};
	}, [open]);

	function emitChange() {
		const el = editorRef.current;
		if (!el) return;
		// Normalize lone trailing <br> so :empty placeholder works properly.
		if (el.childNodes.length === 1 && el.firstChild?.nodeName === "BR") {
			el.textContent = "";
		}
		const next = serializeNodes(el);
		lastSyncedRef.current = { key: draftKey, value: next };
		onChangeRef.current(next);
	}

	function refreshTrigger() {
		const el = editorRef.current;
		if (!el || composingRef.current || disabled) {
			setTrigger(null);
			return;
		}
		setTrigger(detectTrigger(el));
	}

	function insertCandidate(candidate: Candidate) {
		const el = editorRef.current;
		if (!el || !trigger) return;
		if (!el.contains(trigger.node) || trigger.start < 0 || trigger.end > trigger.node.length) {
			setTrigger(null);
			return;
		}
		clearSelectedChips(el);
		const sel = window.getSelection();
		if (!sel) return;
		const range = document.createRange();
		range.setStart(trigger.node, trigger.start);
		range.setEnd(trigger.node, trigger.end);
		range.deleteContents();
		const chip = createChipElement(candidate.path, candidate.kind);
		const space = document.createTextNode(" ");
		range.insertNode(space);
		range.insertNode(chip);
		const after = document.createRange();
		after.setStart(space, space.length);
		after.collapse(true);
		sel.removeAllRanges();
		sel.addRange(after);
		setTrigger(null);
		emitChange();
		el.focus({ preventScroll: true });
	}

	function focusEditor(options?: FocusOptions) {
		const el = editorRef.current;
		if (!el || disabled || document.activeElement === el) return;
		el.focus(options);
		if (document.activeElement === el && !savedSelection.current && el.hasChildNodes()) {
			// A reloaded draft has no live range. Resume after its text and mentions.
			window.getSelection()?.collapse(el, el.childNodes.length);
		}
	}

	useImperativeHandle(
		ref,
		() => ({
			focus: focusEditor,
			scrollIntoView: (options) => editorRef.current?.scrollIntoView(options),
			openMention: () => {
				const el = editorRef.current;
				if (!el || disabled) return;
				focusEditor({ preventScroll: true });
				if (triggerRef.current) return;
				clearSelectedChips(el);
				const sel = window.getSelection();
				if (!sel) return;
				let range: Range;
				if (sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)) {
					range = sel.getRangeAt(0).cloneRange();
				} else {
					range = document.createRange();
					range.selectNodeContents(el);
					range.collapse(false);
				}
				range.deleteContents();
				// Insert leading space if needed so @ always triggers cleanly.
				let prefix = "";
				if (range.startContainer.nodeType === Node.TEXT_NODE) {
					const before = (range.startContainer as Text).data.slice(0, range.startOffset);
					if (before.length > 0 && !/\s$/.test(before)) prefix = " ";
				} else if (range.startOffset > 0) {
					const prev = range.startContainer.childNodes[range.startOffset - 1];
					if (prev instanceof HTMLElement && prev.dataset.mention) prefix = " ";
				}
				const textNode = document.createTextNode(prefix + "@");
				range.insertNode(textNode);
				const nextRange = document.createRange();
				nextRange.setStart(textNode, textNode.length);
				nextRange.collapse(true);
				sel.removeAllRanges();
				sel.addRange(nextRange);
				emitChange();
				requestAnimationFrame(() => refreshTrigger());
			},
		}),
		[disabled, draftKey],
	);

	function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
		const el = editorRef.current;
		if (!el || disabled) return;
		if (isIMEEvent(e.nativeEvent) || composingRef.current) return;

		if (open) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				if (candidates.length > 0) {
					setActiveIndex((i) => (i + 1) % candidates.length);
				}
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				if (candidates.length > 0) {
					setActiveIndex((i) => (i - 1 + candidates.length) % candidates.length);
				}
				return;
			}
			if (e.key === "Enter" || e.key === "Tab") {
				if (candidates.length > 0) {
					e.preventDefault();
					e.stopPropagation();
					insertCandidate(candidates[Math.min(activeIndex, candidates.length - 1)]);
					return;
				}
			}
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				e.nativeEvent.stopImmediatePropagation();
				setTrigger(null);
				return;
			}
		}

		if (e.key === "Backspace" || e.key === "Delete") {
			const selected = el.querySelector<HTMLElement>(".mentionChip[data-selected='true']");
			if (selected) {
				e.preventDefault();
				selected.remove();
				emitChange();
				refreshTrigger();
				return;
			}
			const chip = adjacentChip(el, e.key === "Backspace" ? "before" : "after");
			if (chip) {
				e.preventDefault();
				chip.dataset.selected = "true";
				return;
			}
		} else {
			clearSelectedChips(el);
		}

		if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
			if (submitOnEnter && !e.metaKey && !e.ctrlKey) {
				e.preventDefault();
				onSubmit?.();
				return;
			}
			if (!submitOnEnter && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				onSubmit?.();
				return;
			}
		}
	}

	function handleCopy(e: ClipboardEvent<HTMLDivElement>) {
		const el = editorRef.current;
		const sel = window.getSelection();
		if (!el || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
		const range = sel.getRangeAt(0);
		if (!el.contains(range.commonAncestorContainer)) return;
		const frag = range.cloneContents();
		if (!frag.querySelector("[data-mention]")) return;
		e.preventDefault();
		e.clipboardData.setData("text/plain", serializeNodes(frag));
	}

	function handlePaste(e: ClipboardEvent<HTMLDivElement>) {
		const files = Array.from(e.clipboardData.items)
			.filter((item) => item.kind === "file")
			.map((item) => item.getAsFile())
			.filter((file): file is File => file !== null);
		if (files.length && onPasteFiles) {
			e.preventDefault();
			onPasteFiles(files);
		}
	}

	const activeCandidate = candidates[Math.min(activeIndex, Math.max(0, candidates.length - 1))];
	const attachmentItems = candidates.filter((c) => c.group === "attachment");
	const workspaceItems = candidates.filter((c) => c.group === "workspace");

	const popoverStyle = useMemo(() => {
		if (!open || !trigger) return undefined;
		const maxW = Math.min(360, window.innerWidth - 16);
		const left = Math.max(8, Math.min(trigger.rect.left, window.innerWidth - maxW - 8));
		const openUpward = trigger.rect.top >= 220;
		if (openUpward) {
			return {
				left,
				bottom: Math.max(8, window.innerHeight - trigger.rect.top + 4),
				width: maxW,
				maxHeight: Math.min(280, trigger.rect.top - 12),
			};
		}
		const top = Math.min(window.innerHeight - 16, trigger.rect.bottom + 4);
		return {
			left,
			top,
			width: maxW,
			maxHeight: Math.max(80, Math.min(280, window.innerHeight - top - 8)),
		};
	}, [open, trigger]);

	let flatIndex = 0;

	return (
		<>
			<div
				ref={editorRef}
				role="combobox"
				aria-label={ariaLabel}
				aria-multiline="true"
				aria-expanded={open}
				aria-controls={open ? listboxId : undefined}
				aria-activedescendant={open && activeCandidate ? `${listboxId}-${activeIndex}` : undefined}
				aria-disabled={disabled || undefined}
				contentEditable={disabled ? false : "plaintext-only"}
				suppressContentEditableWarning
				spellCheck
				data-placeholder={placeholder}
				data-multiline={multiline || undefined}
				className={"mentionEditor" + (className ? " " + className : "")}
				onPointerDown={() => {
					// A click places its own caret. Tab and toolbar actions resume the draft.
					if (document.activeElement !== editorRef.current) savedSelection.current = null;
				}}
				onFocus={(event) => {
					const saved = savedSelection.current;
					if (!saved || !event.currentTarget.contains(saved.range.commonAncestorContainer)) return;
					const { startContainer, startOffset, endContainer, endOffset } = saved.range;
					const selection = window.getSelection();
					if (saved.backward) {
						selection?.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset);
					} else {
						selection?.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
					}
				}}
				onInput={() => {
					emitChange();
					refreshTrigger();
				}}
				onKeyDown={handleKeyDown}
				onKeyUp={(e) => {
					if (
						e.key === "ArrowLeft" ||
						e.key === "ArrowRight" ||
						e.key === "Home" ||
						e.key === "End"
					) {
						refreshTrigger();
					}
				}}
				onClick={() => {
					if (editorRef.current) clearSelectedChips(editorRef.current);
					refreshTrigger();
				}}
				onCompositionStart={() => {
					composingRef.current = true;
					setTrigger(null);
				}}
				onCompositionEnd={() => {
					composingRef.current = false;
					emitChange();
					requestAnimationFrame(() => refreshTrigger());
				}}
				onCopy={handleCopy}
				onPaste={handlePaste}
			/>
			{open &&
				popoverStyle &&
				createPortal(
					<div
						ref={listRef}
						id={listboxId}
						role="listbox"
						aria-label={tr("引用文件")}
						className="mentionSuggest"
						style={popoverStyle}
					>
						{filesQuery.isFetching && candidates.length === 0 ? (
							<div className="mentionSuggestEmpty">
								<Loader />
								<span>{tr("正在搜索")}</span>
							</div>
						) : filesQuery.isError && candidates.length === 0 ? (
							<div className="mentionSuggestEmpty">{tr("搜索文件失败")}</div>
						) : candidates.length === 0 ? (
							<div className="mentionSuggestEmpty">{tr("没有匹配的文件")}</div>
						) : (
							<>
								{attachmentItems.length > 0 && (
									<>
										<div className="mentionSuggestHeading">{tr("已上传附件")}</div>
										{attachmentItems.map((item) => {
											const idx = flatIndex++;
											return (
												<div
													key={item.key}
													id={`${listboxId}-${idx}`}
													role="option"
													aria-selected={idx === activeIndex}
													data-index={idx}
													className="mentionSuggestItem"
													onMouseEnter={() => setActiveIndex(idx)}
													onMouseDown={(e) => {
														e.preventDefault();
														insertCandidate(item);
													}}
												>
													{item.isImage ? <Icon name="image" /> : <FileMark name={item.name} />}
													<span className="mentionSuggestName">
														<HighlightedName name={item.name} query={query} />
													</span>
												</div>
											);
										})}
									</>
								)}
								{workspaceItems.length > 0 && (
									<>
										{attachmentItems.length > 0 && (
											<div className="mentionSuggestHeading">{tr("当前工作区")}</div>
										)}
										{workspaceItems.map((item) => {
											const idx = flatIndex++;
											return (
												<div
													key={item.key}
													id={`${listboxId}-${idx}`}
													role="option"
													aria-selected={idx === activeIndex}
													data-index={idx}
													className="mentionSuggestItem"
													onMouseEnter={() => setActiveIndex(idx)}
													onMouseDown={(e) => {
														e.preventDefault();
														insertCandidate(item);
													}}
												>
													{item.kind === "folder" ? (
														<Icon name="folder" />
													) : (
														<FileMark name={item.name} />
													)}
													<span className="mentionSuggestName">
														<HighlightedName name={item.name} query={query} />
													</span>
													{item.dir && <span className="mentionSuggestMeta">{item.dir}</span>}
												</div>
											);
										})}
									</>
								)}
							</>
						)}
					</div>,
					document.body,
				)}
		</>
	);
});
