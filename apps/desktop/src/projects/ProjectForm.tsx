import { tr } from "../i18n";
import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { FolderPicker, remotePath, useSharedFolder } from "../phone/FolderPicker";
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
	const [destination, setDestination] = useState({ expectedRoot: root, path: "" });
	const { issue, canBrowse } = useSharedFolder(root, destination.expectedRoot);
	const [choosing, setChoosing] = useState(false);
	const [template, choose] = useState("");
	const [pickError, setPickError] = useState<unknown>();
	const templates = useQuery({
		queryKey: ["templates"],
		queryFn: () => api<{ templates: { id: string; name: string }[] }>("/templates"),
	});
	const save = useMutation({
		mutationFn: (name: string) =>
			api("/projects/create", { title: name, ...destination, template }),
	});
	const canSubmit = !issue && !!title.trim() && (!!root || !!destination.path.trim());
	function setPath(path: string) {
		setDestination({ expectedRoot: root, path });
		if (save.isError) save.reset();
	}
	const folderButton = (
		<button
			type="button"
			className="secondary"
			disabled={!canBrowse || save.isPending}
			onClick={async () => {
				setPickError(undefined);
				if (root !== undefined) return setChoosing(true);
				try {
					const dir = await open({ directory: true });
					if (dir) setPath(dir);
				} catch (err) {
					setPickError(err);
				}
			}}
		>
			{tr("选择目录")}
		</button>
	);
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
				{root === undefined ? (
					<label>
						{tr("保存位置")}
						<div className="line">
							<input
								value={destination.path}
								required
								placeholder={tr("父目录")}
								onChange={(e) => setPath(e.target.value)}
							/>
							{folderButton}
						</div>
					</label>
				) : (
					<div className="control">
						<div className="line">
							{tr("保存位置")}
							{folderButton}
						</div>
						{!issue && (
							<bdi className="phonePath" dir="ltr">
								{remotePath(root, destination.path)}
							</bdi>
						)}
					</div>
				)}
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
				<Problem error={issue || pickError || save.error || templates.error} />
				<footer>
					<Button type="submit" className="primary" busy={save.isPending} disabled={!canSubmit}>
						{tr("创建项目")}
					</Button>
				</footer>
			</form>
			{root !== undefined && choosing && (
				<FolderPicker
					root={root}
					initialPath={issue ? undefined : destination.path}
					close={() => setChoosing(false)}
					choose={setPath}
				/>
			)}
		</Sheet>
	);
}
