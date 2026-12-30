import { tr, errorText, language } from "./i18n";
import {
	cloneElement,
	isValidElement,
	useRef,
	useEffect,
	useLayoutEffect,
	useState,
	useId,
	type ComponentProps,
	type ReactElement,
	type ReactNode,
} from "react";
import { svg, type IconName } from "@deernova/material/icons";
import { createLoader, type LoaderName } from "@deernova/material/loaders";
import { Dialog } from "@base-ui/react/dialog";
import { Select } from "@base-ui/react/select";
import { Tooltip } from "@base-ui/react/tooltip";
import { Suspense, lazy, memo } from "react";
import antigravity from "@deernova/material/logos/ai/antigravity.svg";
import codex from "@deernova/material/logos/ai/codex.svg";
import claude from "@deernova/material/logos/ai/claude.svg";
import grok from "@deernova/material/logos/ai/grok.svg";
import opencode from "./opencode.svg";
import { mentionDisplayName, splitMentions } from "./goals/mentions";

const Markdown = lazy(() => import("react-markdown"));

let imeComposing = false;
let imeEndedAt = 0;

if (typeof window !== "undefined") {
	window.addEventListener(
		"compositionstart",
		() => {
			imeComposing = true;
			imeEndedAt = 0;
		},
		true,
	);
	window.addEventListener(
		"compositionend",
		() => {
			imeComposing = false;
			imeEndedAt = performance.now();
		},
		true,
	);
	window.addEventListener("blur", () => {
		imeComposing = false;
		imeEndedAt = 0;
	});
	window.addEventListener(
		"keydown",
		(event) => {
			const recentlyEnded = imeEndedAt > 0 && performance.now() - imeEndedAt < 35;
			// macOS WKWebView/Safari fires compositionend immediately before the keydown of the
			// same Enter/Escape keypress with isComposing === false. Swallow that trailing event
			// so confirming/cancelling an IME candidate never submits or dismisses dialogs.
			if (
				recentlyEnded &&
				!event.isComposing &&
				event.keyCode !== 229 &&
				(event.key === "Enter" || event.key === "Escape")
			) {
				imeEndedAt = 0;
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			if (
				!event.isComposing &&
				event.keyCode !== 229 &&
				event.key !== "Process" &&
				event.key !== "Enter" &&
				event.key !== "Escape"
			) {
				imeEndedAt = 0;
			}
		},
		true,
	);
}

export function isIMEEvent(event: KeyboardEvent) {
	return (
		event.isComposing ||
		event.keyCode === 229 ||
		event.key === "Process" ||
		imeComposing ||
		(imeEndedAt > 0 && performance.now() - imeEndedAt < 35)
	);
}

export function Icon({ name }: { name: IconName }) {
	return <span className="glyph" dangerouslySetInnerHTML={{ __html: svg(name) }} />;
}
export function agentName(id: string) {
	return id === "我"
		? tr("我")
		: id === "AGY"
			? "Antigravity"
			: id === "Cursor"
				? "Grok Build"
				: id;
}
const marks: Record<string, string> = {
	Codex: codex,
	Claude: claude,
	AGY: antigravity,
	Cursor: grok,
	OpenCode: opencode,
};
export function AgentMark({ name }: { name: string }) {
	if (name === "我") return <Icon name="user" />;
	if (!Object.hasOwn(marks, name)) return <Icon name="delegate" />;
	return <MaterialLogo src={marks[name]} />;
}
export function MaterialLogo({ src }: { src: string }) {
	const mask = 'url("' + src + '") center / contain no-repeat';
	return <span className="glyph materialLogo" aria-hidden style={{ mask, WebkitMask: mask }} />;
}
export function Loader({ active = false, name }: { active?: boolean; name?: LoaderName }) {
	const el = useRef<HTMLSpanElement>(null);
	const kind: LoaderName = name ?? (active ? "working" : "spinner");
	useEffect(() => {
		const motion = matchMedia("(prefers-reduced-motion: reduce)");
		let loader: ReturnType<typeof createLoader> | undefined;
		function update() {
			loader?.destroy();
			loader = document.hidden ? undefined : createLoader(el.current!, kind);
		}
		update();
		motion.addEventListener("change", update);
		document.addEventListener("visibilitychange", update);
		return () => {
			motion.removeEventListener("change", update);
			document.removeEventListener("visibilitychange", update);
			loader?.destroy();
		};
	}, [kind]);
	return <span className={"glyph " + (active ? "active" : "")} ref={el} />;
}

// Keep a closing panel alive only while its own CSS transition is running.
export function Reveal({
	open,
	children,
	className = "collapseBody",
	collapsible = className === "collapseBody",
	id,
}: {
	open: boolean;
	children: ReactNode;
	className?: string;
	collapsible?: boolean;
	id?: string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const [retained, retain] = useState(open);
	useLayoutEffect(() => {
		const panel = ref.current;
		if (!panel || (!open && !retained)) return;
		if (collapsible && panel.firstElementChild) {
			panel.toggleAttribute("data-long", panel.firstElementChild.scrollHeight > window.innerHeight);
		}
		if (open) {
			retain(true);
			return;
		}
		const animations = panel.getAnimations();
		if (!animations.length) {
			retain(false);
			return;
		}
		let cancelled = false;
		void Promise.allSettled(animations.map((a) => a.finished)).then(() => {
			if (!cancelled) retain(false);
		});
		return () => {
			cancelled = true;
		};
	}, [open, retained, collapsible]);
	return (
		<div ref={ref} id={id} className={className} data-open={open} inert={!open}>
			{(open || retained) && <div>{children}</div>}
		</div>
	);
}

export function Clamp({
	children,
	watch,
	wrapperClassName,
	contentClassName,
	toggleClassName = "commentFold",
	showChevron = true,
	scrollBackOnCollapse = false,
}: {
	children: ReactNode;
	watch: string;
	wrapperClassName?: string;
	contentClassName: string;
	toggleClassName?: string;
	showChevron?: boolean;
	scrollBackOnCollapse?: boolean;
}) {
	const id = useId();
	const ref = useRef<HTMLDivElement>(null);
	const [expanded, setExpanded] = useState(false);
	const [clipped, setClipped] = useState(false);
	useLayoutEffect(() => {
		if (expanded) return;
		const node = ref.current;
		if (!node) return;
		const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(node);
		const mo = new MutationObserver(measure);
		mo.observe(node, { childList: true, subtree: true, characterData: true });
		return () => {
			ro.disconnect();
			mo.disconnect();
		};
	}, [watch, expanded]);
	const content = (
		<>
			<div ref={ref} id={id} className={contentClassName} data-expanded={expanded}>
				{children}
			</div>
			{(clipped || expanded) && (
				<button
					type="button"
					className={toggleClassName}
					aria-expanded={expanded}
					aria-controls={id}
					onClick={() => {
						const collapsing = expanded;
						setExpanded(!expanded);
						if (collapsing && scrollBackOnCollapse) {
							requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "nearest" }));
						}
					}}
				>
					{expanded ? tr("收起") : tr("展开全文")}
					{showChevron && <Icon name="chevron-down" />}
				</button>
			)}
		</>
	);
	return wrapperClassName ? <div className={wrapperClassName}>{content}</div> : content;
}

