import { tr } from "../i18n";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, client, type Goal, type GoalArtifact, type Project } from "../api";
import { phone } from "../phone/bridge";
import { Action, Button, Icon, Loader, Problem, Reveal, date } from "../ui";
import { FileMark } from "./FileMark";
import { FilePreview, type PreviewTarget } from "./FilePreview";

type ContextMenuHandler = (
	e: ReactMouseEvent,
	relative: string,
	folder: boolean,
	artifact?: GoalArtifact,
) => void;
type ContextTarget = {
	relative: string;
	folder: boolean;
	artifact?: GoalArtifact;
	x: number;
	y: number;
};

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
	previewPath,
	onOpenFile,
	onContextMenu,
}: {
	id: string;
	path?: string;
	activeMenuPath?: string;
	previewPath?: string;
	onOpenFile: (relative: string) => void;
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
								previewPath={previewPath}
								onOpenFile={onOpenFile}
								onContextMenu={onContextMenu}
							/>
						) : item.link ? (
							<div
								className="fileLine"
								title={relative}
								data-popup-open={activeMenuPath === relative ? "" : undefined}
								onContextMenu={(e) => onContextMenu(e, relative, false)}
							>
								<Icon name="link" />
								<span className="clip">{item.name}</span>
							</div>
						) : (
							<button
								type="button"
								className="nav fileLine"
								title={relative}
								aria-current={previewPath === relative ? "true" : undefined}
								data-popup-open={activeMenuPath === relative ? "" : undefined}
								onClick={() => onOpenFile(relative)}
								onContextMenu={(e) => onContextMenu(e, relative, false)}
							>
								<FileMark name={item.name} />
								<span className="clip">{item.name}</span>
							</button>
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
	previewPath,
	onOpenFile,
	onContextMenu,
}: {
	id: string;
	path: string;
	name: string;
	activeMenuPath?: string;
	previewPath?: string;
	onOpenFile: (relative: string) => void;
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
					previewPath={previewPath}
					onOpenFile={onOpenFile}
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

function fileBaseName(path: string) {
	const parts = path.split("/");
	return parts[parts.length - 1] || path;
}

export function Structure({
	project,
	goal,
	goals,
	close,
	allowCommands,
	onJumpTurn,
}: {
	project: Project;
	goal?: Goal;
	goals: Goal[];
	close: () => void;
	allowCommands: boolean;
	onJumpTurn?: (turn: number) => void;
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
				client.invalidateQueries({ queryKey: ["state"] }),
				allowCommands && tasks.refetch(),
				allowCommands && runs.refetch(),
			]);
		},
	});
	const removeArtifact = useMutation({
		mutationFn: (item: GoalArtifact) =>
			api("/artifacts/delete", { id: item.goal, path: item.path }),
		onSuccess: (_, item) => {
			setPreview((prev) =>
				prev?.artifact?.goal === item.goal && prev.artifact.path === item.path ? undefined : prev,
			);
		},
	});

	const goalArtifacts = useMemo(() => goal?.artifacts ?? [], [goal?.artifacts]);
	const otherArtifacts = useMemo(() => {
		const goalTitles = new Map(goals.map((g) => [g.id, g.title]));
		const list: { item: GoalArtifact; goalTitle: string }[] = [];
		for (const g of goals) {
			if (g.id === goal?.id) continue;
			for (const item of g.artifacts ?? []) {
				list.push({ item, goalTitle: goalTitles.get(g.id) ?? "" });
			}
		}
		list.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
		return list;
	}, [goals, goal?.id]);
	const allArtifacts = useMemo(
		() => [...goalArtifacts, ...otherArtifacts.map((x) => x.item)],
		[goalArtifacts, otherArtifacts],
	);
	const totalArtifacts = allArtifacts.length;

	const showCommands =
		allowCommands && (tasks.data != null || tasks.isError || !!runs.data?.length);
	const [tab, setTab] = useState<"artifacts" | "files" | "commands">(() =>
		totalArtifacts > 0 ? "artifacts" : "files",
	);
	const hadArtifacts = useRef(totalArtifacts > 0);
	useEffect(() => {
		const nowHas = totalArtifacts > 0;
		if (!hadArtifacts.current && nowHas && tab === "files") {
			setTab("artifacts");
		}
		hadArtifacts.current = nowHas;
	}, [totalArtifacts, tab]);

	const activeTab = !showCommands && tab === "commands" ? "files" : tab;
	const [contextTarget, setContextTarget] = useState<ContextTarget>();
	const [contextError, setContextError] = useState<unknown>();
	const [preview, setPreview] = useState<PreviewTarget>();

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

	function openContextMenu(
		e: ReactMouseEvent,
		relative: string,
		folder: boolean,
		artifact?: GoalArtifact,
	) {
		e.preventDefault();
		e.stopPropagation();
		setContextError(undefined);
		setContextTarget({ relative, folder, artifact, x: e.clientX, y: e.clientY });
	}

	async function copyPath(value: string) {
		try {
			await navigator.clipboard.writeText(value);
		} catch {
			setContextError(tr("无法复制路径"));
		}
	}

	function openArtifact(item: GoalArtifact) {
		setPreview({ path: item.path, title: item.title, artifact: item });
	}

	const previewIndex = preview?.artifact
		? allArtifacts.findIndex(
				(a) => a.goal === preview.artifact?.goal && a.path === preview.artifact?.path,
			)
		: -1;

	function renderArtifactRow(item: GoalArtifact, extraGoalTitle?: string) {
		const isCurrent =
			preview?.artifact?.goal === item.goal && preview?.artifact?.path === item.path;
		const name = fileBaseName(item.path);
		return (
			<button
				key={item.goal + ":" + item.path}
				type="button"
				className="artifactRow"
				aria-current={isCurrent ? "true" : undefined}
				data-popup-open={
					contextTarget?.artifact?.goal === item.goal && contextTarget?.relative === item.path
						? ""
						: undefined
				}
				title={item.path}
				onClick={() => openArtifact(item)}
				onContextMenu={(e) => openContextMenu(e, item.path, false, item)}
			>
				<span className="artifactIcon">
					<FileMark name={name} />
				</span>
				<span className="artifactBody">
					<span className="artifactTop">
						<span className="artifactTitle clip">{item.title}</span>
						{item.turn > 0 && <span className="artifactTurn">#{item.turn}</span>}
					</span>
					{item.summary && <span className="artifactSummary clip">{item.summary}</span>}
					<span className="artifactMeta">
						<span className="artifactPath clip">{item.path}</span>
						<span className="artifactTime">
							{extraGoalTitle ? extraGoalTitle : date(item.updatedAt)}
						</span>
					</span>
				</span>
			</button>
		);
	}

	return (
		<aside className="workspace" aria-label={tr("产物与目录")}>
			<Tabs.Root
				value={activeTab}
				onValueChange={(next) => setTab(next as "artifacts" | "files" | "commands")}
				className="workspaceBody"
			>
				<header data-tauri-drag-region="deep">
					<Tabs.List className="tabs" aria-label={tr("项目工具")} activateOnFocus>
						<Tabs.Tab value="artifacts">
							<span>{tr("产物")}</span>
							{totalArtifacts > 0 && <span className="tabCount">{totalArtifacts}</span>}
						</Tabs.Tab>
						<Tabs.Tab value="files">{tr("文件")}</Tabs.Tab>
						{showCommands && <Tabs.Tab value="commands">One CLI</Tabs.Tab>}
					</Tabs.List>
					<div className="actions push">
						{tasks.isLoading && <Loader />}
						<Action
							name="regenerate"
							label={tr("刷新产物、目录和命令")}
							busy={refresh.isPending}
							run={() => {
								setContextError(undefined);
								refresh.mutate();
							}}
						/>
						<Action name="close" className="rightPaneClose" label={tr("收起右侧栏")} run={close} />
					</div>
				</header>

				<Tabs.Panel
					value="artifacts"
					keepMounted
					className="scroll artifactsPane"
					aria-label={tr("目标产物")}
					onContextMenu={(e) => e.preventDefault()}
				>
					<Problem error={contextError || removeArtifact.error} />
					{totalArtifacts === 0 ? (
						<div className="artifactsEmpty">
							<Icon name="artifact" />
							<p>{tr("暂未记录产物")}</p>
							<span>
								{tr("Agent 在推进中生成的文档、音频、视频、页面等关键文件会汇总在这里。")}
							</span>
							<Button type="button" className="secondary" onClick={() => setTab("files")}>
								<Icon name="folder" />
								{tr("浏览项目文件")}
							</Button>
						</div>
					) : (
						<>
							{goal && (
								<section className="artifactSection">
									{otherArtifacts.length > 0 && (
										<h3 className="artifactSectionHeading">{tr("当前目标")}</h3>
									)}
									{goalArtifacts.length > 0 ? (
										<div className="artifactList">
											{goalArtifacts.map((item) => renderArtifactRow(item))}
										</div>
									) : (
										<p className="artifactQuiet">{tr("当前目标暂未记录产物")}</p>
									)}
								</section>
							)}
							{otherArtifacts.length > 0 && (
								<section className="artifactSection">
									<h3 className="artifactSectionHeading">
										{goal ? tr("项目其他产物") : tr("项目产物")}
									</h3>
									<div className="artifactList">
										{otherArtifacts.map(({ item, goalTitle }) =>
											renderArtifactRow(item, goalTitle),
										)}
									</div>
								</section>
							)}
						</>
					)}
				</Tabs.Panel>

				{/* Keep the path exposed separately in Android's accessibility tree. */}
				<Tabs.Panel
					value="files"
					keepMounted
					className="scroll fileTree"
					{...(phone && { tabIndex: undefined })}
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
						previewPath={preview?.path}
						onOpenFile={(relative) => setPreview({ path: relative })}
						onContextMenu={openContextMenu}
					/>
				</Tabs.Panel>

				{showCommands && (
					<Tabs.Panel value="commands" keepMounted className="commands">
						<Commands
							visible={activeTab === "commands"}
							project={id}
							tasks={tasks.data ?? []}
							runs={runs.data ?? []}
							error={tasks.error || runs.error}
						/>
					</Tabs.Panel>
				)}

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
								{contextTarget && !contextTarget.folder && (
									<>
										<Menu.Item
											className="option"
											onClick={() =>
												setPreview({
													path: contextTarget.relative,
													title: contextTarget.artifact?.title,
													artifact: contextTarget.artifact,
												})
											}
										>
											<Icon name="eye" />
											{tr("预览")}
										</Menu.Item>
										<Menu.Separator />
									</>
								)}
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
								{contextTarget?.artifact && (
									<>
										<Menu.Separator />
										<Menu.Item
											className="option dangerOption"
											onClick={() => removeArtifact.mutate(contextTarget.artifact!)}
										>
											<Icon name="trash" />
											{tr("移出产物列表")}
										</Menu.Item>
									</>
								)}
							</Menu.Popup>
						</Menu.Positioner>
					</Menu.Portal>
				</Menu.Root>
			</Tabs.Root>

			{preview && (
				<FilePreview
					project={project}
					target={preview}
					onClose={(missing) => {
						setPreview(undefined);
						if (missing) {
							const parent = preview.path.split("/").slice(0, -1).join("/");
							void client.invalidateQueries({ queryKey: ["tree", id, parent], exact: true });
						}
					}}
					hasPrev={previewIndex > 0}
					hasNext={previewIndex >= 0 && previewIndex < allArtifacts.length - 1}
					onNavigate={
						previewIndex >= 0
							? (dir) => {
									const next = allArtifacts[previewIndex + dir];
									if (next) openArtifact(next);
								}
							: undefined
					}
					onJumpTurn={
						preview.artifact && preview.artifact.goal === goal?.id && onJumpTurn
							? onJumpTurn
							: undefined
					}
				/>
			)}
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
