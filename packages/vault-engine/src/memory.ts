import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
	/** Notes differ from the commit, so a citation of it would not hold their text. */
	readonly dirty: boolean;
	/** Note name (file name without `.md`) to its text. */
	readonly notes: ReadonlyMap<string, string>;
}

const git = (dir: string, args: readonly string[]) =>
	spawnSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});

/**
 * The checkout's commit and every top-level note in it, or nothing when there is no checkout.
 * AGENTS.md is janet-memory's rules for writing notes, not a note.
 */
export function readMemory(root: string): MemoryCheckout | undefined {
	const dir = memoryDir(root);

	if (!existsSync(path.join(dir, ".git"))) {
		return undefined;
	}

	const head = git(dir, ["log", "-1", "--format=%H%x1f%cI"]);
	const [commit = "", time = ""] = head.stdout.trim().split("\u001F");

	if (head.status !== 0 || commit === "") {
		throw new Error(`memory checkout ${dir} has no commit: ${head.stderr.trim()}`);
	}

	const status = git(dir, ["status", "--porcelain", "--", "*.md"]);

	const notes = new Map(
		readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "AGENTS.md")
			.map((entry) => entry.name)
			.toSorted()
			.map((name) => [name.slice(0, -3), readFileSync(path.join(dir, name), "utf8")] as const),
	);

	return {
		commit,
		time: new Date(time).toISOString(),
		dirty: status.status !== 0 || status.stdout.trim() !== "",
		notes,
	};
}

const titleOf = (name: string, text: string) => /^#\s+(.+?)\s*#*$/m.exec(text)?.[1]?.trim() ?? name;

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
