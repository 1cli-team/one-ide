export type Upload = { file: File; name: string; mime: string };

// Keep filenames in UTF-8 JSON. Multipart filenames are placeholders so a
// browser or OS never interprets a user-supplied name as a local path.
export function attachmentForm(fields: object, files: Upload[]) {
	const form = new FormData();
	const attachments = files.map(({ name, mime }) => ({ name, mime }));
	form.append("payload", JSON.stringify({ ...fields, attachments }));
	for (const { file } of files) form.append("file", file, "attachment");
	return form;
}

// Only for phones paired with older desktop releases.
export async function legacySubmission(fields: object, files: Upload[]) {
	const attachments = [];
	for (const { file, name, mime } of files) {
		const data = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onerror = () => reject(Error("文件数据无效，请重新选择"));
			reader.onload = () => {
				const encoded = String(reader.result).split(",")[1];
				if (encoded) resolve(encoded);
				else reject(Error("文件数据无效，请重新选择"));
			};
			reader.readAsDataURL(file);
		});
		attachments.push({ name, mime, data });
	}
	return { ...fields, attachments };
}

// Use the browser's multipart encoder on Android, too. Each native pull
// advances the reader by at most one bounded message on the string bridge.
export function streamForm(form: FormData) {
	const response = new Response(form);
	return {
		type: response.headers.get("Content-Type")!,
		chunks: readChunks(response.body!),
	};
}

async function* readChunks(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) return;
			for (let start = 0; start < value.length; start += 65536) {
				const end = Math.min(value.length, start + 65536);
				let binary = "";
				for (let i = start; i < end; i += 8192) {
					binary += String.fromCharCode(...value.subarray(i, Math.min(i + 8192, end)));
				}
				yield btoa(binary);
			}
		}
	} finally {
		await reader.cancel();
	}
}
