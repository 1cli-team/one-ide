import { tr } from "../i18n";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, client, type Project } from "../api";
import { phone } from "../phone/bridge";
import { Action, Button, Icon, Loader, Problem, Reveal } from "../ui";
import { FileMark } from "./FileMark";

type ContextMenuHandler = (e: ReactMouseEvent, relative: string, folder: boolean) => void;
type ContextTarget = { relative: string; folder: boolean; x: number; y: number };

type Item = { name: string; folder: boolean; link: boolean };
type Task = { id: string; operation: string; module: string; interactive: boolean };
const labels = {
	running: "运行中",
	stopping: "停止中",
	stopped: "已停止",
	completed: "已完成",
	failed: "失败",
} as const;
type Run = {
	id: string;
	status: keyof typeof labels;
	started: number;
	exitCode: number;
	output: string;
};

function Directory({
	id,
	path = "",
	activeMenuPath,
	onContextMenu,
}: {
	id: string;
	path?: string;
	activeMenuPath?: string;
	onContextMenu: ContextMenuHandler;
}) {
	const files = useQuery({
		queryKey: ["tree", id, path],
		queryFn: () =>
			api<Item[]>(
				"/projects/tree?project=" + encodeURIComponent(id) + "&path=" + encodeURIComponent(path),
			),
	});
	const [limit, more] = useState(150);
	if (files.isPending)
		return (
			<div className="treeNote">
				<Loader />
			</div>
		);
	if (files.isError)
		return (
			<div className="treeNote">
				<Problem error={files.error} />
				<button onClick={() => files.refetch()}>{tr("重试")}</button>
			</div>
		);
	if (!files.data.length)
		return <p className="treeNote muted">{path ? tr("空目录") : tr("项目目录为空")}</p>;
	return (
		<ul>
			{files.data.slice(0, limit).map((item) => {
				const relative = path ? path + "/" + item.name : item.name;
				return (
					<li key={relative}>
						{item.folder && !item.link ? (
							<Folder
								id={id}
								path={relative}
								name={item.name}
								activeMenuPath={activeMenuPath}
								onContextMenu={onContextMenu}
							/>
						) : (
							<div
								className="fileLine"
								title={relative}
								data-popup-open={activeMenuPath === relative ? "" : undefined}
								onContextMenu={(e) => onContextMenu(e, relative, false)}
							>
								{item.link ? <Icon name="link" /> : <FileMark name={item.name} />}
								<span className="clip">{item.name}</span>
							</div>
						)}
					</li>
				);
			})}
			{files.data.length > limit && (
				<li>
					<button onClick={() => more(limit + 150)}>{tr("显示更多")}</button>
				</li>
			)}
		</ul>
	);
}

function Folder({
	id,
	path,
	name,
	activeMenuPath,
	onContextMenu,
}: {
	id: string;
	path: string;
	name: string;
	activeMenuPath?: string;
	onContextMenu: ContextMenuHandler;
}) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button
				className="nav folderLine"
				aria-expanded={open}
				title={path}
				data-popup-open={activeMenuPath === path ? "" : undefined}
				onClick={() => setOpen(!open)}
				onContextMenu={(e) => onContextMenu(e, path, true)}
			>
				<Icon name="chevron-right" />
				<Icon name="folder" />
				<span className="clip">{name}</span>
			</button>
			<Reveal open={open}>
				<Directory
					id={id}
					path={path}
					activeMenuPath={activeMenuPath}
					onContextMenu={onContextMenu}
				/>
			</Reveal>
		</>
	);
}

function active(r?: Run) {
	return r?.status === "running" || r?.status === "stopping";
}
function result(r: Run) {
	return r.status === "failed" ? tr("失败 (%@)", r.exitCode) : tr(labels[r.status]);
}
function command(t: Task) {
	return "one run " + t.operation + (t.module ? " -p " + t.module : "");
}

