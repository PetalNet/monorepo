import { tmpdir } from "node:os";
import path from "node:path";

import { Context, Data, Effect, FileSystem, Layer, RcMap, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { Interdiff, InterdiffQuery } from "../schema.ts";
import { CurrentUser } from "./current-user.ts";

export class GitError extends Data.TaggedError("GitError")<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export interface InterdiffConfig {
	/** Holds one bare, blobless repository per GitHub repository. Safe to delete. */
	readonly cache: string;
	/** Where repositories are fetched from: `${remote}/${owner}/${repo}`. */
	readonly remote: string;
}

/** What GitHub says about a pull request. Having it shows that the user can see the pull request. */
export interface Pull {
	readonly title: string;
	/** The repository's permanent ID. */
	readonly repoId: number;
	/** Every commit the base branch is known to have pointed at. */
	readonly bases: readonly string[];
}

export const githubConfig: InterdiffConfig = {
	cache: path.join(tmpdir(), "petalnet-github-inbox"),
	remote: "https://github.com",
};

/**
 * What a force-push changed in the pull request itself.
 *
 * Comparing the two heads directly also shows everything the base branch gained in between. So the
 * old version is first replayed onto the new version's base, as a rebase would, and the result is
 * compared with the new version. A plain rebase compares equal.
 */
export class Interdiffs extends Context.Service<
	Interdiffs,
	{
		readonly load: (
			query: InterdiffQuery,
			pull: Pull,
		) => Effect.Effect<Interdiff, GitError, CurrentUser>;
	}
>()("github-inbox/Interdiffs") {
	static readonly layer = (config: InterdiffConfig) =>
		Layer.effect(
			Interdiffs,
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
				// One git process per repository at a time: concurrent fetches fight over its refs.
				const locks = yield* RcMap.make({ lookup: (_repoId: number) => Semaphore.make(1) });

				// Passed through the environment, so the token stays out of argument lists and the lazy
				// blob fetches that merge-tree and diff start inherit it.
				const environment = (remote: string, token: string) => {
					const settings = {
						"core.quotePath": "false",
						"gc.auto": "0",
						"maintenance.auto": "false",
						"remote.origin.url": remote,
						"remote.origin.promisor": "true",
						"remote.origin.partialCloneFilter": "blob:none",
						[`http.${config.remote}/.extraHeader`]: `Authorization: Basic ${btoa(`x-access-token:${token}`)}`,
					};

					return Object.fromEntries([
						["GIT_TERMINAL_PROMPT", "0"],
						["GIT_CONFIG_COUNT", Object.keys(settings).length.toString()],
						...Object.entries(settings).flatMap(([key, value], index) => [
							[`GIT_CONFIG_KEY_${index.toString()}`, key],
							[`GIT_CONFIG_VALUE_${index.toString()}`, value],
						]),
					]) as Record<string, string>;
				};

				const compare = Effect.fnUntraced(function* (
					{ owner, repo, before, after }: InterdiffQuery,
					{ title, repoId, bases }: Pull,
				) {
					const { token } = yield* CurrentUser;
					// People share this cache. Whoever can see the pull request can fetch every commit in
					// it. The ID keeps out a different repository that later takes the same name.
					const directory = path.join(config.cache, `${repoId.toString()}.git`);
					const env = environment(`${config.remote}/${owner}/${repo}`, token);

					/** Run git, failing on any exit code but 0 and the ones given. */
					const git = (args: readonly string[], allowed: readonly number[] = []) =>
						Effect.gen(function* () {
							const handle = yield* spawner.spawn(
								ChildProcess.make("git", ["--git-dir", directory, ...args], {
									env,
									extendEnv: true,
									stdin: "ignore",
								}),
							);
							const [stdout, stderr, code] = yield* Effect.all(
								[
									Stream.mkString(Stream.decodeText(handle.stdout)),
									Stream.mkString(Stream.decodeText(handle.stderr)),
									handle.exitCode,
								],
								{ concurrency: "unbounded" },
							);

							if (code !== 0 && !allowed.includes(code)) {
								return yield* new GitError({
									message: `git ${args[0] ?? ""} failed`,
									cause: stderr.trim(),
								});
							}

							return { code, stdout };
						}).pipe(
							Effect.scoped,
							Effect.catchTag("PlatformError", (cause) =>
								Effect.fail(new GitError({ message: "Could not run git", cause })),
							),
						);

					// Private: it holds the contents of private repositories.
					yield* fs
						.makeDirectory(config.cache, { recursive: true, mode: 0o700 })
						.pipe(
							Effect.mapError(
								(cause) => new GitError({ message: "Could not create the git cache", cause }),
							),
						);

					yield* git(["init", "--quiet", "--bare"]);

					// Refs keep fetched commits, so the next fetch of this repository is incremental.
					yield* git([
						"fetch",
						"--quiet",
						"--no-tags",
						"--no-write-fetch-head",
						"--filter=blob:none",
						"origin",
						...[...new Set([before, after, ...bases])].map((oid) => `+${oid}:refs/seen/${oid}`),
					]).pipe(
						Effect.mapError(
							({ cause }) =>
								new GitError({ message: "GitHub no longer has one of these versions", cause }),
						),
					);

					// Of every place the base branch has been, git picks the closest one each version sits on.
					const baseOf = (oid: string) =>
						Effect.map(git(["merge-base", oid, ...bases]), ({ stdout }) => stdout.trim());
					const oldBase = yield* baseOf(before);
					const newBase = yield* baseOf(after);
					const replay = yield* git(
						[
							"merge-tree",
							"--write-tree",
							"--no-messages",
							"--name-only",
							"-z",
							`--merge-base=${oldBase}`,
							newBase,
							before,
						],
						[1],
					);
					const [tree = "", ...conflicts] = replay.stdout.split("\0").filter(Boolean);
					const patch = yield* git([
						"diff",
						"--no-color",
						"--no-ext-diff",
						"--no-textconv",
						"--find-renames",
						tree,
						after,
					]);

					return {
						title,
						rebased: oldBase !== newBase,
						patch: patch.stdout,
						conflicts,
					};
				});

				return {
					load: Effect.fnUntraced(function* (query, pull) {
						const lock = yield* RcMap.get(locks, pull.repoId);

						return yield* lock.withPermit(compare(query, pull));
					}, Effect.scoped),
				};
			}),
		);
}
