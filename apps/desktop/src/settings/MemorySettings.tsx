import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, client } from "../api";
import { tr } from "../i18n";
import { Button, Choice, Icon, Loader, Problem } from "../ui";

const roles = ["embed", "rank", "llm"] as const;
type Role = (typeof roles)[number];
type Model = {
	source: "local" | "api";
	url: string;
	model: string;
	key?: string;
	clear?: boolean;
	hasKey?: boolean;
	dimension?: number;
	dialect?: string;
};
type Config = { enabled: boolean; mode: "basic" | "full" } & Record<Role, Model>;
type Status = { config: Config; stage: string | null; hasData: boolean; localModels: boolean };
const names = {
	embed: "Qwen3-Embedding-0.6B (Q8)",
	rank: "Yuanbao-Reranker-0.6B (Q8)",
	llm: "Qwen3.5-2B (Q4)",
};
const labels = { embed: "向量模型", rank: "重排模型", llm: "生成模型" } as const;

function ModelRow({
	localModels,
	role,
	value,
	onChange,
}: {
	localModels: boolean;
	role: Role;
	value: Model;
	onChange: (next: Model) => void;
}) {
	const label = tr(labels[role]);
	const local = value.source === "local";
	const probe = useMutation({
		gcTime: 0,
		mutationFn: () => api("/memory/probe", { role, model: value }),
	});
	function change(patch: Partial<Model>) {
		probe.reset();
		onChange({ ...value, ...patch });
	}
	return (
		<section className="modelRow">
			<div className="line">
				<div>
					<h2>{label}</h2>
					<small>
						{local
							? names[role]
							: role === "embed"
								? "/embeddings"
								: role === "rank"
									? value.dialect === "rerank_score"
										? "/rerank, /score"
										: "/completions"
									: "/chat/completions"}
					</small>
				</div>
				{localModels && (
					<div className="languages" role="group" aria-label={label}>
						<button type="button" aria-pressed={local} onClick={() => change({ source: "local" })}>
							{tr("本地部署")}
						</button>
						<button type="button" aria-pressed={!local} onClick={() => change({ source: "api" })}>
							API
						</button>
					</div>
				)}
			</div>
			{!local && (
				<div className="modelInputs">
					<label className="wide">
						{tr("服务地址")}
						<input
							required
							type="url"
							autoCapitalize="none"
							spellCheck={false}
							value={value.url}
							placeholder="https://example.com/v1"
							onChange={(e) =>
								change(
									value.hasKey
										? { url: e.target.value, hasKey: false, clear: true }
										: { url: e.target.value },
								)
							}
						/>
					</label>
					<label>
						{tr("模型名称")}
						<input
							required
							value={value.model}
							autoCapitalize="none"
							spellCheck={false}
							onChange={(e) => change({ model: e.target.value })}
						/>
					</label>
					<label>
						API Key
						<input
							type="password"
							autoComplete="new-password"
							value={value.key ?? ""}
							placeholder={value.hasKey && !value.clear ? tr("已保存，留空保留") : tr("可选")}
							onChange={(e) => change({ key: e.target.value })}
						/>
					</label>
					{role === "embed" && (
						<label>
							{tr("向量维度")}
							<input
								type="number"
								required
								min={1}
								max={65536}
								value={value.dimension || ""}
								onChange={(e) => change({ dimension: Number(e.target.value) })}
							/>
						</label>
					)}
					{role === "rank" && (
						<div className="control">
							{tr("重排协议")}
							<Choice
								label={tr("重排协议")}
								value={value.dialect ?? "rerank_score"}
								options={[
									{ value: "rerank_score", label: "Rerank / Score" },
									{ value: "vllm_completions", label: "vLLM" },
									{ value: "sglang", label: "SGLang" },
								]}
								onChange={(dialect) => change({ dialect })}
							/>
						</div>
					)}
					<div className="actions wide">
						<Button
							type="button"
							className="secondary"
							busy={probe.isPending}
							disabled={!value.model || !value.url}
							onClick={() => probe.mutate()}
						>
							{tr("测试连接")}
						</Button>
						{probe.isSuccess && (
							<small>
								<Icon name="success" />
								{tr("连接成功")}
							</small>
						)}
						{value.hasKey && !value.clear && (
							<button type="button" onClick={() => change({ key: "", clear: true })}>
								{tr("清除密钥")}
							</button>
						)}
					</div>
					<Problem error={probe.error} />
				</div>
			)}
		</section>
	);
}