export function Structure({
	project,
	close,
	allowCommands,
}: {
	project: Project;
	close: () => void;
	allowCommands: boolean;
}) {
	const { id } = project;
	const tasks = useQuery({
		enabled: allowCommands,
		queryKey: ["tasks", id],
		queryFn: () => api<Task[] | null>("/projects/tasks?project=" + encodeURIComponent(id)),
	});
	const runs = useQuery({
		enabled: allowCommands,
		queryKey: ["runs", id],
		queryFn: () => api<Run[]>("/projects/runs?project=" + encodeURIComponent(id)),
		refetchInterval: (q) => (q.state.data?.some(active) ? 700 : false),
	});
	const refresh = useMutation({
		mutationFn: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: ["tree", id] }),
				allowCommands && tasks.refetch(),
				allowCommands && runs.refetch(),
			]);
		},
	});
	const showCommands =
		allowCommands && (tasks.data != null || tasks.isError || !!runs.data?.length);
	const [commands, setCommands] = useState(false);
	const [contextTarget, setContextTarget] = useState<ContextTarget>();
	const [contextError, setContextError] = useState<unknown>();

	const menuAnchor = useMemo(
		() =>
			contextTarget
				? {
						getBoundingClientRect: () =>
							DOMRect.fromRect({ x: contextTarget.x, y: contextTarget.y, width: 0, height: 0 }),
					}
				: null,
		[contextTarget?.x, contextTarget?.y],
	);
	const windows = /^(?:[a-z]:\\|\\\\)/i.test(project.path);
	const separator = windows ? "\\" : "/";
	const menuLocal = contextTarget
		? windows
			? contextTarget.relative.replaceAll("/", separator)
			: contextTarget.relative
		: "";
	const menuFullPath =
		!menuLocal || project.path.endsWith(separator)
			? project.path + menuLocal
			: project.path + separator + menuLocal;

	function openContextMenu(e: ReactMouseEvent, relative: string, folder: boolean) {
		e.preventDefault();
		e.stopPropagation();
		setContextError(undefined);
		setContextTarget({ relative, folder, x: e.clientX, y: e.clientY });
	}

	async function copyPath(value: string) {
		try {
			await navigator.clipboard.writeText(value);
		} catch {
			setContextError(tr("无法复制路径"));
		}
	}

	return (
		<aside className="workspace" aria-label={tr("目录与命令")}>
			<Tabs.Root
				value={showCommands && commands ? "commands" : "files"}
				onValueChange={(tab) => setCommands(tab === "commands")}
				className="workspaceBody"
			>
				<header data-tauri-drag-region="deep">
					{showCommands ? (
						<Tabs.List className="tabs" aria-label={tr("项目工具")} activateOnFocus>
							<Tabs.Tab value="files">{tr("文件")}</Tabs.Tab>
							<Tabs.Tab value="commands">One CLI</Tabs.Tab>
						</Tabs.List>
					) : (
						<span className="filesHeading">{tr("文件")}</span>
					)}
					<div className="actions push">
						{tasks.isLoading && <Loader />}
						<Action
							name="regenerate"
							label={tr("刷新目录和命令")}
							busy={refresh.isPending}
							run={() => {
								setContextError(undefined);
								refresh.mutate();
							}}
						/>
						<Action name="close" className="rightPaneClose" label={tr("收起右侧栏")} run={close} />
					</div>
				</header>
				{/* Without a tab list, a focusable named panel can swallow the
				    path and static file names in Android's accessibility tree. */}
				<Tabs.Panel
					value="files"
					keepMounted
					className="scroll fileTree"
					{...(!showCommands && { role: "region", tabIndex: phone ? undefined : 0 })}
					aria-label={tr("项目目录")}
					onContextMenu={(e) => e.preventDefault()}
				>
					<Problem error={contextError} />
					<div
						className="actions treeRoot"
						title={project.path}
						data-popup-open={contextTarget?.relative === "" ? "" : undefined}
						onContextMenu={(e) => openContextMenu(e, "", true)}
					>
						<Icon name="folder" />
						<span className="clip">{project.name}</span>
					</div>
					{phone && (
						<bdi className="phonePath" dir="ltr" onContextMenu={(e) => e.stopPropagation()}>
							{project.path}
						</bdi>
					)}
					<Directory
						id={id}
						activeMenuPath={contextTarget?.relative}
						onContextMenu={openContextMenu}
					/>
					<Menu.Root
						open={!!contextTarget}
						onOpenChange={(open) => {
							if (!open) setContextTarget(undefined);
						}}
					>
						<Menu.Portal>
							<Menu.Positioner
								className="over"
								anchor={menuAnchor}
								side="bottom"
								align="start"
								sideOffset={2}
							>
								<Menu.Popup className="menu goalMenu">
									{isTauri() && contextTarget && (
										<>
											<Menu.Item
												className="option"
												onClick={() => {
													void invoke("reveal_path", {
														path: menuFullPath,
														folder: contextTarget.folder,
													}).catch(setContextError);
												}}
											>
												<Icon name="external" />
												{"macos" in document.documentElement.dataset
													? tr("在访达中打开")
													: tr("在文件管理器中打开")}
											</Menu.Item>
											<Menu.Separator />
										</>
									)}
									<Menu.Item className="option" onClick={() => void copyPath(menuFullPath)}>
										<Icon name="copy" />
										{tr("复制路径")}
									</Menu.Item>
									{contextTarget?.relative && (
										<Menu.Item className="option" onClick={() => void copyPath(menuLocal)}>
											<Icon name="link" />
											{tr("复制相对路径")}
										</Menu.Item>
									)}
								</Menu.Popup>
							</Menu.Positioner>
						</Menu.Portal>
					</Menu.Root>
				</Tabs.Panel>
				{showCommands && (
					<Tabs.Panel value="commands" keepMounted className="commands">
						<Commands
							visible={commands}
							project={id}
							tasks={tasks.data ?? []}
							runs={runs.data ?? []}
							error={tasks.error || runs.error}
						/>
					</Tabs.Panel>
				)}
			</Tabs.Root>
		</aside>
	);
}
function Commands({
	visible,
	project,
	tasks,
	runs,
	error,
}: {
	visible: boolean;
	project: string;
	tasks: Task[];
	runs: Run[];
	error: unknown;
}) {
	const [selected, select] = useState<string>();
	const latest = [...runs].sort((a, b) => b.started - a.started);
	const current =
		latest.find((r) => r.id === selected) ??
		(selected === undefined ? (latest.find(active) ?? latest[0]) : undefined);
	const byID = new Map(runs.map((r) => [r.id, r]));
	const selectedTask = tasks.find((t) => t.id === current?.id);
	const groups = new Map<string, Task[]>();
	for (const task of tasks) {
		if (!groups.has(task.module)) groups.set(task.module, []);
		groups.get(task.module)!.push(task);
	}
	const launch = ["dev", "start"]
		.map((op) => groups.get("")?.find((t) => t.operation === op && !t.interactive))
		.find(Boolean);
	const action = useMutation({
		mutationFn: ({ id, stop }: { id: string; stop: boolean }) =>
			api(stop ? "/projects/stop" : "/projects/run", { project, id }),
		onSuccess: (_, v) => {
			select(v.id);
			void client.invalidateQueries({ queryKey: ["runs", project] });
		},
	});
	function control(id: string, shortcut = false) {
		const run = byID.get(id);
		const stop = active(run);
		const label = stop
			? tr("停止")
			: shortcut
				? tr("启动 %@", launch?.operation ?? "")
				: tr("运行");
		return (
			<Button
				className={shortcut ? "secondary" : "icon"}
				aria-label={label + " " + id}
				tip={shortcut ? id : label + " " + id}
				busy={(action.isPending && action.variables.id === id) || run?.status === "stopping"}
				onClick={() => action.mutate({ id, stop })}
			>
				<Icon name={stop ? "stop" : "play"} />
				{shortcut && label}
			</Button>
		);
	}
	const log = useRef<HTMLPreElement>(null);
	const follow = useRef(true);
	useEffect(() => {
		follow.current = true;
	}, [current?.started]);
	useEffect(() => {
		if (visible && log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
	}, [visible, current?.output, current?.started]);
	const missing = runs.filter((r) => !tasks.some((t) => t.id === r.id));
	return (
		<>
			<Problem error={error || action.error} />
			<div className="scroll taskList">
				{!error && !tasks.length && <p className="muted">{tr("工作区尚未配置命令")}</p>}
				{[...groups]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([name, items]) => (
						<section key={name}>
							<h3 className="actions">
								<Icon name={name ? "branch" : "terminal"} />
								<span className="clip" title={name}>
									{name || tr("工作区")}
								</span>
								{!name && launch && <span className="push">{control(launch.id, true)}</span>}
							</h3>
							{items.map((t) => {
								const r = byID.get(t.id);
								const line = (
									<>
										<code className="clip">{command(t)}</code>
										{r && (
											<small className="push taskStatus" data-status={r.status}>
												{active(r) && <Loader />}
												{result(r)}
											</small>
										)}
									</>
								);
								return (
									<div className="taskRow" key={t.id} title={command(t)}>
										{r ? (
											<button
												className="nav"
												aria-current={current?.id === t.id}
												onClick={() => select(t.id)}
											>
												{line}
											</button>
										) : (
											<div className="actions">{line}</div>
										)}
										{t.interactive ? (
											<small>{tr("仅终端")}</small>
										) : (
											t.id !== launch?.id && control(t.id)
										)}
									</div>
								);
							})}
						</section>
					))}
				{missing.map((r) => (
					<div className="taskRow" key={r.id}>
						<button className="nav" onClick={() => select(r.id)}>
							<span className="clip">{r.id}</span>
							<small>{result(r)}</small>
						</button>
						{active(r) && control(r.id)}
					</div>
				))}
			</div>
			{current && (
				<div className="taskOutput">
					<div className="actions">
						<Icon name="terminal" />
						<span className="clip">{selectedTask ? command(selectedTask) : current.id}</span>
						<small className="taskStatus" data-status={current.status}>
							{result(current)}
						</small>
						<span className="push" />
						{active(current) && current.id !== launch?.id && control(current.id)}
						<Action name="close" label={tr("收起输出")} run={() => select("")} />
					</div>
					<pre
						className="scroll"
						tabIndex={0}
						role="region"
						aria-label={tr("命令输出")}
						ref={log}
						onScroll={(e) => {
							const el = e.currentTarget;
							follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 16;
						}}
					>
						{current.output || (active(current) ? tr("等待输出…") : tr("没有输出"))}
					</pre>
				</div>
			)}
		</>
	);
}
