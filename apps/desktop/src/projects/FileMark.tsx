import formats from "../../../../shared/file-formats.json";
import { MaterialLogo } from "../ui";
import audio from "@deernova/material/logos/file/audio.svg";
import code from "@deernova/material/logos/file/code.svg";
import csv from "@deernova/material/logos/file/csv.svg";
import doc from "@deernova/material/logos/file/doc.svg";
import file from "@deernova/material/logos/file/file.svg";
import html from "@deernova/material/logos/file/html.svg";
import image from "@deernova/material/logos/file/image.svg";
import json from "@deernova/material/logos/file/json.svg";
import key from "@deernova/material/logos/file/key.svg";
import md from "@deernova/material/logos/file/md.svg";
import numbers from "@deernova/material/logos/file/numbers.svg";
import pages from "@deernova/material/logos/file/pages.svg";
import pdf from "@deernova/material/logos/file/pdf.svg";
import ppt from "@deernova/material/logos/file/ppt.svg";
import txt from "@deernova/material/logos/file/txt.svg";
import video from "@deernova/material/logos/file/video.svg";
import xls from "@deernova/material/logos/file/xls.svg";
import zip from "@deernova/material/logos/file/zip.svg";

const logos = {
	audio,
	code,
	csv,
	doc,
	html,
	image,
	json,
	key,
	md,
	numbers,
	pages,
	pdf,
	ppt,
	txt,
	video,
	xls,
	zip,
} satisfies Record<keyof typeof formats, string>;
const byExtension = new Map<string, string>();
for (const type of Object.keys(formats) as (keyof typeof formats)[]) {
	for (const ext of formats[type]) byExtension.set(ext, logos[type]);
}

export function FileMark({ name }: { name: string }) {
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	return <MaterialLogo src={byExtension.get(ext) ?? file} />;
}
