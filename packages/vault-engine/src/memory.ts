import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { sections } from "./migrate.ts";
import type { Source } from "./schema.ts";
import { secretRules } from "./secrets.ts";

/**
 * Janet-memory, read in place. A checkout of it sits in the notes tree as `memory/`, ignored by the
 * vault's repo, so Obsidian shows memory beside the tiers and a claim's `[[memory/<name>]]` link
 * resolves there. Memory notes are never copied into the repo: the memory index (`memory.sqlite`)
 * is built from the checkout, one source per top-level note, cited by its path and the checkout's
 * commit, in the agent tier. The checkout is kept on janet-memory master by whatever delivers it;
 * nothing here writes to it.
 */

export const memoryDir = (root: string) => path.join(root, "notes", "memory");

export interface MemoryCheckout {
	readonly commit: string;
	/** The commit's time, ISO. */
	readonly time: string;
	/** Note name (file name without `.md`) to its text. */
	readonly notes: ReadonlyMap<string, string>;
}

const git = (dir: string, args: readonly string[], input?: string) =>
	spawnSync("git", ["-C", dir, ...args], {
		input,
		maxBuffer: 1 << 30,
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});

/**
 * The checkout's commit and every top-level note in it, or nothing when there is no checkout. Notes
 * are read from the commit, not the working tree, so a citation's commit always holds the text it
 * cites, even while the checkout is being moved. AGENTS.md is janet-memory's rules for writing
 * notes, not a note.
 */
export function readMemory(root: string): MemoryCheckout | undefined {
	const dir = memoryDir(root);

	if (!existsSync(path.join(dir, ".git"))) {
		return undefined;
	}

	const head = git(dir, ["log", "-1", "--format=%H%x1f%cI"]);
	const [commit = "", time = ""] = head.stdout.toString().trim().split("\u001F");

	if (head.status !== 0 || commit === "") {
		throw new Error(`memory checkout ${dir} has no commit: ${head.stderr.toString().trim()}`);
	}

	const names = git(dir, ["ls-tree", "-z", commit])
		.stdout.toString()
		.split("\0")
		.filter(Boolean)
		.flatMap((line) => {
			const [meta = "", name = ""] = line.split("\t");

			return meta.split(" ")[1] === "blob" && name.endsWith(".md") && name !== "AGENTS.md"
				? [name]
				: [];
		})
		.toSorted();
	const out = git(
		dir,
		["cat-file", "--batch"],
		names.map((name) => `${commit}:${name}\n`).join(""),
	);
	const notes = new Map<string, string>();
	let at = 0;

	for (const name of names) {
		const header = out.stdout.indexOf(10, at);
		const size = Number(out.stdout.subarray(at, header).toString().split(" ")[2]);

		notes.set(
			name.slice(0, -3),
			out.stdout.subarray(header + 1, header + 1 + size).toString("utf8"),
		);

		at = header + 1 + size + 1;
	}

	return { commit, time: new Date(time).toISOString(), notes };
}

/** The note's first `# ` heading, unless the secret scan flags it; then its file name. */
function titleOf(name: string, text: string) {
	const title = /^#\s+(.+?)\s*#*$/m.exec(text)?.[1]?.trim();

	return title !== undefined && secretRules([title]).length === 0 ? title : name;
}

/** The memory notes as sources, one per note, each section a passage. */
export function memorySources(checkout: MemoryCheckout, agent: string, refused: string[] = []) {
	const short = checkout.commit.slice(0, 7);

	return [...checkout.notes].map(([name, text]): Source => {
		const kept = sections(text).filter((section) => {
			const passes = secretRules([section.heading, section.text]).length === 0;

			if (!passes) {
				refused.push(`${name} > ${section.heading}`);
			}

			return passes;
		});
		const id = (index: number) => `s${String(index + 1)}`;

		return {
			id: `memory/${name}`,
			kind: "memory",
			// The citation: where the note is, and the commit its text is from.
			title: `${titleOf(name, text)} (memory/${name}.md @ ${short})`,
			origin: `janet-memory/${name}.md@${checkout.commit}`,
			sourceType: "PRIMARY",
			// Every note is current master: it is as fresh as the commit.
			captured: checkout.time,
			status: "active",
			passages: Object.fromEntries(kept.map((section, index) => [id(index), section.text])),
			headings: Object.fromEntries(kept.map((section, index) => [id(index), section.heading])),
			agent,
		};
	});
}
