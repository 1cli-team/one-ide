export function formatMentionToken(path: string) {
	return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

export function mentionDisplayName(path: string) {
	const trimmed = path.replace(/\/+$/, "");
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

const mentionPattern = /(^|[\s([{"'（【「])@(?:"([^"\n]+)"|([^\s@]+))/g;
const trailingPunctuation = /[.,;:!?)\]}"'，。；：！？）】」]+$/;

function looksLikePathMention(token: string, attachmentNames?: Set<string>) {
	if (attachmentNames?.has(token)) return true;
	return token.includes("/") || /\.[a-z0-9]{1,10}$/i.test(token);
}

export type MentionSegment =
	| { kind: "text"; text: string }
	| { kind: "mention"; path: string; raw: string };

export function splitMentions(text: string, attachmentNames?: Set<string>): MentionSegment[] {
	const out: MentionSegment[] = [];
	let last = 0;
	for (const match of text.matchAll(mentionPattern)) {
		const index = match.index ?? 0;
		const lead = match[1] ?? "";
		const quoted = match[2];
		const bare = match[3];
		let path = quoted ?? bare ?? "";
		let matchEnd = index + match[0].length;
		if (!quoted) {
			const trimmed = path.replace(trailingPunctuation, "");
			if (trimmed.length < path.length) {
				matchEnd -= path.length - trimmed.length;
				path = trimmed;
			}
			if (!path || !looksLikePathMention(path, attachmentNames)) continue;
		}
		const tokenStart = index + lead.length;
		if (tokenStart > last) {
			out.push({ kind: "text", text: text.slice(last, tokenStart) });
		}
		out.push({ kind: "mention", path, raw: text.slice(tokenStart, matchEnd) });
		last = matchEnd;
	}
	if (last < text.length) {
		out.push({ kind: "text", text: text.slice(last) });
	}
	return out;
}
