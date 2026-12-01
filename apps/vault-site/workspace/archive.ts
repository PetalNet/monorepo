import fs from "node:fs";
import path from "node:path";

import YAML from "yaml";

interface Note {
	file: string;
	id: string;
	owner: string;
	tier: string;
	notePath: string;
	body: string;
	cites: string[];
}

// Character references are decoded as text after Markdown and its extensions have parsed the source.
const literal = (text: string) =>
	text.replace(/[^\p{L}\p{N} ]/gu, (c) => `&#${String(c.codePointAt(0))};`);
const validPath = (p: string) =>
	p.endsWith(".md") &&
	p
		.split("/")
		.every(
			(part) =>
				part.length > 0 &&
				![".", "..", ".git"].includes(part.toLowerCase()) &&
				!/[\\:%?#<>|\p{Cc}]/u.test(part),
		);

function render(content: string, manifest: string) {
	const notes: Note[] = [];

	for (const tier of ["shared", "personal", "agent"]) {
		const dir = path.join(content, tier, "sources");

		if (!fs.existsSync(dir)) {
			continue;
		}

		for (const name of fs.readdirSync(dir)) {
			if (!/^(?:doc|src)-[a-f0-9]+\.md$/.test(name)) {
				continue;
			}

			const file = path.join(dir, name);
			const text = fs.readFileSync(file, "utf8");
			const header = /^---\n([\s\S]*?)\n---\n/.exec(text);

			if (!header?.[1] || !/^owner:/m.test(header[1])) {
				continue;
			}

			const {
				owner,
				note_path: notePath,
				status,
				cites: references,
			} = YAML.parse(header[1]) as Record<string, unknown>;
			const cites = Array.isArray(references)
				? references.filter(
						(id: unknown): id is string => typeof id === "string" && /^src-[a-f0-9]+$/.test(id),
					)
				: [];

			if (notePath === undefined) {
				continue;
			}

			if (status !== "active") {
				const fm = YAML.stringify({ title: name.slice(0, -3), cites });

				fs.writeFileSync(
					file,
					`---\n${fm}---\n\n<pre>${literal(text.slice(header[0].length))}</pre>\n`,
				);

				continue;
			}

			if (
				typeof owner !== "string" ||
				!/^[a-z0-9][a-z0-9_-]*$/.test(owner) ||
				typeof notePath !== "string" ||
				!validPath(notePath)
			) {
				throw new Error(`Invalid archive address on ${name}`);
			}

			notes.push({
				file,
				id: name.slice(0, -3),
				owner,
				tier,
				notePath,
				cites,
				body: text.slice(header[0].length),
			});
		}
	}

	for (const group of Map.groupBy(notes, (n) => `${n.tier}/${n.owner}`).values()) {
		const paths = new Map(group.map((n) => [n.notePath, n]));

		if (paths.size !== group.length) {
			throw new Error("Duplicate owner archive path");
		}

		const names = Map.groupBy(group, (n) => path.basename(n.notePath));
		const ids = new Map(group.map((n) => [n.id, n]));

		for (const note of group) {
			const collection = note.notePath.includes("/") ? (note.notePath.split("/")[0] ?? "") : "";
			const resolve = (target: string) => {
				if (!target) {
					return note;
				}

				const id = target.replace(new RegExp(`^/?${note.tier}/sources/`), "").replace(/\.md$/, "");

				if (ids.has(id)) {
					return ids.get(id);
				}

				if (
					/[\\:%?#<>|\p{Cc}]/u.test(target) ||
					/\.(?:png|jpe?g|gif|webp|svg|pdf|mp[34]|wav|webm|canvas)$/i.test(target)
				) {
					return undefined;
				}

				const filename = target.endsWith(".md") ? target : `${target}.md`;
				const relative = path.posix.join(path.dirname(note.notePath), filename);

				if (target.startsWith("/")) {
					return paths.get(path.posix.join(collection, filename.slice(1)));
				}

				if (target.startsWith("./") || target.startsWith("../")) {
					return paths.get(relative);
				}

				const exact =
					paths.get(relative) ??
					paths.get(path.posix.join(collection, filename)) ??
					paths.get(filename);

				if (exact || target.includes("/")) {
					return exact;
				}

				const matches = names.get(filename);

				return matches?.length === 1 ? matches[0] : undefined;
			};

			let html = "";
			let at = 0;

			for (const match of note.body.matchAll(
				/(?<!!)\[\[([^\u005B\u005D\n|#]*)(#[^\u005B\u005D\n|]*)?(?:\|([^\u005B\u005D\n]*))?\]\]|^\^(s\d+)$|^(#{1,6}) ([^\n]+)$/gm,
			)) {
				html += literal(note.body.slice(at, match.index));
				at = match.index + match[0].length;
				const [, target, fragment, label, block, hashes, heading] = match;
				const other = target === undefined ? undefined : resolve(target);

				if (hashes && heading) {
					html += `</pre>\n\n${hashes} ${literal(heading)}\n\n<pre>`;
				} else if (block) {
					html += `<span id="^${block}">${literal(match[0])}</span>`;
				} else if (other) {
					html += `<a href="${other.tier}/sources/${other.id}${literal(fragment ?? "")}">${literal(label ?? `${target ?? ""}${fragment ?? ""}`)}</a>`;
				} else {
					html += literal(match[0]);
				}
			}

			const address = note.notePath
				.slice(0, -3)
				.split("/")
				.map((part) => part.replace(/^\./, "dot-"))
				.join("/");
			const permalink = `${note.tier}/owners/${note.owner}/${address}`;
			const fm = YAML.stringify({
				title: path.basename(note.notePath, ".md"),
				permalink,
				cites: note.cites,
			});

			fs.writeFileSync(
				note.file,
				`---\n${fm}---\n\n<p>${literal(note.notePath)}</p>\n\n<pre>${html}${literal(note.body.slice(at))}</pre>\n`,
			);
		}
	}

	fs.writeFileSync(manifest, JSON.stringify(notes.map((n) => `${n.tier}/sources/${n.id}.md`)));
}

function redirects(out: string, manifest: string) {
	const expected = new Set(JSON.parse(fs.readFileSync(manifest, "utf8")) as string[]);

	if (expected.size === 0) {
		return;
	}

	const index = JSON.parse(
		fs.readFileSync(path.join(out, "static/contentIndex.json"), "utf8"),
	) as Record<string, { filePath: string }>;
	const addresses = new Set<string>();

	for (const [slug, { filePath }] of Object.entries(index)) {
		if (!expected.delete(filePath)) {
			continue;
		}

		const address = slug.replace(/\/index$/, "");

		if (!slug.startsWith(`${filePath.split("/")[0] ?? ""}/owners/`) || addresses.has(address)) {
			throw new Error(`Archive permalink collision: ${filePath}`);
		}

		addresses.add(address);

		const href = path
			.relative(path.dirname(filePath), slug)
			.split("/")
			.map(encodeURIComponent)
			.join("/");

		fs.writeFileSync(
			path.join(out, `${filePath.slice(0, -3)}.html`),
			`<!doctype html><meta charset="utf-8"><a href="${href}">Open note</a><script src="../../static/archive-redirect.js"></script>`,
			{ flag: "wx" },
		);
	}

	if (expected.size > 0) {
		throw new Error("Missing archive pages in content index");
	}

	fs.writeFileSync(
		path.join(out, "static/archive-redirect.js"),
		'location.replace(document.querySelector("a").href + location.search + location.hash);\n',
	);
}

const [mode, dir, manifest] = process.argv.slice(2);

if (!dir || !manifest) {
	throw new Error("usage: archive.ts prepare|redirects DIRECTORY MANIFEST");
}

if (mode === "prepare") {
	render(dir, manifest);
} else if (mode === "redirects") {
	redirects(dir, manifest);
} else {
	throw new Error("Unknown archive build step");
}
