import { tr, language } from "../i18n";
import { useContext, useEffect, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { open } from "@tauri-apps/plugin-dialog";
import { phone } from "../phone/bridge";
import { FolderPicker } from "../phone/FolderPicker";
import { PhoneAccessIssue } from "../phone/Session";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, client, type Project } from "../api";
import { Icon, Loader, Problem, Tip } from "../ui";

type Params = { project: string; agent: string; path: string; id: string };
type Values = Record<string, string>;
type Choice = { value: string; name: string; description?: string; group?: string };
type Field = { id: string; name: string; category: string; current: string; values: Choice[] };
type Result = { options?: Field[]; preview?: boolean };

export function useSessionOptions(params: Params, version: string, chosen: Values) {
	const accessIssue = useContext(PhoneAccessIssue);
	const enabled = !!version && !accessIssue;
	const key = ["agentOptions", params, version];
	const query = useQuery({
		queryKey: key,
		enabled,
		queryFn: ({ signal }) =>
			api<Result>("/agents/options?" + new URLSearchParams(params), undefined, signal),
	});
	const preview = useMutation({
		mutationFn: (target: { key: typeof key; params: Params }) =>
			api<Result>("/agents/options", target.params),
		onSuccess: (result, target) => {
			client.setQueryData(target.key, result);
		},
	});
	useEffect(() => {
		preview.reset();
	}, [params.project, params.agent, params.path, params.id, version]);
	const fields = (version && query.data?.options) || [];
	const values = { ...chosen };
	for (const f of fields) {
		if (
			["model", "mode", "thought_level"].includes(f.category) &&
			f.values.some((v) => v.value === f.current)
		)
			values[f.id] ??= f.current;
	}
	const invalid =
		!!query.data?.options &&
		Object.entries(values).some(
			([id, value]) => !fields.find((f) => f.id === id)?.values.some((v) => v.value === value),
		);
	return {
		fields,
		values,
		invalid,
		enabled,
		accessIssue,
		loading: query.isFetching || preview.isPending,
		error: query.error || preview.error,
		preview: query.data?.preview,
		read: () => preview.mutate({ key, params }),
		retry: () => query.refetch(),
	};
}

const labels: Record<string, Parameters<typeof tr>[0]> = {
	model: "模型",
	thought_level: "思考强度",
	mode: "执行权限",
	speed: "速度",
	collaboration_mode: "协作模式",
};
// Only translate exact descriptions. Preserve new permission semantics from the adapter.
const permissionDescriptions: Values = {
	"Requires approval to edit files and access the internet.": "编辑文件和访问网络前需要批准。",
	"Edit workspace files; ask before writing outside the workspace or accessing the network.":
		"可编辑工作区文件。写入工作区外部或访问网络前会先询问。",
	"Only ask for actions detected as potentially unsafe": "仅在检测到操作可能不安全时询问。",
	"Unrestricted access to the internet and any file on your computer":
		"可不受限制地访问网络和电脑上的所有文件。",
	"Ask before edits and commands, per your permission settings.":
		"按权限设置，在编辑文件和执行命令前询问。",
	"Approve file edits in the workspace without asking.":
		"自动批准工作区内的文件编辑，执行命令前仍会询问。",
	"Approve edits and safe commands; ask before irreversible actions.":
		"自动批准编辑和安全命令，不可逆操作前会询问。",
	"Plan carefully before executing a task.": "执行任务前先制定详细计划。",
	"Auto-approve all tool permission requests.": "自动批准所有工具权限请求，不再逐次询问。",
	"Full agent capabilities with tool access": "拥有完整的工具调用能力。",
	"Read-only mode for planning and designing before implementation":
		"只读模式，用于实施前的规划和设计。",
	"Q&A mode - no edits or command execution": "问答模式，不修改文件也不执行命令。",
	"The default agent. Executes tools based on configured permissions.":
		"默认模式，按配置的权限执行工具。",
	"Read-only agent for exploring the codebase and planning work before implementation.":
		"只读模式，用于探索代码库并在实施前制定计划。",
};
const names: Record<string, Values> = {
	mode: {
		"Read-only": "只读",
		"Workspace access": "工作区写入",
		"Auto review": "自动审查",
		"Full access": "完全访问",
		Default: "默认",
		"Accept edits": "自动接受编辑",
		Auto: "自动执行",
		Plan: "规划",
		Agent: "智能体",
		Ask: "问答",
		Build: "构建",
	},
	thought_level: {
		Low: "低",
		Medium: "中",
		High: "高",
		Xhigh: "极高",
		Extra: "极高",
		Max: "最大",
		Ultra: "超高",
		Persistent: "持续",
	},
	speed: { Standard: "标准", Fast: "快速" },
	collaboration_mode: { Default: "默认", Plan: "规划" },
};
function name(field: Field, v: Choice) {
	if (v.name === "开启") return tr("开启");
	if (v.name === "关闭") return language === "en" ? "Off" : v.name;
	return language === "en" ? v.name : names[field.category]?.[v.name] || v.name;
}
type Settings = {
	config: ReturnType<typeof useSessionOptions>;
	busy: boolean;
	setOptions: (v: Values) => void;
};

