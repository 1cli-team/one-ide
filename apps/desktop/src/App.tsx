import { tr, useLanguage } from "./i18n";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { Menu } from "@base-ui/react/menu";
import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { api, currentForeground, subscribe, workspaceState } from "./api";
import { ApiError } from "./apiError";
import { AppBuild } from "./AppBuild";
import { phone } from "./phone/bridge";
import {
	ForgetComputer,
	PhoneAccess,
	PhoneAccessIssue,
	PhoneProjectAccess,
	PhoneReconnect,
} from "./phone/Session";
import { FolderPicker } from "./phone/FolderPicker";
import { Action, Button, Icon, isIMEEvent, Loader, Problem, Reveal, Sheet, Tip } from "./ui";
import { GoalForm } from "./goals/GoalForm";
import { ProjectForm } from "./projects/ProjectForm";
import { Structure } from "./projects/Structure";
import { Navigator, ProjectList } from "./projects/Navigator";
import { Details, turnDayKey } from "./goals/Details";
import { TurnDetail, type CommentTarget } from "./goals/Turn";
import { Comments } from "./goals/Comments";
import { CommentDrafts } from "./goals/CommentDrafts";
import { Settings } from "./settings/Settings";
import mark from "./one.svg";

type Modal = "open" | "create" | "goal" | "edit" | "";
const compactWindow = matchMedia("(max-width: 1199px)");
const sideWindow = matchMedia("(max-width: 939px)");
const narrowWindow = matchMedia("(max-width: 680px)");
function subscribeLayout(update: () => void) {
	compactWindow.addEventListener("change", update);
	sideWindow.addEventListener("change", update);
	narrowWindow.addEventListener("change", update);
	return () => {
		compactWindow.removeEventListener("change", update);
		sideWindow.removeEventListener("change", update);
		narrowWindow.removeEventListener("change", update);
	};
}

