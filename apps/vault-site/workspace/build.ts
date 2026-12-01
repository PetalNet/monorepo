import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { bucket, words, type Page, type Graph } from "./words.ts";

const out = process.argv[2];
const content = process.argv[3];
const neato = process.env["NEATO"];

if (!neato) {
	throw new Error("NEATO must name the Graphviz layout executable");
}

if (!out || !content) {
	throw new Error("usage: build.ts OUTPUT_STATIC_DIR CONTENT_DIR");
}

interface Note {
	filePath: string;
	title: string;
	content: string;
	tags: string[];
	links: string[];
}

const entries = Object.entries(
	JSON.parse(fs.readFileSync(path.join(out, "contentIndex.json"), "utf8")) as Record<string, Note>,
);
const pages = entries.map(([slug, page]): Page => [slug, page.title]);
const ids = new Map(pages.map(([slug], id) => [slug, id]));
const neighbors = pages.map(() => new Set<number>());
const terms = Array.from({ length: 128 }, () => new Map<string, number[]>());
const local = Array.from({ length: 128 }, () => new Map<string, Page[]>());
const edges: Graph["edges"] = [];

for (const [id, [, page]] of entries.entries()) {
	for (const term of new Set(words([page.title, page.content, ...page.tags].join(" ")))) {
		const shard = terms[bucket(term.slice(0, 2))];

		if (shard) {
			const idsForTerm = shard.get(term);

			if (idsForTerm) {
				idsForTerm.push(id);
			} else {
				shard.set(term, [id]);
			}
		}
	}

	for (const link of page.links) {
		const folder = link.replace(/\/$/, "");
		const other = ids.get(link) ?? ids.get(folder ? `${folder}/index` : "index");

		if (other === undefined || other === id || neighbors[id]?.has(other)) {
			continue;
		}

		neighbors[id]?.add(other);
		neighbors[other]?.add(id);
		edges.push([id, other]);
	}
}

const dir = path.join(out, "workspace");

fs.mkdirSync(dir, { recursive: true });

const write = (name: string, data: unknown) => {
	fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data));
};

for (const [id, [slug]] of pages.entries()) {
	local[bucket(slug)]?.set(
		slug,
		[...(neighbors[id] ?? [])].flatMap((i) => (pages[i] ? [pages[i]] : [])),
	);
}

for (const [i, shard] of terms.entries()) {
	write(`words-${String(i)}`, Object.fromEntries(shard));
	write(`local-${String(i)}`, Object.fromEntries(local[i] ?? []));
}

write("pages", pages);

// Only integer IDs enter Graphviz. Titles and URLs stay data, never DOT or executable markup.
const plain = execFileSync(neato, ["-Gstart=42", "-Goverlap=prism", "-Nshape=point", "-Tplain"], {
	input: `graph {${edges.map((edge) => edge.join(" -- ")).join(";\n")}}`,
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
});
const points: Graph["points"] = [];

for (const line of plain.split("\n")) {
	const [kind, id, x, y] = line.split(" ");

	if (kind === "node") {
		points.push([Number(id), Number(x), Number(y)]);
	}
}

// Quartz also assigns filePath to synthetic folder pages. Only count real authored inputs.
const unlinked = entries.flatMap(([, page], id) =>
	neighbors[id]?.size === 0 &&
	/^(?:memory\/|(?:agent|personal|shared)\/(?:claims|topics)\/).+\.md$/.test(page.filePath) &&
	fs.existsSync(path.join(content, page.filePath))
		? [id]
		: [],
);

write("graph", { points, edges, unlinked });
