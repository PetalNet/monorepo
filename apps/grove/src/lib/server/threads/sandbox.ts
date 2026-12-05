import type { Cause } from "effect";
import { Context, Data, Effect, Exit, Layer, Queue, Scope, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { claudeArgs } from "./engine";
import { fakeEngineArgs, isFakeScenario } from "./fake-engine";

/**
 * Each thread's engine runs in its own container on the host's Docker daemon
 * (Docker-outside-of-Docker): Grove holds the daemon's socket and starts one sibling container per
 * engine. The container sees only its own volumes and, for a real engine, the account's volume.
 * Grove never reads them; the login stays on the host where it was made.
 *
 * The engine runs with every permission inside its container, so the container is the boundary: no
 * capabilities, no privilege gain, and a cap on memory, CPU and processes. The account's volume
 * holds only the long-lived token `claude setup-token` made, which needs no rotation, so threads
 * mount it read-only; each thread keeps its own claude config and sessions in its own volume. A
 * thread can read the token it runs on but cannot change the account's login or see another
 * thread's sessions.
 *
 * Egress is an allowlist. Engine containers join an internal network whose only way out is Grove's
 * proxy container (`sandbox/egress.mjs`), which tunnels HTTPS to the listed hosts and refuses the
 * rest; the fake engine gets no network at all.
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
	/** Hosts engines may reach over HTTPS; a leading "." also allows subdomains. */
	readonly egressAllow: readonly string[];
}

/**
 * Claude's API and its sign-in token exchange, plus GitHub and npm so a thread can clone, push and
 * install. Override with `GROVE_EGRESS_ALLOW`.
 */
export const DEFAULT_EGRESS_ALLOW = [
	"api.anthropic.com",
	"platform.claude.com",
	"claude.ai",
	"github.com",
	"api.github.com",
	"codeload.github.com",
	".githubusercontent.com",
	"registry.npmjs.org",
];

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
		/**
		 * Run `claude setup-token` for an account's volume (`sandbox/connect.sh`). Its output lines
		 * (the sign-in URL, then claude's answer to a pasted code) reach `onLine`; the code goes to
		 * `send`. It exits once the token is stored in the volume.
		 */
		readonly login: (
			account: { readonly configVolume: string },
			callbacks: EngineCallbacks,
		) => Effect.Effect<RunningEngine, SandboxError>;
		/** `claude auth status --json` with an account's token. */
		readonly authStatus: (configVolume: string) => Effect.Effect<string, SandboxError>;
		/** Delete an account's token, so its threads stop until it is connected again. */
		readonly logout: (configVolume: string) => Effect.Effect<void, SandboxError>;
	}
>()("grove/Sandbox") {}

export const containerName = (threadId: string) => `grove-thread-${threadId}`;

const loginContainerName = (configVolume: string) => `grove-login-${configVolume}`;

/** The engine runs with every permission inside its container, so the container is the boundary. */
const hardening = [
	// An init process forwards signals, so removing the container stops the engine at once.
	"--init",
	"--cap-drop=ALL",
	"--security-opt=no-new-privileges",
	"--memory=4g",
	"--cpus=2",
	"--pids-limit=1024",
];

const EGRESS_NETWORK = "grove-sandbox";
const EGRESS_PROXY = "grove-egress";
const EGRESS_URL = `http://${EGRESS_PROXY}:3128`;

/** On the internal network, with every client that honours a proxy variable sent through it. */
const egress = [
	"--network",
	EGRESS_NETWORK,
	...["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].flatMap((name) => [
		"-e",
		`${name}=${EGRESS_URL}`,
	]),
];

/** The account's volume; only connecting and disconnecting may write it. */
const accountVolume = (configVolume: string, access: "ro" | "rw") => [
	"-v",
	`${configVolume}:/grove-account:${access}`,
];

const workspaceVolume = (threadId: string) => `grove-ws-${threadId}`;
/** The thread's own claude config: settings, history and the sessions it resumes. */
const threadConfigVolume = (threadId: string) => `grove-cfg-${threadId}`;