export default function App() {
	useLanguage();
	const [project, setProject] = useState(localStorage.getItem("project") || "");
	const [pane, setPanel] = useState<"files" | "comments" | "closed" | "auto">("closed");
	const [selected, setSelected] = useState("");
	const [target, setTarget] = useState<CommentTarget>();
	const [{ turnId, sourceId }, setTurn] = useState({ turnId: "", sourceId: "" });
	const [turnTab, setTurnTab] = useState<"body" | "tools">("body");
	const turnBack = useRef<HTMLButtonElement>(null);
	const [showCommentTurns, setShowCommentTurns] = useState<Record<string, boolean>>({});
	const [dayOpen, setDayOpen] = useState<Record<string, boolean>>({});
	const [modal, show] = useState<Modal>("");
	const [editingGoalId, setEditingGoalId] = useState("");
	const [settings, setSettings] = useState(false);
	const [collapsed, setCollapsed] = useState(false);
	const [side, setSide] = useState(false);
	const [narrowList, setList] = useState(true);
	const foreground = useSyncExternalStore(subscribe, currentForeground);
	const snapshot = useQuery({
		queryKey: ["state", project],
		queryFn: ({ signal }) => workspaceState(project, signal),
		// Pairing can finish in the background. Wait for the phone to return
		// before loading projects, even on the very first workspace request.
		enabled: foreground !== null,
	});
	const d = snapshot.data?.state;
	// Empty projects have no goal list, leaving more room for a docked sidebar.
	const overlay = useSyncExternalStore(subscribeLayout, () =>
		d?.goals.length ? compactWindow.matches : narrowWindow.matches,
	);
	const isSideOverlay = useSyncExternalStore(subscribeLayout, () => sideWindow.matches);
	useEffect(() => {
		if (!isSideOverlay && side) setSide(false);
	}, [isSideOverlay, side]);
	const panel = pane === "auto" ? (overlay ? "closed" : "comments") : pane;
	const drawer = overlay && panel !== "closed";
	const opener = useRef<HTMLButtonElement | null>(null);
	useEffect(() => {
		if (!drawer) return;
		const button = opener.current;
		document.querySelector<HTMLElement>('.rightPane[data-open="true"] .rightPaneClose')?.focus();
		return () => button?.focus();
	}, [drawer, panel]);
	function manage() {
		setSide(false);
		setSettings(true);
	}
	useEffect(() => {
		const shortcut = (event: KeyboardEvent) => {
			if (isIMEEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (document.querySelector('[role="dialog"]')) return;
				if (settings) setSettings(false);
				else if (modal) return;
				else if (side) setSide(false);
				else if (drawer || (!phone && panel !== "closed")) setPanel("closed");
				else if (!phone) return;
				else if (!narrowList && turnBack.current) turnBack.current.click();
				else if (!narrowList && narrowWindow.matches) setList(true);
				else return;
				event.preventDefault();
			} else if ((event.metaKey || event.ctrlKey) && event.key === "," && !modal) {
				event.preventDefault();
				manage();
			}
		};
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, [modal, settings, side, drawer, panel, narrowList]);
	const selectProject = (id: string) => {
		localStorage.setItem("project", id);
		setProject(id);
		setTarget(undefined);
		setSelected("");
		setTurn({ turnId: "", sourceId: "" });
		setSide(false);
		setPanel("closed");
		setList(true);
	};
	const pick = useMutation({
		mutationFn: async (remote?: { path: string; expectedRoot: string }) => {
			const destination = remote ?? { path: await open({ directory: true }) };
			if (destination.path !== null) selectProject((await api("/projects/open", destination)).id);
		},
	});
	const openProject = () => (phone ? show("open") : pick.mutate());
	const retryGoal = useMutation({
		mutationFn: (id: string) => api("/goals/start", { id }),
		onSuccess: () => setTurn({ turnId: "", sourceId: "" }),
	});
	const resetRetry = retryGoal.reset;
	const close = () => {
		show("");
		setEditingGoalId("");
	};
	// Resuming or switching to a cached project needs a fresh read. Regular
	// foreground polls can keep the confirmed controls available.
	const syncError = snapshot.error;
	const accessUnavailable = phone && syncError instanceof ApiError && syncError.status === 503;
	let accessIssue: string | undefined;
	if (phone) {
		if (accessUnavailable) accessIssue = syncError.message;
		else if (snapshot.isError) accessIssue = tr("连接中断，重连后将重新核对目录和命令权限。");
		else if (snapshot.data?.foreground !== foreground || !snapshot.isFetchedAfterMount)
			accessIssue = tr("正在核对目录和命令权限…");
	}
	// Only the desktop uses a local chooser. A phone can lose its grant mid-form.
	const root = phone ? (d?.mobile?.root ?? "") : undefined;
	const mayAdd = !phone || (!accessIssue && !!root);
	const goal = d
		? (d.goals.find((g) => g.id === selected) ??
			d.goals.find((g) => g.status === "active") ??
			d.goals.find((g) => g.status === "resting") ??
			d.goals[0])
		: undefined;
	const editingGoal =
		modal === "edit" && d ? d.goals.find((g) => g.id === editingGoalId) : undefined;
	useEffect(() => {
		if (modal === "edit" && d && !editingGoal) {
			show("");
			setEditingGoalId("");
		}
	}, [modal, d, editingGoal]);
	const entry = d ? d.turns.find((p) => p.id === turnId && p.goal === goal?.id) : undefined;
	useEffect(() => {
		resetRetry();
	}, [goal?.id, entry?.id, resetRetry]);
	const turns = useMemo(() => (d ? d.turns.filter((p) => p.goal === goal?.id) : []), [d, goal?.id]);
	const commentsOpen = !!goal && panel === "comments";
	const comments = useMemo(
		() =>
			d ? d.comments.filter((c) => c.goal === goal?.id && (!entry || c.turnId === entry.id)) : [],
		[d, goal?.id, entry?.id],
	);
	const anchors = useMemo(
		() =>
			comments
				.filter((c) => !c.thread && !c.resolved)
				.map((c) => ({ ...c, active: commentsOpen && target?.thread === c.id })),
		[comments, commentsOpen, target?.thread],
	);
	// Let a tap join an automatic poll without cancelling it. Only a user
	// request should put the reconnect control into its busy state.
	const [retrying, startRetry] = useTransition();
	const retryStatus = accessUnavailable ? tr("正在重试…") : tr("正在重连电脑");
	const retryConnection = {
		busy: retrying,
		"aria-label": retrying && phone ? retryStatus : undefined,
		onClick: () =>
			startRetry(async () => {
				await snapshot.refetch({ cancelRefetch: false });
			}),
	};
	const reconnect = (
		<Button className="secondary" {...retryConnection}>
			{accessUnavailable ? tr("立即重试") : tr("重试连接")}
		</Button>
	);
	if (!d)
		return (
			<div className={phone ? "empty phoneStatus scroll" : "empty"} data-tauri-drag-region>
				{/* A retry clears the query error. Keep the removal dialog mounted until connected. */}
				{snapshot.isFetched ? (
					<>
						{phone ? <PhoneReconnect error={snapshot.error} /> : <h1>{tr("无法连接本地服务")}</h1>}
						{reconnect}
						{phone && <ForgetComputer />}
					</>
				) : (
					<Loader />
				)}
			</div>
		);
	const current = d.projects.find((p) => p.id === d.project);
	// Keep the floating retry clear of the settings button on a narrow phone.
	const retryInProjects = phone && !!current && side && !drawer && !modal && snapshot.isError;
	const filesOpen = panel === "files";
	const closePanel = () => setPanel("closed");
	const dismiss = () => {
		setSide(false);
		closePanel();
	};
	const filesLabel = filesOpen ? tr("收起右侧栏") : tr("产物与目录");
	const artifactCount = goal?.artifacts?.length ?? 0;
	const filesButton = (
		<Button
			className={artifactCount > 0 ? "commentToggle filesToggle" : "icon filesToggle"}
			tip={filesLabel}
			aria-label={filesLabel}
			aria-expanded={filesOpen}
			aria-controls="projectTools"
			onClick={(event) => {
				opener.current = event.currentTarget;
				setPanel(filesOpen ? "closed" : "files");
			}}
		>
			<Icon name="sidebar" />
			{artifactCount > 0 && <span className="toolbarCount">{artifactCount}</span>}
		</Button>
	);
	function changeDay(key: string, open: boolean) {
		setDayOpen((prev) => (prev[key] === open ? prev : { ...prev, [key]: open }));
	}
	function returnToGoal() {
		if (!entry || !goal) return;
		if (!sourceId) {
			const includeComments = entry.source === "comment" || showCommentTurns[goal.id];
			const latest = turns.find((t) => includeComments || t.source !== "comment");
			const key = turnDayKey(entry);
			// Only reveal a hidden row. Keep automatic expansion following the newest day.
			if (!(dayOpen[key] ?? (latest && turnDayKey(latest) === key))) changeDay(key, true);
			if (entry.source === "comment") {
				setShowCommentTurns((prev) => ({ ...prev, [goal.id]: true }));
			}
		}
		select(goal.id, "", "body", sourceId || "row-" + entry.id);
	}
	function select(id: string, round = "", tab: "body" | "tools" = "body", origin = "") {
		setSelected(id);
		setTarget(undefined);
		setTurn({ turnId: round, sourceId: origin });
		setTurnTab(tab);
		setList(false);
		const hasOpenTurnComments =
			!!round &&
			!!d?.comments.some((c) => c.goal === id && !c.thread && !c.resolved && c.turnId === round);
		setPanel(hasOpenTurnComments ? "auto" : "closed");
	}
	function comment(next: CommentTarget) {
		opener.current = document.querySelector<HTMLButtonElement>(".commentToggle");
		setTarget(next);
		setPanel("comments");
	}
	const back = (
		<div className="mobile">
			<Action name="back" label={tr("返回列表")} run={() => setList(true)} />
		</div>
	);
	const tools = (
		<div className="actions detailActions">
			<Button
				className="commentToggle"
				aria-label={tr("评论")}
				tip={tr("评论")}
				aria-pressed={commentsOpen}
				onClick={(event) => {
					opener.current = event.currentTarget;
					setPanel(commentsOpen ? "closed" : "comments");
				}}
			>
				<Icon name="comment" />
				{anchors.length > 0 && <span className="toolbarCount">{anchors.length}</span>}
			</Button>
			{filesButton}
		</div>
	);
	const settingsButton = (
		<button
			className={current ? "nav" : undefined}
			onClick={manage}
			aria-keyshortcuts="Meta+, Control+,"
		>
			<Icon name="settings" />
			{tr("设置")}
		</button>
	);
	const newProjectLabel = tr("新建项目");
	const openProjectLabel = tr("打开项目");
	const menu = (
		<span className="compact">
			<Action
				name="sidebar"
				label={tr("展开项目列表")}
				run={() => {
					setCollapsed(false);
					setSide(isSideOverlay);
				}}
			/>
		</span>
	);
	return (
		<PhoneAccessIssue.Provider value={accessIssue}>
			<Reveal open={settings} className="settingsLayer">
				<Settings
					open={settings}
					agents={d.agents}
					projects={d.projects}
					mobile={d.mobile}
					close={() => setSettings(false)}
					backLabel={
						modal === "goal"
							? tr("返回新建目标")
							: modal === "edit"
								? tr("返回编辑目标")
								: current
									? tr("返回项目")
									: tr("返回首页")
					}
				/>
			</Reveal>
			<main
				inert={settings}
				className={[
					"layout",
					side ? "openSide" : "",
					overlay ? "overlayPane" : "",
					narrowList || !goal ? "showList" : "",
					filesOpen || commentsOpen ? "openPane" : "",
					collapsed ? "collapsed" : "",
				].join(" ")}
			>
				<button className="scrim" aria-label={tr("收起面板")} onClick={dismiss} />
				{current && (
					<aside className="projects" inert={drawer}>
						<header data-tauri-drag-region="deep">
							<span className="push">
								<Action
									name="sidebar"
									label={tr("收起项目列表")}
									run={() => {
										setSide(false);
										if (!isSideOverlay) setCollapsed(true);
									}}
								/>
							</span>
						</header>
						<div className="group projectGroup">
							<span>{tr("项目")}</span>
							<span className="actions push">
								{mayAdd && (
									<Menu.Root>
										<Tip label={tr("添加项目")}>
											<Menu.Trigger
												className="icon"
												aria-label={tr("添加项目")}
												disabled={pick.isPending}
											>
												<Icon name="plus" />
											</Menu.Trigger>
										</Tip>
										<Menu.Portal>
											<Menu.Positioner className="over" sideOffset={4} align="end">
												<Menu.Popup className="menu goalMenu" aria-label={tr("添加项目")}>
													<Menu.Item className="option" onClick={openProject}>
														<Icon name="folder" />
														{openProjectLabel}
													</Menu.Item>
													<Menu.Item className="option" onClick={() => show("create")}>
														<Icon name="plus" />
														{newProjectLabel}
													</Menu.Item>
												</Menu.Popup>
											</Menu.Positioner>
										</Menu.Portal>
									</Menu.Root>
								)}
							</span>
						</div>
						<ProjectList projects={d.projects} current={current.id} select={selectProject} />
						<div className="padded settingsLink">
							{phone && (
								<PhoneProjectAccess mobile={d.mobile} retry={retryInProjects && reconnect} />
							)}
							{settingsButton}
						</div>
					</aside>
				)}
				{!current ? (
					<section className="first scroll" data-tauri-drag-region>
						<div className="welcome">
							<img className="brand" src={mark} alt="" />
							{phone ? (
								<>
									<AppBuild heading />
									<PhoneAccess mobile={d.mobile} welcome />
								</>
							) : (
								<>
									<h1>One IDE</h1>
									<p>{tr("从本地打开项目，或用 One CLI 创建新项目。")}</p>
								</>
							)}
							{mayAdd && (
								<div className="actions" role="group" aria-label={tr("添加项目")}>
									<button
										className="primary"
										aria-label={newProjectLabel}
										onClick={() => show("create")}
									>
										<Icon name="plus" />
										{newProjectLabel}
									</button>
									<Button
										className="secondary"
										aria-label={openProjectLabel}
										busy={pick.isPending}
										onClick={openProject}
									>
										<Icon name="folder" />
										{openProjectLabel}
									</Button>
								</div>
							)}
							{settingsButton}
						</div>
					</section>
				) : (
					<Navigator
						inert={drawer}
						filesButton={filesButton}
						project={current}
						key={d.project}
						goals={d.goals}
						goal={goal}
						select={select}
						menu={menu}
						create={() => show("goal")}
					/>
				)}
				{current && goal && (
					<CommentDrafts key={goal.id}>
						<section className="detail" inert={drawer}>
							{entry ? (
								<>
									<header data-tauri-drag-region="deep">
										{back}
										<button ref={turnBack} className="crumb" onClick={returnToGoal}>
											<Icon name="chevron-left" />
											<span className="clip">{goal.title}</span>
										</button>
										{tools}
									</header>
									<article
										className="scroll"
										key={entry.id}
										tabIndex={0}
										aria-label={tr("轮次详情")}
									>
										<TurnDetail
											entry={entry}
											agent={goal.agent}
											comments={anchors}
											comment={comment}
											tab={turnTab}
											onTabChange={setTurnTab}
											onRetry={
												entry.id === turns[0]?.id &&
												(entry.status === "failed" || entry.status === "interrupted") &&
												!goal.busy &&
												goal.status !== "archived" &&
												d.agents.some(
													(a) =>
														a.name === goal.agent && a.version && !a.installing && !a.loggingIn,
												)
													? () => retryGoal.mutate(goal.id)
													: undefined
											}
											retrying={retryGoal.isPending}
											retryError={retryGoal.error}
										/>
									</article>
								</>
							) : (
								<Details
									key={goal.id}
									focusId={sourceId}
									back={back}
									tools={tools}
									installed={d.agents.some(
										(a) => a.name === goal.agent && a.version && !a.installing && !a.loggingIn,
									)}
									goal={goal}
									turns={turns}
									comments={anchors}
									comment={comment}
									dayOpen={dayOpen}
									onDayChange={changeDay}
									showComments={!!showCommentTurns[goal.id]}
									onShowCommentsChange={(next) =>
										setShowCommentTurns((prev) => ({ ...prev, [goal.id]: next }))
									}
									view={(id, origin) => select(goal.id, id, "body", origin)}
									edit={() => {
										setEditingGoalId(goal.id);
										show("edit");
									}}
									manage={manage}
									onDeleted={() => {
										setSelected("");
										setTurn({ turnId: "", sourceId: "" });
										setTarget(undefined);
										setPanel("closed");
									}}
								/>
							)}
						</section>
						<Comments
							goal={goal}
							entry={entry}
							items={comments}
							view={(id, tab) => select(goal.id, id, tab)}
							turns={turns}
							target={target}
							choose={comment}
							clear={() => setTarget(undefined)}
							open={commentsOpen}
							close={closePanel}
						/>
					</CommentDrafts>
				)}
				{current && (
					<Reveal open={filesOpen} className="rightPane toolsPane" id="projectTools">
						<Structure
							key={current.id}
							project={current}
							goal={goal}
							goals={d.goals}
							close={closePanel}
							allowCommands={!phone || (!accessIssue && !!d.mobile?.commands)}
							onJumpTurn={
								goal
									? (turnNumber) => {
											const match = turns.find((t) => t.turn === turnNumber);
											if (match) select(goal.id, match.id, "body");
										}
									: undefined
							}
						/>
					</Reveal>
				)}
				{modal === "open" && root !== undefined && (
					<FolderPicker
						root={root}
						close={close}
						choose={(path) => pick.mutate({ path, expectedRoot: root })}
					/>
				)}
				{modal === "create" && <ProjectForm root={root} close={close} select={selectProject} />}

				{current && (modal === "goal" || (modal === "edit" && editingGoal)) && (
					<GoalForm
						suspended={settings}
						manage={manage}
						project={current}
						goal={modal === "edit" ? editingGoal : undefined}
						agents={d.agents}
						close={close}
						select={select}
					/>
				)}

				{pick.error && (
					<Sheet title={tr("打开项目失败")} close={pick.reset}>
						<Problem error={pick.error} />
					</Sheet>
				)}
				<Reveal open={snapshot.isError && !retryInProjects} className="offlineLayer">
					<Button className="offline" {...retryConnection}>
						{accessUnavailable
							? tr("暂时无法核对授权，重试")
							: phone
								? tr("连接中断，正在重连…")
								: tr("本地服务连接中断，重试")}
					</Button>
				</Reveal>
			</main>
		</PhoneAccessIssue.Provider>
	);
}
