// node sanitize.ts OUT: removes active content from the note bodies Quartz rendered into OUT.
// Quartz keeps raw HTML from Markdown, and captured sources carry other sites' <script>, <iframe> and on* handlers,
// which would run on the site with the reader's login. Only the article (the note itself) is touched; Quartz's own
// scripts sit outside it. A file is rewritten only when something was removed.

import fs from "node:fs";
import path from "node:path";

import type { Element, Root, RootContent } from "hast";
import { fromHtml } from "hast-util-from-html";
import { toHtml } from "hast-util-to-html";

const active = new Set([
	"applet",
	"base",
	"embed",
	"form",
	"frame",
	"frameset",
	"iframe",
	"link",
	"meta",
	"object",
	"script",
	// SVG animation can set an href to a script URL; template content is outside children, so it goes whole.
	"animate",
	"animateMotion",
	"animateTransform",
	"set",
	"template",
]);
// Browsers drop control characters and spaces inside a URL's scheme, so they are removed before the check. Any
// attribute can carry a URL (SVG animation values, MathML), so every value is checked. Raster data: images stay.
const scriptUrl = /^(?:javascript|vbscript|data):/i;
const rasterImage = /^data:image\/(?:png|jpe?g|gif|webp);/i;

function isScriptUrl(value: unknown): boolean {
	const url = Array.from(String(value), (char) => (char > " " ? char : "")).join("");

	return scriptUrl.test(url) && !rasterImage.test(url);
}

const isActive = (node: RootContent): boolean =>
	node.type === "element" && active.has(node.tagName);

/** Removes active children and attributes below `node`; returns how many it removed. */
function clean(node: Root | Element): number {
	const kept = node.children.filter((child) => !isActive(child));
	let removed = node.children.length - kept.length;

	node.children = kept as typeof node.children;

	for (const child of kept) {
		if (child.type !== "element") {
			continue;
		}

		for (const [name, value] of Object.entries(child.properties)) {
			const handler = /^on/i.test(name) || name === "srcDoc";
			const script = isScriptUrl(value);

			if (handler || script) {
				// eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- properties is a name-keyed map.
				delete child.properties[name];
				removed++;
			}
		}

		removed += clean(child);
	}

	return removed;
}

function articles(node: Root | Element, found: Element[] = []): Element[] {
	for (const child of node.children) {
		if (child.type !== "element") {
			continue;
		}

		if (child.tagName === "article") {
			found.push(child);
		} else {
			articles(child, found);
		}
	}

	return found;
}

const out = process.argv[2];

if (out === undefined) {
	throw new Error("usage: node sanitize.ts OUT");
}

let files = 0;
let elements = 0;

for (const entry of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
	if (!entry.isFile() || !entry.name.endsWith(".html")) {
		continue;
	}

	// One handle for the read and the rewrite, so both act on the same file.
	const fd = fs.openSync(path.join(entry.parentPath, entry.name), "r+");

	try {
		const tree = fromHtml(fs.readFileSync(fd, "utf8"));
		const removed = articles(tree).reduce((sum, article) => sum + clean(article), 0);

		if (removed === 0) {
			continue;
		}

		fs.ftruncateSync(fd);
		fs.writeSync(fd, toHtml(tree), 0);
		files++;
		elements += removed;
	} finally {
		fs.closeSync(fd);
	}
}

console.log(
	`sanitize: removed ${String(elements)} active elements or attributes from ${String(files)} pages`,
);