const dockerRunArgs = (config: SandboxConfig, spec: EngineSpec) => {
	const name = containerName(spec.threadId);
	const common = [
		"run",
		"-i",
		"--rm",
		...hardening,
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
			"--network",
			"none",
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
		...egress,
		...accountVolume(spec.configVolume, "ro"),
		"-v",
		`${threadConfigVolume(spec.threadId)}:/home/node/.claude`,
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
			/** A short command with an account's volume, in the sandbox image. */
			const withAccount = (configVolume: string, access: "ro" | "rw", command: readonly string[]) =>
				runDocker([
					"run",
					"--rm",
					...hardening,
					"--label",
					"grove.managed=1",
					// Reading the token's status and deleting it need no network.
					"--network",
					"none",
					...accountVolume(configVolume, access),
					config.sandboxImage,
					...command,
				]).pipe(
					Effect.mapError((error) => new SandboxError({ message: error.message })),
					Effect.flatMap((result) =>
						result.ok
							? Effect.succeed(result.output)
							: Effect.fail(new SandboxError({ message: `${command.join(" ")} failed` })),
					),
				);
			const failed = (message: string) => (result: { readonly ok: boolean }) =>
				result.ok ? Effect.void : Effect.fail(new SandboxError({ message }));
			/** Marks the proxy with what it was started from, so a change restarts it. */
			const egressKey = `${config.sandboxImage} ${config.egressAllow.join(",")}`;
			const egressLock = yield* Semaphore.make(1);
			/**
			 * The internal network and its proxy, made before the first engine that needs them. They
			 * outlive Grove (the proxy restarts with the daemon), so this is usually one inspect.
			 */
			const ensureEgress = egressLock
				.withPermits(1)(
					Effect.gen(function* () {
						const current = yield* runDocker([
							"inspect",
							"-f",
							'{{.State.Running}} {{index .Config.Labels "grove.egress"}}',
							EGRESS_PROXY,
						]);

						if (current.ok && current.output.trim() === `true ${egressKey}`) {
							return;
						}

						// Fails when the network exists, which is fine.
						yield* runDocker(["network", "create", "--internal", EGRESS_NETWORK]);
						yield* remove(EGRESS_PROXY);

						yield* runDocker([
							"run",
							"-d",
							"--name",
							EGRESS_PROXY,
							"--restart",
							"unless-stopped",
							"--label",
							`grove.egress=${egressKey}`,
							"--cap-drop=ALL",
							"--security-opt=no-new-privileges",
							"--memory=256m",
							"--pids-limit=256",
							"-e",
							`GROVE_EGRESS_ALLOW=${config.egressAllow.join(",")}`,
							config.sandboxImage,
							"grove-egress",
						]).pipe(Effect.flatMap(failed("Could not start the egress proxy")));

						yield* runDocker(["network", "connect", EGRESS_NETWORK, EGRESS_PROXY]).pipe(
							Effect.flatMap(failed("Could not connect the egress proxy to its network")),
						);
					}),
				)
				.pipe(
					Effect.catchTag("PlatformError", (error) =>
						Effect.fail(new SandboxError({ message: error.message })),
					),
				);
			/** One long-lived container whose stdin Grove writes and whose output lines it reads. */
			const interactive = (
				name: string,
				args: readonly string[],
				output: "stdout" | "all",
				callbacks: EngineCallbacks,
			) =>
				Effect.gen(function* () {
					// A container left by a crashed Grove would hold the name.
					yield* remove(name);

					const scope = yield* Scope.make();
					const input = yield* Queue.unbounded<string, Cause.Done>();
					const handle = yield* spawner
						.spawn(
							ChildProcess.make(config.docker, args, {
								stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
								stderr: output === "all" ? "pipe" : "inherit",
							}),
						)
						.pipe(
							Scope.provide(scope),
							Effect.onError(() => Scope.close(scope, Exit.void)),
							Effect.mapError((error) => new SandboxError({ message: error.message })),
						);

					yield* (output === "all" ? handle.all : handle.stdout).pipe(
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
				});

			return {
				start: (spec, callbacks) =>
					(spec.engine === "fake" ? Effect.void : ensureEgress).pipe(
						Effect.andThen(
							interactive(
								containerName(spec.threadId),
								dockerRunArgs(config, spec),
								"stdout",
								callbacks,
							),
						),
					),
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
						Effect.andThen(
							runDocker([
								"volume",
								"rm",
								"-f",
								workspaceVolume(threadId),
								threadConfigVolume(threadId),
							]),
						),
						Effect.map((result) => result.ok),
						Effect.orElseSucceed(() => false),
					),
				login: (account, callbacks) => {
					const name = loginContainerName(account.configVolume);

					return ensureEgress.pipe(
						Effect.andThen(
							interactive(
								name,
								[
									"run",
									"-i",
									"--rm",
									...hardening,
									"--name",
									name,
									"--label",
									"grove.managed=1",
									...egress,
									...accountVolume(account.configVolume, "rw"),
									config.sandboxImage,
									"grove-connect",
								],
								"all",
								callbacks,
							),
						),
					);
				},
				authStatus: (configVolume) =>
					withAccount(configVolume, "ro", ["claude", "auth", "status", "--json"]),
				logout: (configVolume) =>
					withAccount(configVolume, "rw", ["rm", "-f", "/grove-account/oauth-token"]).pipe(
						Effect.asVoid,
					),
			};
		}),
	);