function ConfigMenu({
	group,
	config,
	busy,
	setOptions,
}: Settings & { group: "model" | "mode" | "more" }) {
	const fields = config.fields.filter(
		(f) =>
			(["model", "thought_level"].includes(f.category)
				? "model"
				: f.category === "mode"
					? "mode"
					: "more") === group,
	);
	if (!fields.length) return null;
	const label =
		group === "more"
			? tr("更多设置")
			: fields
					.map((f) => (labels[f.category] ? tr(labels[f.category]) : f.name))
					.join(language === "en" ? " and " : "与");
	const text = fields
		.map((f) => {
			const item = f.values.find((v) => v.value === (config.values[f.id] ?? f.current));
			return item ? name(f, item) : f.name;
		})
		.join(" ");
	const trigger = (
		<Menu.Trigger type="button" className={group} disabled={busy} aria-label={label}>
			<Icon name={group === "more" ? "settings" : group === "mode" ? "permission" : "model"} />
			{group !== "more" && (
				<>
					<span className="clip">{text}</span>
					<Icon name="chevron-down" />
				</>
			)}
		</Menu.Trigger>
	);
	return (
		<Menu.Root>
			<Tip label={group === "more" ? label : label + "  " + text}>{trigger}</Tip>
			<Menu.Portal>
				<Menu.Positioner className="over" align="end" sideOffset={4} collisionPadding={8}>
					<Menu.Popup className="menu configMenu">
						{fields.map((f) => {
							const title = labels[f.category] ? tr(labels[f.category]) : f.name;
							return (
								<Menu.RadioGroup
									key={f.id}
									value={config.values[f.id] ?? f.current}
									onValueChange={(value: string) => setOptions({ ...config.values, [f.id]: value })}
									aria-label={title}
								>
									<small>{title}</small>
									{f.values.map((v) => (
										<Menu.RadioItem
											className="option"
											key={v.value}
											value={v.value}
											closeOnClick
											title={v.description}
										>
											<span>
												{v.group && v.group + " / "}
												{name(f, v)}
												{group === "mode" && v.description && (
													<small>
														{language === "en"
															? v.description
															: (permissionDescriptions[v.description] ?? v.description)}
													</small>
												)}
											</span>
											<Menu.RadioItemIndicator>
												<Icon name="check" />
											</Menu.RadioItemIndicator>
										</Menu.RadioItem>
									))}
								</Menu.RadioGroup>
							);
						})}
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}

export function SessionControls({
	project,
	cwd,
	setCwd,
	manage,
	locked,
	...settings
}: Settings & {
	project: Project;
	cwd: string;
	setCwd: (path: string) => void;
	manage: () => void;
	locked: boolean;
}) {
	const { config, busy, setOptions } = settings;
	const [choosing, setChoosing] = useState(false);
	const [error, setError] = useState<unknown>();
	const path = cwd || project.path;
	const separator = !phone && !project.path.startsWith("/") ? "\\" : "/";
	const prefix = project.path.endsWith(separator) ? project.path : project.path + separator;
	const relative = cwd.startsWith(prefix) ? cwd.slice(prefix.length) : "";
	async function select() {
		if (phone) return setChoosing(true);
		setError(null);
		try {
			const dir = await open({
				directory: true,
				defaultPath: path,
				title: tr("选择当前项目的工作区"),
			});
			if (!dir) return;
			if (dir !== project.path && !dir.startsWith(prefix))
				throw Error(tr("请选择当前项目或它的子目录。"));
			setCwd(dir === project.path ? "" : dir);
		} catch (e) {
			setError(e);
		}
	}
	return (
		<div className="sessionControls">
			{choosing && (
				<FolderPicker
					root={project.path}
					project={project}
					initialPath={relative}
					close={() => setChoosing(false)}
					choose={(dir) => setCwd(dir === project.path ? "" : dir)}
				/>
			)}
			<div className="sessionBar">
				<button
					type="button"
					className="workspacePath"
					title={locked ? tr("%@（会话已绑定）", path) : path}
					aria-label={tr("工作区 %@", path)}
					disabled={locked || !!config.accessIssue}
					onClick={select}
				>
					<Icon name="folder" />
					<span className="clip">{relative || cwd || project.name}</span>
					{!locked && <Icon name="chevron-down" />}
				</button>
				{config.enabled &&
					(config.loading ? (
						<small className="actions">
							<Loader />
							{tr("读取配置中")}
						</small>
					) : config.preview ? (
						<button type="button" onClick={config.read}>
							{tr("读取配置")}
						</button>
					) : config.error ? (
						<button type="button" onClick={config.retry}>
							{tr("重新读取配置")}
						</button>
					) : config.fields.length ? (
						<>
							{(["model", "mode", "more"] as const).map((group) => (
								<ConfigMenu key={group} group={group} {...settings} />
							))}
						</>
					) : (
						<small>{tr("使用 Agent 默认配置")}</small>
					))}
			</div>
			{config.accessIssue && (
				<small role="status">
					{config.accessIssue} {tr("可继续编辑，草稿不会自动提交。")}
				</small>
			)}
			{config.enabled && config.preview && (
				<small>{tr("需建立空会话读取配置，不会发送提示词。")}</small>
			)}
			{config.enabled && config.invalid && !busy && (
				<div className="actions setup">
					<small>{tr("已保存的配置不可用。")}</small>
					<button type="button" onClick={() => setOptions({})}>
						{tr("恢复默认")}
					</button>
				</div>
			)}
			<Problem error={error} />
			{config.enabled && config.error && (
				<div className="actions setup">
					<Problem error={config.error} />
					<button type="button" onClick={manage}>
						{tr("前往设置")} <Icon name="chevron-right" />
					</button>
				</div>
			)}
		</div>
	);
}
