import { tr } from "../i18n";
import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { FolderPicker, remotePath } from "../phone/FolderPicker";
import { Choice, Button, Problem, Sheet } from "../ui";

export function ProjectForm({
	root,
	close,
	select,
}: {
	root?: string;
	close: () => void;
	select: (id: string) => void;
}) {
	const [title, setTitle] = useState("");
	const [path, setPath] = useState("");
	const [choosing, setChoosing] = useState(false);
	const [template, choose] = useState("");
	const [pickError, setPickError] = useState<unknown>();
	const templates = useQuery({
		queryKey: ["templates"],
		queryFn: () => api<{ templates: { id: string; name: string }[] }>("/templates"),
	});
	const save = useMutation({
		mutationFn: (name: string) => api("/projects/create", { title: name, path, template }),
	});
	const canSubmit = !!title.trim() && (!!root || !!path.trim());
	return (
		<Sheet
			title={tr("新建项目")}
			done={save.isSuccess}
			close={() => {
				if (save.data) select(save.data.id);
				close();
			}}
		>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					const trimmed = title.trim();
					if (!canSubmit) return;
					setPickError(undefined);
					save.mutate(trimmed);
				}}
				className="fields"
			>
				<label>
					{tr("项目名称")}
					<input
						required
						autoFocus
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						placeholder="my-app"
					/>
					<small>{tr("项目名称只能以字母或数字开头，且仅支持字母、数字、连字符和下划线")}</small>
				</label>
				<label>
					{tr("保存位置")}
					<div className="line">
						<input
							value={root ? remotePath(root, path) : path}
							readOnly={!!root}
							required
							placeholder={tr("父目录")}
							onChange={(e) => setPath(e.target.value)}
						/>
						<button
							type="button"
							className="secondary"
							onClick={async () => {
								setPickError(undefined);
								if (root) return setChoosing(true);
								try {
									const v = await open({ directory: true });
									if (v) setPath(v);
								} catch (err) {
									setPickError(err);
								}
							}}
						>
							{tr("选择目录")}
						</button>
					</div>
				</label>
				<div className="control">
					{tr("One CLI 模板")}
					<Choice
						value={template}
						onChange={choose}
						label={tr("项目模板")}
						options={[
							{ value: "", label: tr("空工作区") },
							...(templates.data?.templates || []).map((t) => ({ value: t.id, label: t.name })),
						]}
					/>
					{templates.isError && (
						<Button type="button" busy={templates.isFetching} onClick={() => templates.refetch()}>
							{tr("重新加载模板")}
						</Button>
					)}
				</div>
				<Problem error={pickError || save.error || templates.error} />
				<footer>
					<Button type="submit" className="primary" busy={save.isPending} disabled={!canSubmit}>
						{tr("创建项目")}
					</Button>
				</footer>
			</form>
			{root && choosing && (
				<FolderPicker root={root} close={() => setChoosing(false)} choose={setPath} />
			)}
		</Sheet>
	);
}
