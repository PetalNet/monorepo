import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { Context, Duration, Effect, FileSystem, Layer, Option, Predicate } from "effect";
import type { Scope } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { TierUnreadable, WriteRejected } from "./errors.ts";
import { tiers } from "./schema.ts";
import type { Tier } from "./schema.ts";

const isSystemError = (tag: PlatformError["reason"]["_tag"]) => (error: PlatformError) =>
	Predicate.isTagged(error.reason, tag);

/** Whether a process on this host still runs. */
function alive(pid: number) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}

/** One commit in the repo's history. */
export interface Commit {
	readonly commit: string;
	readonly author: string;
	/** Seconds since the epoch. */
	readonly timestamp: number;
	readonly message: string;
}

export interface CommitInput {
	/** The HEAD the write started from, or "new" when the repo had no commit yet. */
	readonly stamp: string;
	/** Repo-relative note paths and their new content. */
	readonly notes: ReadonlyMap<string, string>;
	readonly message: string;
	readonly author: string;
	readonly seconds: number;
}

export interface RepoShape {
	/** The git working tree that holds every tier's notes. */
	readonly dir: string;
	readonly lockFile: string;
	/** The current commit, or "new" when the repo has none yet. */
	readonly head: Effect.Effect<string, TierUnreadable>;
	/** Every note under the tiers' folders at a commit, by repo-relative path. */
	readonly read: (commit: string) => Effect.Effect<Map<string, string>, TierUnreadable>;
	/**
	 * Commits the notes, only if HEAD is still `stamp` and the working tree holds nothing
	 * uncommitted. A commit is never dated earlier than its parent, so history is in time order. When
	 * the repo has an `origin`, the commit is pushed there.
	 */
	readonly commit: (input: CommitInput) => Effect.Effect<void, WriteRejected>;
	/** Fast-forwards from `origin` when the repo has one. */
	readonly pull: Effect.Effect<void, WriteRejected>;
	/** Commits that touched a tier, oldest first; every commit when no tier is given. */
	readonly log: (tier?: Tier) => Effect.Effect<Commit[], TierUnreadable>;
	/**
	 * Holds the vault's write lock for the scope: one lock for every tier, because a write checks the
	 * other tiers too. It is a hard link to a file naming the holder, which fails if the lock exists.
	 * Only the holder releases it. A lock whose holder is a dead process on this host, or that is
	 * older than an hour, is cleared.
	 */
	readonly lock: Effect.Effect<void, WriteRejected | PlatformError, Scope.Scope>;
}

/** The vault's notes: a git repo at `<root>/notes`, one folder per tier. */
export class Repo extends Context.Service<Repo, RepoShape>()("vault-engine/Repo") {
	static readonly make = (root: string, host = os.hostname()) => makeRepo(root, host);
	static readonly layer = (root: string, host = os.hostname()) =>
		Layer.effect(Repo, makeRepo(root, host));
}

const notesDir = (root: string) => path.join(root, "notes");

const reject = (message: string) => new WriteRejected({ message });

