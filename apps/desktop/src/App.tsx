import { tr, useLanguage } from "./i18n";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { api, subscribe, workspaceState } from "./api";
import { phone } from "./phone/bridge";
import { ForgetComputer, PairedComputer } from "./phone/Session";
import { FolderPicker } from "./phone/FolderPicker";
import { Action, Button, Icon, isIMEEvent, Loader, Problem, Reveal, Sheet, Tip } from "./ui";
import { GoalForm } from "./goals/GoalForm";
import { ProjectForm } from "./projects/ProjectForm";
import { Structure } from "./projects/Structure";
import { Navigator } from "./projects/Navigator";
import { Details, turnDayKey } from "./goals/Details";
import { TurnDetail, type CommentTarget } from "./goals/Turn";
import { Comments } from "./goals/Comments";
import { CommentDrafts } from "./goals/CommentDrafts";
import { Settings } from "./settings/Settings";
import mark from "./one.svg";

type Modal = "open" | "create" | "goal" | "edit" | "";
type TurnLocation = {
	turnId: string;
	sourceId: string;
	discussion?: { target?: CommentTarget };
	revealResolved?: boolean;
};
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
	const [pendingGoal, setPendingGoal] = useState("");
	const [target, setTarget] = useState<CommentTarget>();
	const [{ turnId, sourceId, discussion, revealResolved }, setTurn] = useState<TurnLocation>({
		turnId: "",
		sourceId: "",
	});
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
	const state = useQuery({
		queryKey: ["state", project],
		queryFn: ({ signal }) => workspaceState(project, signal),
	});
	// Empty projects have no goal list, leaving more room for a docked sidebar.
	const overlay = useSyncExternalStore(subscribeLayout, () =>
		state.data?.goals.length ? compactWindow.matches : narrowWindow.matches,
	);
	const isSideOverlay = useSyncExternalStore(subscribeLayout, () => sideWindow.matches);
	useEffect(() => {
		if (!isSideOverlay && side) setSide(false);
	}, [isSideOverlay, side]);
	const panel = pane === "auto" ? (overlay ? "closed" : "comments") : pane;
	const drawer = overlay && panel !== "closed";
	const opener = useRef<HTMLButtonElement | null>(null);
	const commentButton = useRef<HTMLButtonElement>(null);
	const wasDrawer = useRef(false);
	const returningRun = useRef("");
	useEffect(() => {
		const runId = returningRun.current;
		returningRun.current = "";
		if (runId) opener.current = commentButton.current;
		// Resizing can undock or dock the same editor without closing it.
		if (wasDrawer.current && panel === "closed") opener.current?.focus();
		wasDrawer.current = drawer;
		const origin = document.activeElement;
		const fromToolbar = panel === "comments" && origin === commentButton.current;
		if (!drawer && !fromToolbar && !runId) return;
		const pane = document.querySelector<HTMLElement>('.rightPane[data-open="true"]');
		if (!pane || (!runId && pane.contains(origin))) return;
		const list = (fromToolbar || runId) && pane.querySelector<HTMLElement>(".discussion[tabindex]");
		const first = list || pane.querySelector<HTMLElement>(".rightPaneClose");
		// WebKit can still hide the opening pane for one frame. Respect any intervening focus.
		const focus = () => {
			if (document.activeElement !== origin) return;
			// The execution button can move from the request to its reply during the run.
			const run = runId && document.getElementById("comment-run-" + runId);
			if (run) run.scrollIntoView({ block: "center" });
			(run || first)?.focus({ preventScroll: true });
		};
		let frame = requestAnimationFrame(() => {
			if (getComputedStyle(pane).visibility === "hidden") frame = requestAnimationFrame(focus);
			else focus();
		});
		return () => cancelAnimationFrame(frame);
	}, [drawer, panel, turnId]);
	const closePanel = useCallback(() => {
		if (!drawer && panel === "comments" && document.activeElement?.closest(".comments")) {
			commentButton.current?.focus({ preventScroll: true });
		}
		setPanel("closed");
	}, [drawer, panel]);
	useEffect(subscribe, []);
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
				else if (drawer || (!phone && panel !== "closed")) closePanel();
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
	}, [modal, settings, side, drawer, panel, narrowList, closePanel]);
	const selectProject = (id: string) => {
		localStorage.setItem("project", id);
		setProject(id);
		setTarget(undefined);
		setSelected("");
		setPendingGoal("");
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
	});
	const resetRetry = retryGoal.reset;
	function retryTurn(id: string) {
		// Only the original turn's observer may navigate after a delayed retry.
		retryGoal.mutate(id, { onSuccess: () => setTurn({ turnId: "", sourceId: "" }) });
	}
	const close = () => {
		show("");
		setEditingGoalId("");
	};
	const d = state.data;
	// Only the desktop uses a local chooser. A phone can lose its grant mid-form.
	const root = phone ? (d?.mobile?.root ?? "") : undefined;
	const mayAdd = !phone || !!root;
	const arriving = pendingGoal ? d?.goals.find((g) => g.id === pendingGoal) : undefined;
	const goal =
		arriving ??
		d?.goals.find((g) => g.id === selected) ??
		d?.goals.find((g) => g.status === "active") ??
		d?.goals.find((g) => g.status === "resting") ??
		d?.goals[0];
	const savedReply = discussion?.target?.thread;
	// Pin the initial choice across refreshes. A replacement must never render with
	// the previous goal's quote or focus ID, even if both use the same KR key.
	if (d && selected !== (goal?.id ?? "")) {
		setSelected(goal?.id ?? "");
		if (arriving) setPendingGoal("");
		setTarget(undefined);
		setTurn({ turnId: "", sourceId: "" });
		if (pane === "comments" || pane === "auto") setPanel("closed");
	} else if (
		d &&
		savedReply &&
		!d.comments.some((c) => c.goal === goal?.id && c.id === savedReply && !c.resolved)
	) {
		// Keep the return route and draft, but reopening a thread must not resume its reply.
		setTurn({ turnId, sourceId, discussion: {} });
	}
	const editingGoal =
		modal === "edit" && d ? d.goals.find((g) => g.id === editingGoalId) : undefined;
	useEffect(() => {
		if (modal === "edit" && d && !editingGoal) {
			show("");
			setEditingGoalId("");
		}
	}, [modal, d, editingGoal]);
	const entry = d ? d.turns.find((p) => p.id === turnId && p.goal === goal?.id) : undefined;
	// The comment that started a run belongs to the goal, not to the run's own discussion.
	const trigger =
		entry?.source === "comment" && entry.commentId
			? d?.comments.find((c) => c.goal === entry.goal && c.id === entry.commentId)
			: undefined;
	const thread = trigger?.thread
		? d?.comments.find((c) => c.goal === trigger.goal && c.id === trigger.thread)
		: trigger;
	const quoted = thread?.okrTarget;
	useLayoutEffect(() => resetRetry, [goal?.id, entry?.id, resetRetry]);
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
	if (!d)
		return (
			<div className={phone ? "empty phoneStatus scroll" : "empty"} data-tauri-drag-region>
				{state.error ? (
					<>
						{phone && <PairedComputer />}
						{phone ? <Problem error={state.error} /> : <h1>{tr("无法连接本地服务")}</h1>}
						<Button busy={state.isFetching} className="secondary" onClick={() => state.refetch()}>
							{tr("重试连接")}
						</Button>
						{phone && <ForgetComputer />}
					</>
				) : (
					<Loader />
				)}
			</div>
		);
	const current = d.projects.find((p) => p.id === d.project);
	const filesOpen = panel === "files";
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
		if (discussion && thread?.okrTarget) {
			returningRun.current = entry.id;
			setTurn({ turnId: "", sourceId: "", revealResolved: !!thread.resolved });
			setTarget(discussion.target && { ...discussion.target, focus: false });
			setPanel("comments");
			setList(false);
			return;
		}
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
	function select(
		id: string,
		round = "",
		tab: "body" | "tools" = "body",
		origin = "",
		fromDiscussion = false,
	) {
		// A locally created goal can be selected before it reaches the snapshot.
		const available = d?.goals.some((g) => g.id === id);
		setPendingGoal(available ? "" : id);
		if (available) setSelected(id);
		setTarget(undefined);
		setTurn({
			turnId: round,
			sourceId: origin,
			discussion: fromDiscussion ? { target } : undefined,
		});
		setTurnTab(tab);
		setList(false);
		const hasOpenTurnComments =
			!!round &&
			!!d?.comments.some((c) => c.goal === id && !c.thread && !c.resolved && c.turnId === round);
		setPanel(hasOpenTurnComments ? "auto" : "closed");
	}
	function comment(next?: CommentTarget) {
		opener.current = commentButton.current;
		// The default goal can be visible on desktop before any explicit selection.
		setList(false);
		if (next) setTarget(next);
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
				ref={commentButton}
				className="commentToggle"
				aria-label={tr("评论")}
				tip={tr("评论")}
				aria-pressed={commentsOpen}
				onClick={() => (commentsOpen ? closePanel() : comment())}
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
	const projectButtons = mayAdd && (
		<>
			<button className={!current ? "primary" : "nav"} onClick={() => show("create")}>
				<Icon name="plus" />
				{tr("新建项目")}
			</button>
			<Button
				busy={pick.isPending}
				className={!current ? "secondary" : "nav"}
				onClick={openProject}
			>
				<Icon name="folder" />
				{tr("打开项目")}
			</Button>
		</>
	);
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
		<>
			<Reveal open={settings} className="settingsLayer">
				<Settings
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
														{tr("打开项目")}
													</Menu.Item>
													<Menu.Item className="option" onClick={() => show("create")}>
														<Icon name="plus" />
														{tr("新建项目")}
													</Menu.Item>
												</Menu.Popup>
											</Menu.Positioner>
										</Menu.Portal>
									</Menu.Root>
								)}
							</span>
						</div>
						<nav className="scroll padded">
							{d.projects.map((p) => (
								<button
									key={p.id}
									title={p.path}
									className="nav"
									aria-current={p.id === current.id}
									onClick={() => selectProject(p.id)}
								>
									<Icon name="folder" />
									<span className="clip">{p.name}</span>
									{p.running && (
										<span title={tr("命令运行中")}>
											<Loader />
										</span>
									)}
									{p.total > 0 && (
										<small
											className="push"
											title={tr("%@ 个活跃，共 %@ 个目标", p.active, p.total)}
										>
											{p.active}/{p.total}
										</small>
									)}
								</button>
							))}
						</nav>
						<div className="padded settingsLink">{settingsButton}</div>
					</aside>
				)}
				{!current ? (
					<section className="first scroll" data-tauri-drag-region>
						<div className="welcome">
							<img className="brand" src={mark} alt="" />
							<h1>One IDE</h1>
							<p>
								{!phone
									? tr("从本地打开项目，或用 One CLI 创建新项目。")
									: mayAdd
										? tr("选择项目目录")
										: tr("请在电脑的「设置 → 手机连接」中为这台手机选择项目目录。")}
							</p>
							<div className="actions">{projectButtons}</div>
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
											quoted={quoted}
											board={goal.okr}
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
													? () => retryTurn(goal.id)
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
							view={(id, tab, fromDiscussion) => select(goal.id, id, tab, "", fromDiscussion)}
							revealResolved={revealResolved}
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
							allowCommands={!phone || !!d.mobile?.commands}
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
				<Reveal open={state.isError} className="offlineLayer">
					<Button busy={state.isFetching} className="offline" onClick={() => state.refetch()}>
						{phone ? tr("连接中断，正在重连…") : tr("本地服务连接中断，重试")}
					</Button>
				</Reveal>
			</main>
		</>
	);
}