export function MemorySettings({ active }: { active: boolean }) {
	const [draft, setDraft] = useState<Config>();
	const controller = useRef<AbortController | null>(null);
	const save = useMutation({
		mutationFn: async (config: Config) => {
			const control = new AbortController();
			controller.current = control;
			const result = await api<Status | { error: string }>("/memory", config, control.signal);
			if ("error" in result) throw Error(result.error);
			return result;
		},
		gcTime: 0,
		onSuccess: (result) => {
			client.setQueryData(["memory"], result);
			setDraft(undefined);
			save.reset();
		},
		onSettled: () => {
			controller.current = null;
			void client.invalidateQueries({ queryKey: ["memory"] });
		},
	});
	const query = useQuery({
		queryKey: ["memory"],
		queryFn: () => api<Status>("/memory"),
		enabled: active || save.isPending,
		refetchInterval: (q) => (save.isPending || q.state.data?.stage ? 800 : false),
	});
	const data = query.data;
	if (!data)
		return query.isError ? (
			<div className="actions">
				<Problem error={query.error} />
				<button onClick={() => query.refetch()}>{tr("重试")}</button>
			</div>
		) : (
			<Loader />
		);
	const { config: saved, stage } = data;
	const c = draft ?? saved;
	const busy = !!stage || save.isPending;
	const full = c.mode === "full";
	const external = full && roles.some((key) => c[key].source === "api");
	const rebuild =
		data.hasData &&
		(saved.mode !== c.mode ||
			(full &&
				(c.embed.source !== saved.embed.source ||
					(c.embed.source === "api" &&
						(c.embed.model !== saved.embed.model ||
							c.embed.url !== saved.embed.url ||
							c.embed.dimension !== saved.embed.dimension)))));
	const activeMode = saved.mode === "full" ? tr("完整记忆") : tr("基础记忆");
	const change = (next: Config) => {
		save.reset();
		setDraft(next);
	};
	return (
		<form
			className="memorySettings"
			onSubmit={(e) => {
				e.preventDefault();
				if (!busy) save.mutate({ ...c, enabled: true });
			}}
		>
			<div className="line">
				<h2>MemoryH</h2>
				<small>
					{saved.enabled ? (
						<>
							<Icon name="success" />
							{activeMode}
						</>
					) : (
						tr("未启用")
					)}
				</small>
			</div>
			<p className="muted">{tr("所有项目的 Agent 共享长期记忆，自主记录和查找偏好与决策。")}</p>
			<fieldset disabled={busy}>
				<div role="group" className="memoryModes" aria-label={tr("记忆模式")}>
					{(["basic", "full"] as const).map((mode) => (
						<button
							type="button"
							key={mode}
							aria-pressed={mode === c.mode}
							onClick={() => change({ ...c, mode })}
						>
							<span className="actions">
								{mode === "basic" ? tr("基础记忆") : tr("完整记忆")}
								{mode === c.mode && <Icon name="check" />}
							</span>
							<small>
								{mode === "basic" ? tr("关键词检索，无需模型") : tr("语义检索、重排与记忆蒸馏")}
							</small>
						</button>
					))}
				</div>
				{full &&
					roles.map((role) => (
						<ModelRow
							localModels={data.localModels}
							key={role}
							role={role}
							value={c[role]}
							onChange={(next) => change({ ...c, [role]: next })}
						/>
					))}
			</fieldset>
			{full && (
				<p className="muted">
					{external
						? tr("API 服务会收到相关查询和记忆内容。密钥由操作系统保护。")
						: tr("首次启用下载约 2.4 GiB 模型，推理在本机完成。")}
				</p>
			)}
			{rebuild && (
				<p className="muted">{tr("应用后将重建索引并保留原库。外接向量模型会收到历史记忆。")}</p>
			)}
			{busy && (
				<small role="status">
					<Loader />
					{stage === "indexing"
						? tr("正在迁移记忆…")
						: stage === "starting"
							? tr("正在启动 MemoryH…")
							: stage
								? tr("正在准备 %@", stage)
								: tr("处理中")}
				</small>
			)}
			<Problem
				error={save.error instanceof Error && save.error.name === "AbortError" ? null : save.error}
			/>
			<footer>
				{saved.enabled && (
					<button
						type="button"
						disabled={busy}
						className="disableMemory"
						onClick={() => save.mutate({ ...saved, enabled: false })}
					>
						{tr("停用记忆")}
					</button>
				)}
				{busy && controller.current ? (
					<button type="button" className="secondary" onClick={() => controller.current?.abort()}>
						{tr("取消")}
					</button>
				) : (
					draft && (
						<button
							type="button"
							disabled={busy}
							onClick={() => {
								setDraft(undefined);
								save.reset();
							}}
						>
							{tr("取消")}
						</button>
					)
				)}
				<Button type="submit" className="primary" disabled={busy || (saved.enabled && !draft)}>
					{saved.enabled
						? tr("保存更改")
						: full && roles.some((r) => c[r].source === "local")
							? tr("下载并启用")
							: tr("启用记忆")}
				</Button>
			</footer>
		</form>
	);
}