const makeRepo = Effect.fnUntraced(function* (root: string, host: string) {
	const fs = yield* FileSystem.FileSystem;
	const dir = notesDir(root);

	const git = (args: readonly string[], options: { input?: string; env?: object } = {}) => {
		const result = spawnSync("git", ["-C", dir, ...args], {
			input: options.input,
			maxBuffer: 4 * 1024 * 1024 * 1024,
			env: {
				...process.env,
				// The repo is the vault's own: no user or system config changes what it stores.
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				...options.env,
			},
		});

		if (result.error !== undefined || result.status !== 0) {
			throw new Error(
				`git ${args[0] ?? ""}: ${result.error?.message ?? result.stderr.toString().trim()}`,
			);
		}

		return result.stdout;
	};

	const reading = <A>(run: () => A) =>
		Effect.try({
			try: run,
			catch: (cause) => new TierUnreadable({ tier: "repo", reason: String(cause) }),
		});
	const writing = <A>(run: () => A) =>
		Effect.try({ try: run, catch: (cause) => reject(`Nothing was saved: ${String(cause)}`) });

	yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });

	if (!(yield* fs.exists(path.join(dir, ".git")))) {
		yield* reading(() => git(["init", "-q", "-b", "main"]));
	}

	// The repo opens as an Obsidian vault; Obsidian's own state is never vault content, and as
	// untracked files it would make every write refuse a dirty tree. `memory/` is a janet-memory
	// checkout read in place (memory.ts): beside the tiers in Obsidian, never in this repo.
	yield* fs
		.writeFileString(path.join(dir, ".git", "info", "exclude"), ".obsidian/\n.trash/\n/memory/\n")
		.pipe(Effect.mapError((error) => new TierUnreadable({ tier: "repo", reason: error.message })));

	const headNow = () => {
		const result = spawnSync("git", ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"], {
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		});

		return result.status === 0 ? result.stdout.toString().trim() : "new";
	};

	const hasOrigin = () => git(["remote"]).toString().split("\n").includes("origin");

	const read = (commit: string) =>
		reading(() => {
			const notes = new Map<string, string>();

			if (commit === "new") {
				return notes;
			}

			const entries = git(["ls-tree", "-r", "-z", commit])
				.toString()
				.split("\0")
				.filter(Boolean)
				.map((line) => {
					const tab = line.indexOf("\t");

					return { object: line.slice(0, tab).split(" ")[2] ?? "", file: line.slice(tab + 1) };
				})
				.filter((entry) => entry.file.endsWith(".md"));

			if (entries.length === 0) {
				return notes;
			}

			const out = git(["cat-file", "--batch"], {
				input: `${entries.map((entry) => entry.object).join("\n")}\n`,
			});
			let at = 0;

			for (const entry of entries) {
				const header = out.indexOf(10, at);
				const size = Number(out.subarray(at, header).toString().split(" ")[2]);

				notes.set(entry.file, out.subarray(header + 1, header + 1 + size).toString("utf8"));
				at = header + 1 + size + 1;
			}

			return notes;
		});

	const log = (tier?: Tier) =>
		reading(() =>
			headNow() === "new"
				? []
				: git([
						"log",
						"--reverse",
						"-z",
						"--format=%H%x1f%an%x1f%ct%x1f%B",
						"HEAD",
						...(tier === undefined ? [] : ["--", `${tier}/`]),
					])
						.toString()
						.split("\0")
						.filter(Boolean)
						.map((entry): Commit => {
							const [commit = "", author = "", time = "0", message = ""] = entry.split("\u001F");

							return { commit, author, timestamp: Number(time), message: message.trimEnd() };
						}),
		);

	const pull = writing(() => {
		if (hasOrigin()) {
			git(["pull", "-q", "--ff-only", "origin", "main"]);
		}
	});

	const commit = (input: CommitInput) =>
		Effect.gen(function* () {
			if (headNow() !== input.stamp) {
				return yield* reject("The vault changed during this write; nothing was saved, retry");
			}

			if ((yield* writing(() => git(["status", "--porcelain", "--", ...tiers]))).length > 0) {
				return yield* reject(
					`The vault repo ${dir} has uncommitted changes; nothing was saved until they are committed or discarded`,
				);
			}

			const paths = [...input.notes.keys()];

			if (paths.length === 0) {
				return;
			}

			yield* Effect.gen(function* () {
				for (const [relative, content] of input.notes) {
					const file = path.join(dir, relative);

					yield* fs.makeDirectory(path.dirname(file), { recursive: true });
					yield* fs.writeFileString(file, content);
				}
			}).pipe(Effect.mapError((error) => reject(`Nothing was saved: ${error.message}`)));

			yield* writing(() => {
				const parent =
					input.stamp === "new" ? 0 : Number(git(["log", "-1", "--format=%ct"]).toString());
				const date = `@${String(Math.max(input.seconds, parent))} +0000`;

				git(["add", "--", ...paths]);

				// A write that set every record to what it already was changes nothing: no commit.
				if (git(["status", "--porcelain", "--", ...tiers]).length === 0) {
					return;
				}

				git(
					["commit", "-q", "--no-verify", "--cleanup=verbatim", "--allow-empty-message", "-F", "-"],
					{
						input: input.message,
						env: {
							GIT_AUTHOR_NAME: input.author,
							GIT_AUTHOR_EMAIL: input.author,
							GIT_COMMITTER_NAME: input.author,
							GIT_COMMITTER_EMAIL: input.author,
							GIT_AUTHOR_DATE: date,
							GIT_COMMITTER_DATE: date,
						},
					},
				);
			}).pipe(
				// A commit that failed leaves the notes it wrote; put the tree back as HEAD has it.
				Effect.tapError(() =>
					Effect.sync(() => {
						try {
							// An unborn HEAD has nothing to reset to: unstage the new notes instead.
							git(
								input.stamp === "new"
									? ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...paths]
									: ["reset", "-q", "--hard"],
							);

							git(["clean", "-q", "-f", "--", ...paths]);
						} catch {
							// The next write refuses the dirty tree and says so.
						}
					}),
				),
			);

			// The commit has landed: from here a failure is a warning, never an error a caller retries.
			yield* writing(() => {
				if (hasOrigin()) {
					git(["push", "-q", "origin", "HEAD:main"]);
				}
			}).pipe(
				Effect.catch((error) =>
					Effect.logWarning(`Committed, but the push to origin failed: ${error.message}`),
				),
			);
		});

	const lockFile = path.join(root, "vault.lock");
	const lock = Effect.suspend(() => {
		const token = `${host}:${String(process.pid)}:${randomBytes(8).toString("hex")}`;
		const mine = `${lockFile}.${randomBytes(8).toString("hex")}`;

		const clearDead = Effect.gen(function* () {
			const holder = yield* fs.readFileString(lockFile);
			const info = yield* fs.stat(lockFile);
			const [holderHost, pid] = holder.split(":");
			const age =
				Date.now() - Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() });

			if (age <= 3_600_000 && (holderHost !== host || alive(Number(pid)))) {
				return false;
			}

			// Rename, then look at what was renamed: if another waiter cleared the dead lock first and
			// a live writer has since taken it, this set a live lock aside and must hand it back.
			const aside = `${lockFile}.dead.${randomBytes(4).toString("hex")}`;

			yield* fs.rename(lockFile, aside);

			if ((yield* fs.readFileString(aside)) !== holder) {
				yield* fs.link(aside, lockFile).pipe(Effect.ignore);
			}

			yield* fs.remove(aside, { force: true });

			return true;
		}).pipe(Effect.orElseSucceed(() => false));

		const take: Effect.Effect<void, PlatformError> = Effect.gen(function* () {
			yield* fs.writeFileString(mine, token);
			yield* fs.link(mine, lockFile);
		}).pipe(
			Effect.catchIf(isSystemError("AlreadyExists"), () =>
				clearDead.pipe(
					Effect.flatMap((cleared) =>
						cleared ? take : Effect.sleep(Duration.millis(25)).pipe(Effect.andThen(take)),
					),
				),
			),
		);

		const release = Effect.gen(function* () {
			const holder = yield* fs.readFileString(lockFile).pipe(Effect.orElseSucceed(() => ""));

			if (holder === token) {
				yield* fs.remove(lockFile, { force: true });
			}
		}).pipe(Effect.ensuring(fs.remove(mine, { force: true }).pipe(Effect.ignore)), Effect.ignore);

		return Effect.acquireRelease(
			take.pipe(
				Effect.timeoutOrElse({
					duration: Duration.minutes(2),
					orElse: () => Effect.fail(reject("Timed out waiting for the vault lock")),
				}),
				Effect.onError(() => fs.remove(mine, { force: true }).pipe(Effect.ignore)),
			),
			() => release,
		);
	});

	return {
		dir,
		lockFile,
		head: reading(headNow),
		read,
		commit,
		pull,
		log,
		lock,
	} satisfies RepoShape;
});