export function Tip({ label, children }: { label: string; children: ReactElement }) {
	return (
		<Tooltip.Root>
			<Tooltip.Trigger render={children} />
			<Tooltip.Portal>
				<Tooltip.Positioner className="tooltipPosition" sideOffset={8} collisionPadding={8}>
					<Tooltip.Popup className="tooltip">{label}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

export function Button({
	busy,
	tip,
	children,
	disabled,
	...props
}: ComponentProps<"button"> & { busy?: boolean; tip?: string }) {
	const button = (
		<button {...props} disabled={busy || disabled} aria-busy={busy}>
			{busy ? (
				<>
					<span className="buttonLabel">{children}</span>
					<Loader />
				</>
			) : (
				children
			)}
		</button>
	);
	return tip ? <Tip label={tip}>{button}</Tip> : button;
}

export function Action({
	name,
	label,
	run,
	disabled = false,
	busy,
	className,
}: {
	name: IconName;
	label: string;
	run: () => void;
	disabled?: boolean;
	busy?: boolean;
	className?: string;
}) {
	return (
		<Button
			type="button"
			className={className ? "icon " + className : "icon"}
			aria-label={label}
			tip={label}
			onClick={run}
			disabled={disabled}
			busy={busy}
		>
			<Icon name={name} />
		</Button>
	);
}
export function Sheet({
	title,
	size = "md",
	children,
	close,
	onEscape,
	done = false,
	suspended = false,
}: {
	title: string;
	size?: "md" | "lg";
	children: ReactNode;
	close: () => void;
	onEscape?: () => void;
	done?: boolean;
	suspended?: boolean;
}) {
	// Base UI skips the entry transition if the dialog mounts already open.
	const [open, setOpen] = useState(false);
	useEffect(() => setOpen(true), []);
	return (
		<Dialog.Root
			open={open && !done && !suspended}
			onOpenChange={(visible, details) => {
				if (!visible && onEscape && details.reason === "escape-key") {
					details.cancel();
					details.event.preventDefault();
					onEscape();
					return;
				}
				setOpen(visible);
			}}
			onOpenChangeComplete={(visible) => {
				if (!visible && !suspended) close();
			}}
		>
			<Dialog.Portal>
				<Dialog.Backdrop className="shade" />
				<Dialog.Popup className="sheet" data-size={size}>
					<div className="line">
						<Dialog.Title>{title}</Dialog.Title>
						<Tip label={tr("关闭")}>
							<Dialog.Close aria-label={tr("关闭")} className="icon">
								<Icon name="close" />
							</Dialog.Close>
						</Tip>
					</div>
					<div inert={done}>{children}</div>
				</Dialog.Popup>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
export function Choice({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: { label: string; value: string }[];
	onChange: (v: string) => void;
}) {
	return (
		<Select.Root items={options} value={value} onValueChange={(v) => v != null && onChange(v)}>
			<Select.Trigger className="field" aria-label={label}>
				<Select.Value className="clip" />
				<Icon name="chevron-down" />
			</Select.Trigger>
			<Select.Portal>
				<Select.Positioner className="over" sideOffset={4} alignItemWithTrigger={false}>
					<Select.Popup className="menu">
						{options.map((o) => (
							<Select.Item className="option" key={o.value} value={o.value}>
								<Select.ItemText className="clip" title={o.label}>
									{o.label}
								</Select.ItemText>
								<Select.ItemIndicator>
									<Icon name="check" />
								</Select.ItemIndicator>
							</Select.Item>
						))}
					</Select.Popup>
				</Select.Positioner>
			</Select.Portal>
		</Select.Root>
	);
}

function highlightMentions(children: ReactNode): ReactNode {
	if (typeof children === "string") {
		if (!children.includes("@")) return children;
		const segments = splitMentions(children);
		if (segments.length === 1 && segments[0].kind === "text") return children;
		return segments.map((seg, idx) =>
			seg.kind === "text" ? (
				seg.text
			) : (
				<span key={idx} className="mentionChip" title={seg.path}>
					<Icon name={seg.path.endsWith("/") ? "folder" : "file"} />
					<span>{mentionDisplayName(seg.path)}</span>
				</span>
			),
		);
	}
	if (Array.isArray(children)) {
		return children.map((child, idx) =>
			typeof child === "string" ? (
				<span key={idx}>{highlightMentions(child)}</span>
			) : (
				highlightMentions(child)
			),
		);
	}
	if (
		isValidElement<{ children?: ReactNode }>(children) &&
		children.type !== "code" &&
		children.type !== "pre"
	) {
		if (children.props.children == null) return children;
		return cloneElement(children, undefined, highlightMentions(children.props.children));
	}
	return children;
}

const markdownComponents = {
	img: ({ alt }: { alt?: string }) => <span>{alt}</span>,
	a: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
	p: ({ children }: { children?: ReactNode }) => <p>{highlightMentions(children)}</p>,
	li: ({ children }: { children?: ReactNode }) => <li>{highlightMentions(children)}</li>,
	blockquote: ({ children }: { children?: ReactNode }) => (
		<blockquote>{highlightMentions(children)}</blockquote>
	),
};

export const Text = memo(function Text({ body }: { body: string }) {
	return (
		<div className="markdown">
			<Suspense fallback={body}>
				<Markdown components={markdownComponents}>{body}</Markdown>
			</Suspense>
		</div>
	);
});

function isSameDay(a: Date, b: Date) {
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	);
}

export function isoTime(seconds: number) {
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	const d = new Date(seconds * 1000);
	return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

// A quiet goal can stay open overnight without receiving a new snapshot.
export function useLocalDay() {
	const [today, setToday] = useState(() => new Date().setHours(0, 0, 0, 0));
	useEffect(() => {
		let timer: number;
		function sync() {
			window.clearTimeout(timer);
			const now = new Date();
			setToday(now.setHours(0, 0, 0, 0));
			const midnight = now.setHours(24, 0, 0, 0);
			timer = window.setTimeout(sync, Math.max(0, midnight - Date.now()));
		}
		sync();
		window.addEventListener("focus", sync);
		document.addEventListener("visibilitychange", sync);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("focus", sync);
			document.removeEventListener("visibilitychange", sync);
		};
	}, []);
	return today;
}

export function dayHeading(at: Date, now: Date) {
	if (!Number.isFinite(at.getTime())) return "";
	if (isSameDay(at, now)) return tr("今天");
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
	if (isSameDay(at, yesterday)) return tr("昨天");
	return at.toLocaleDateString(
		language,
		at.getFullYear() === now.getFullYear()
			? { month: "short", day: "numeric" }
			: { year: "numeric", month: "short", day: "numeric" },
	);
}

export function date(seconds: number, future = false) {
	return dateFromMillis(seconds * 1000, future);
}

export function dateFromMillis(milliseconds: number, future = false) {
	if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "";
	const d = new Date(milliseconds);
	if (!Number.isFinite(d.getTime())) return "";
	const now = new Date();
	const hhmm = d.toLocaleTimeString(language, {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	if (isSameDay(d, now)) {
		if (future) return hhmm;
		return d.toLocaleTimeString(language, {
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
	}
	if (future) {
		const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		if (isSameDay(d, tomorrow)) {
			return tr("明天 %@", hhmm);
		}
	}
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
	if (isSameDay(d, yesterday)) {
		return tr("昨天 %@", hhmm);
	}
	const dayPart = d.toLocaleDateString(
		language,
		d.getFullYear() === now.getFullYear()
			? { month: "short", day: "numeric" }
			: { year: "numeric", month: "short", day: "numeric" },
	);
	return dayPart + " " + hhmm;
}

export function formatDuration(ms: number, compact = false) {
	if (compact) {
		const seconds = Math.floor(ms / 1000);
		if (seconds < 1) return tr("%@ 秒", "<1");
		if (seconds < 60) return tr("%@ 秒", seconds);
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return tr("%@ 分 %@ 秒", minutes, seconds % 60);
		return tr("%@ 小时 %@ 分", Math.floor(minutes / 60), minutes % 60);
	}
	if (ms >= 3600000)
		return tr("%@ 小时 %@ 分", Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60);
	if (ms >= 60000) return tr("%@ 分 %@ 秒", Math.floor(ms / 60000), Math.floor(ms / 1000) % 60);
	if (ms >= 1000) return tr("%@ 秒", Number((ms / 1000).toFixed(2)));
	return tr("%@ 毫秒", ms);
}

export function Problem({ error }: { error: unknown }) {
	return error ? (
		<p role="alert" className="problem">
			{errorText(error instanceof Error ? error.message : String(error))}
		</p>
	) : null;
}
