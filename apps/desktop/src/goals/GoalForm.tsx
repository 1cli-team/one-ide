import { tr } from "../i18n";
import { useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ApiError } from "../apiError";
import { submitWithAttachments, type Agent, type Goal, type Project } from "../api";
import { SessionControls, useSessionOptions } from "./SessionControls";
import {
	DraftAttachmentList,
	isImageMime,
	maxAttachments,
	useDraftAttachments,
} from "./attachments";
import { MentionInput, type MentionAttachment, type MentionInputHandle } from "./MentionInput";
import { Action, AgentMark, date, agentName, Icon, Button, Problem, Reveal, Sheet } from "../ui";

export function GoalForm({
	close,
	select,
	goal,
	suspended = false,
	manage,
	project,
	agents,
}: {
	close: () => void;
	select: (id: string) => void;
	goal?: Goal;
	suspended?: boolean;
	manage: () => void;
	project: Project;
	agents: Agent[];
}) {
	const [title, setTitle] = useState(goal?.title ?? "");
	const [prompt, setPrompt] = useState(goal?.prompt ?? "");
	const [removedIds, setRemovedIds] = useState<string[]>([]);
	const existingFiles = useMemo(
		() => goal?.attachments?.filter((item) => !removedIds.includes(item.id)) ?? [],
		[goal?.attachments, removedIds],
	);
	const removedFiles = goal?.attachments?.filter((item) => removedIds.includes(item.id)) ?? [];
	const attachments = useDraftAttachments(existingFiles.length);
	const picker = useRef<HTMLInputElement>(null);
	const promptEditor = useRef<MentionInputHandle>(null);

	const [agent, setAgent] = useState(goal?.agent ?? agents.find((a) => a.version)?.name ?? "Codex");
	const [enabled, toggle] = useState(goal ? !!goal.minutes : true);
	const [minutes, setMinutes] = useState(String(goal?.minutes || 30));
	const [customReminder, setReminder] = useState(goal?.reminder || undefined);
	const reminder =
		customReminder ??
		tr(
			"先核对当前 OKR，按证据继续推进。用 record_event 记录关键过程，用 upsert_key_result 更新实测结果，用 set_goal_summary 刷新现状和下一步。全部达标后继续复测和发现问题。",
		);
	const selected = agents.find((a) => a.name === agent);
	const installed = selected?.version && !selected.installing && !selected.loggingIn;
	const locked = !!(goal?.session || goal?.busy);
	const [cwd, setCwd] = useState(goal?.execution?.cwd ?? "");
	const [options, setOptions] = useState(goal?.execution?.options ?? {});
	const config = useSessionOptions(
		{ project: project.id, agent, path: cwd, id: goal?.id ?? "" },
		installed ? selected.version : "",
		options,
	);
	const totalFiles = existingFiles.length + attachments.drafts.length;

	const mentionAttachments = useMemo<MentionAttachment[]>(() => {
		const out: MentionAttachment[] = [];
		for (const att of existingFiles) {
			if (att.name) {
				out.push({ id: att.id, name: att.name, isImage: isImageMime(att.mime) });
			}
		}
		for (const f of attachments.drafts) {
			out.push({ id: f.id, name: f.name, isImage: f.isImage });
		}
		return out;
	}, [existingFiles, attachments.drafts]);

	const save = useMutation({
		mutationFn: (values: Record<string, unknown> & { send: boolean }) =>
			submitWithAttachments(
				goal ? "/goals/edit" : "/goals",
				{
					...values,
					removeAttachments: removedFiles.length ? removedFiles.map((a) => a.id) : undefined,
					// Older desktops only understand the keep list. Omit it for edits without removals.
					keepAttachments: removedFiles.length ? existingFiles.map((a) => a.id) : undefined,
				},
				attachments.draftsRef.current,
			),
	});

	const storageFull = save.error instanceof ApiError && save.error.status === 507;
	const saveProblem = storageFull
		? !config.accessIssue && tr("上次保存时电脑空间不足。已保留所选附件，请确认空间足够后再保存。")
		: save.error;
	function removeDraft(id: string) {
		attachments.remove(id);
		if (attachments.drafts.length === 1 && storageFull) save.reset();
	}

	const canSubmit =
		!config.accessIssue && !!title.trim() && !!prompt.trim() && (!enabled || !!reminder.trim());

	const fields = (
		<div className="goalFields">
			<div className="control">
				{locked ? (
					<span className="actions">
						<AgentMark name={agent} />
						{agentName(agent)}
					</span>
				) : (
					<div className="choices" role="group" aria-label={tr("执行 Agent")}>
						{agents.map((a) => (
							<button
								type="button"
								key={a.name}
								aria-pressed={a.name === agent}
								onClick={() => {
									if (a.name !== agent) {
										setAgent(a.name);
										setOptions({});
									}
								}}
							>
								<AgentMark name={a.name} />
								{agentName(a.name)}
							</button>
						))}
					</div>
				)}
				{!installed && !config.accessIssue && (
					<div className="actions setup">
						<small>
							{selected?.loggingIn
								? tr("请在浏览器中完成登录。")
								: selected?.installing
									? tr("正在管理本地安装，请稍候。")
									: tr("可先保存目标，执行前需安装 %@。", agentName(agent))}
						</small>
						<button type="button" onClick={manage}>
							{tr("前往设置")} <Icon name="chevron-right" />
						</button>
					</div>
				)}
			</div>
			<label>
				{tr("目标名称")}
				<input
					required
					autoFocus
					name="title"
					value={title}
					onChange={(e) => setTitle(e.target.value)}
					placeholder={tr("例如，为桌面应用增加离线安装")}
				/>
			</label>
			<div className="promptField">
				<span className="fieldLabel">{tr("提示词")}</span>
				<div
					className="promptComposer"
					data-dragging={attachments.dragging || undefined}
					{...attachments.dragHandlers}
				>
					<DraftAttachmentList
						existing={existingFiles}
						drafts={attachments.drafts}
						disabled={save.isPending}
						onRemoveExisting={(id) => setRemovedIds((ids) => [...ids, id])}
						onRemoveDraft={removeDraft}
					/>
					{removedFiles.map(({ id, name }) => (
						<div className="actions setup pendingRemoval" key={id}>
							<small>{tr("保存时移除 %@", name || id)}</small>
							<button
								type="button"
								aria-label={tr("撤销移除 %@", name || id)}
								disabled={save.isPending || totalFiles >= maxAttachments}
								onClick={() => setRemovedIds((ids) => ids.filter((item) => item !== id))}
							>
								{tr("撤销移除")}
							</button>
						</div>
					))}
					{removedFiles.length > 0 && totalFiles >= maxAttachments && (
						<small>{tr("附件已满，请先移除一个待上传的文件。")}</small>
					)}
					<MentionInput
						ref={promptEditor}
						draftKey={goal?.id ?? "new-goal"}
						value={prompt}
						onChange={setPrompt}
						projectId={project.id}
						cwd={cwd}
						attachments={mentionAttachments}
						ariaLabel={tr("提示词")}
						placeholder={tr("告诉 Agent 要完成什么、有哪些限制，输入 @ 可引用工作区或附件文件。")}
						disabled={save.isPending}
						multiline
						onPasteFiles={attachments.attach}
					/>
					<input
						ref={picker}
						type="file"
						multiple
						hidden
						onChange={(e) => {
							if (e.target.files?.length) attachments.attach(e.target.files);
							e.target.value = "";
						}}
					/>
					<div className="promptComposerBar">
						<Action
							name="attach"
							label={tr("添加文件")}
							disabled={save.isPending || totalFiles >= maxAttachments}
							run={() => picker.current?.click()}
						/>
						<Action
							name="mention"
							label={tr("引用文件 (@)")}
							disabled={save.isPending}
							run={() => promptEditor.current?.openMention()}
						/>
					</div>
				</div>
				<SessionControls
					project={project}
					manage={manage}
					cwd={cwd}
					locked={locked}
					busy={!!goal?.busy}
					config={config}
					setCwd={setCwd}
					setOptions={setOptions}
				/>
			</div>
			<div className="control">
				<div className="line timer">
					<span className="actions">
						<Icon name="bell" />
						{tr("定时提醒")}
					</span>
					<button
						type="button"
						aria-label={tr("定时提醒")}
						className="switch"
						role="switch"
						aria-checked={enabled}
						onClick={() => toggle(!enabled)}
					>
						<span />
					</button>
				</div>
				<Reveal open={enabled}>
					<div className="reminderFields">
						<div className="interval">
							<span>
								{tr("每")}
								<input
									aria-label={tr("提醒间隔")}
									type="number"
									min="1"
									max="525600"
									disabled={!enabled}
									required
									value={minutes}
									onChange={(e) => setMinutes(e.target.value)}
								/>
								{tr("分钟")}
							</span>
							<small>
								{goal?.status === "archived"
									? tr("目标已归档，提醒已停止")
									: !goal?.session
										? tr("每轮结束后间隔触发")
										: goal.status === "active" && goal.busy
											? tr("本轮结束后重新计时")
											: goal.status === "active" &&
												  goal.next > 0 &&
												  Number(minutes) === goal.minutes
												? tr("下次 %@（结束后重新计时）", date(goal.next, true))
												: goal.status === "resting" && Number(minutes) === goal.minutes
													? tr("提醒已暂停，继续执行后恢复")
													: tr("发到同一会话，每轮结束后重新计时")}
							</small>
						</div>
						<label>
							{tr("提醒提示词")}
							<textarea
								rows={3}
								disabled={!enabled}
								value={reminder}
								onChange={(e) => setReminder(e.target.value)}
								required
							/>
						</label>
					</div>
				</Reveal>
			</div>
		</div>
	);
	const form = (
		<form
			className="fields goalForm"
			onSubmit={(e) => {
				e.preventDefault();
				if (config.accessIssue || save.isPending) return;
				if (!prompt.trim()) {
					attachments.setError(Error(tr("请输入提示词")));
					promptEditor.current?.focus();
					return;
				}
				attachments.setError(undefined);
				save.mutate({
					title: title.trim(),
					prompt: prompt.trim(),
					project: project.id,
					execution: { cwd, options: goal?.busy ? goal.execution?.options : config.values },
					id: goal?.id,
					agent,
					minutes: enabled ? Number(minutes) : 0,
					reminder: reminder.trim(),
					send: (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "start",
				});
			}}
		>
			{fields}
			{config.accessIssue && (
				<small role="status">
					{config.accessIssue} {tr("可继续编辑，草稿不会自动提交。")}
				</small>
			)}
			<Problem error={attachments.error || saveProblem} />
			<footer>
				<Button
					className={goal || !installed ? "primary" : "secondary"}
					type="submit"
					disabled={save.isPending || !canSubmit || (!goal?.busy && config.invalid)}
					busy={save.isPending && !save.variables.send}
				>
					{goal ? tr("保存更改") : tr("保存目标")}
				</Button>
				{installed && !goal && (
					<Button
						type="submit"
						value="start"
						disabled={
							save.isPending || !canSubmit || config.loading || config.invalid || !!config.error
						}
						busy={save.isPending && save.variables.send}
						className="primary"
					>
						{tr("创建并执行")}
					</Button>
				)}
			</footer>
		</form>
	);
	return (
		<Sheet
			title={goal ? tr("编辑目标") : tr("新建目标")}
			size="lg"
			suspended={suspended}
			done={save.isSuccess}
			close={() => {
				if (save.data) select(save.data.id);
				close();
			}}
		>
			{form}
		</Sheet>
	);
}
