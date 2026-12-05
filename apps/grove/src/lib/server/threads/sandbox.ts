import type { Cause } from "effect";
import { Context, Data, Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { claudeArgs } from "./engine";
import { fakeEngineArgs, isFakeScenario } from "./fake-engine";

/**
 * Each thread's engine runs in its own container on the host's Docker daemon
 * (Docker-outside-of-Docker): Grove holds the daemon's socket and starts one sibling container per
 * engine. The container sees only its workspace volume and, for a real engine, the account's config
 * volume. Grove never reads either; the login stays on the host where it was made.
 *
 * The engine runs with every permission inside its container, so the container is the boundary: no
 * capabilities, no privilege gain, and a cap on memory, CPU and processes. The account's config
 * volume is shared read-write by that account's threads, because `claude` rotates its login there;
 * a thread can therefore read the login and change the account's settings. Network egress is open.
 */
export interface SandboxConfig {
	/** The Docker CLI. `DOCKER_HOST` in Grove's environment picks the daemon. */
	readonly docker: string;
	/** Built from `apps/grove/sandbox`: Node, git and the unmodified `claude`. */
	readonly sandboxImage: string;
	/** Any image with Node; the fake engine is passed as a script argument. */
	readonly fakeImage: string;
	/** How far in the future the fake engine puts `resetsAt`. */
	readonly fakeResetInSeconds: number;
}

export interface EngineSpec {
	readonly threadId: string;
	readonly sessionId: string;
	readonly resume: boolean;
	readonly engine: "claude" | "fake";
	readonly configVolume: string;
	readonly model: string | null;
	readonly repository: string | null;
}

export interface RunningEngine {
	readonly container: string;
	/** Queue one stream-json line for the engine's stdin. */
	readonly send: (line: string) => Effect.Effect<void>;
	/** End the engine's stdin, so it finishes its turn and exits. */
	readonly close: Effect.Effect<void>;
	/** Remove the container and end the process. Idempotent. */
	readonly stop: Effect.Effect<void>;
}

export interface EngineCallbacks {
	readonly onLine: (line: string) => Effect.Effect<void>;
	readonly onExit: (code: number | null) => Effect.Effect<void>;
}

export class SandboxError extends Data.TaggedError("SandboxError")<{ readonly message: string }> {}

export class Sandbox extends Context.Service<
	Sandbox,
	{
		readonly start: (
			spec: EngineSpec,
			callbacks: EngineCallbacks,
		) => Effect.Effect<RunningEngine, SandboxError>;
		/** Remove containers this Grove started that no thread owns any longer. */
		readonly reap: (keep: ReadonlySet<string>) => Effect.Effect<void>;
		/** Remove a thread's container and workspace volume for good; false if it could not yet. */
		readonly discard: (threadId: string) => Effect.Effect<boolean>;
	}
>()("grove/Sandbox") {}

export const containerName = (threadId: string) => `grove-thread-${threadId}`;

const workspaceVolume = (threadId: string) => `grove-ws-${threadId}`;

const dockerRunArgs = (config: SandboxConfig, spec: EngineSpec) => {
	const name = containerName(spec.threadId);
	const common = [
		"run",
		"-i",
		"--rm",
		// An init process forwards signals, so removing the container stops the engine at once.
		"--init",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--memory=4g",
		"--cpus=2",
		"--pids-limit=1024",
		"--name",
		name,
		"--label",
		"grove.managed=1",
		"--label",
		`grove.thread=${spec.threadId}`,
		"-v",
		`${workspaceVolume(spec.threadId)}:/workspace`,
		"-w",
		"/workspace",
	];

	if (spec.engine === "fake") {
		const scenario = spec.model && isFakeScenario(spec.model) ? spec.model : "rate-limit";

		return [
			...common,
			config.fakeImage,
			...fakeEngineArgs({
				scenario,
				sessionId: spec.sessionId,
				resume: spec.resume,
				resetInSeconds: config.fakeResetInSeconds,
			}),
		];
	}

	return [
		...common,
		"-v",
		`${spec.configVolume}:/home/node/.claude`,
		"-e",
		"CLAUDE_CONFIG_DIR=/home/node/.claude",
		...(spec.repository ? ["-e", `GROVE_REPOSITORY=${spec.repository}`] : []),
		config.sandboxImage,
		...claudeArgs(spec),
	];
};

export const SandboxLayer = (config: SandboxConfig) =>
	Layer.effect(
		Sandbox,
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const runDocker = (args: readonly string[]) =>
				Effect.scoped(
					Effect.gen(function* () {
						const handle = yield* spawner.spawn(
							ChildProcess.make(config.docker, args, { stdin: "ignore", stderr: "ignore" }),
						);
						const output = yield* Stream.mkString(Stream.decodeText(handle.stdout));
						const code = yield* handle.exitCode;

						return { output, ok: code === 0 };
					}),
				);
			const remove = (name: string) => runDocker(["rm", "-f", name]).pipe(Effect.ignore);

			return {
				start: (spec, callbacks) =>
					Effect.gen(function* () {
						const name = containerName(spec.threadId);

						// A container left by a crashed Grove would hold the name.
						yield* remove(name);

						const scope = yield* Scope.make();
						const input = yield* Queue.unbounded<string, Cause.Done>();
						const handle = yield* spawner
							.spawn(
								ChildProcess.make(config.docker, dockerRunArgs(config, spec), {
									stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
									stderr: "inherit",
								}),
							)
							.pipe(
								Scope.provide(scope),
								Effect.onError(() => Scope.close(scope, Exit.void)),
								Effect.mapError((error) => new SandboxError({ message: error.message })),
							);

						yield* handle.stdout.pipe(
							Stream.decodeText,
							Stream.splitLines,
							Stream.runForEach(callbacks.onLine),
							Effect.andThen(handle.exitCode),
							Effect.map((code): number | null => code),
							Effect.orElseSucceed((): number | null => null),
							Effect.flatMap(callbacks.onExit),
							Effect.ensuring(Scope.close(scope, Exit.void)),
							Effect.forkDetach,
						);

						return {
							container: name,
							send: (line) => Queue.offer(input, line).pipe(Effect.asVoid),
							close: Queue.end(input).pipe(Effect.asVoid),
							stop: remove(name).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
						} satisfies RunningEngine;
					}),
				reap: (keep) =>
					Effect.gen(function* () {
						const { output: names } = yield* runDocker([
							"ps",
							"-a",
							"--filter",
							"label=grove.managed=1",
							"--format",
							"{{.Names}}",
						]);

						yield* Effect.forEach(
							names
								.split("\n")
								.map((name) => name.trim())
								.filter((name) => name !== "" && !keep.has(name)),
							remove,
							{ discard: true, concurrency: 1 },
						);
					}).pipe(Effect.ignore),
				discard: (threadId) =>
					remove(containerName(threadId)).pipe(
						Effect.andThen(runDocker(["volume", "rm", "-f", workspaceVolume(threadId)])),
						Effect.map((result) => result.ok),
						Effect.orElseSucceed(() => false),
					),
			};
		}),
	);
