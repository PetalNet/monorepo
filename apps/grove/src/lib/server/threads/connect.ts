import { Context, Deferred, Duration, Effect, Layer, Option } from "effect";

import type {
	AccountConnection,
	AccountConnections,
	AccountLoginCode,
	AccountRef,
	EngineAccountsConfig,
} from "../../threads/schema";
import { ActorAuthority, ActorDenied, CurrentPrincipal } from "../actors/authority";
import { loginUrl, parseAuthStatus } from "./engine";
import { Sandbox, type RunningEngine } from "./sandbox";
import { ThreadConflict, ThreadNotFound, type ThreadError } from "./service";

type RequestEffect<A> = Effect.Effect<A, ThreadError, CurrentPrincipal>;

export interface EngineConnectShape {
	/** Every claude account and whether its volume holds a token. */
	readonly connections: RequestEffect<AccountConnections>;
	/** Start `claude setup-token` for an account and return the claude.ai sign-in URL. */
	readonly begin: (input: AccountRef) => RequestEffect<AccountConnection>;
	/** Pass the code claude.ai showed to the waiting login; the account is connected once it exits. */
	readonly complete: (input: AccountLoginCode) => RequestEffect<AccountConnection>;
	/** Sign the account out, so its threads stop until it is connected again. */
	readonly disconnect: (input: AccountRef) => RequestEffect<AccountConnection>;
}

/** @effect-expect-leaking CurrentPrincipal */
export class EngineConnect extends Context.Service<EngineConnect, EngineConnectShape>()(
	"grove/EngineConnect",
) {}

const unavailable = () => Effect.die("Engine accounts are unavailable during build");

export const EngineConnectBuildLayer = Layer.succeed(EngineConnect, {
	connections: unavailable(),
	begin: unavailable,
	complete: unavailable,
	disconnect: unavailable,
});

interface Login {
	readonly engine: RunningEngine;
	readonly url: string;
	readonly exited: Deferred.Deferred<number | null>;
	/** Resolved with claude's complaint when a pasted code is refused; replaced per attempt. */
	refused: Deferred.Deferred<string>;
	/** True once a code was sent, so later output is claude's answer to it. */
	answering: boolean;
}

/** How long claude has to print its sign-in URL, and to accept a pasted code. */
const URL_TIMEOUT = Duration.seconds(60);
const CODE_TIMEOUT = Duration.seconds(60);
/** Output after a code that is not followed by an exit this soon is a refusal. */
const REFUSAL_GRACE = Duration.seconds(5);
/** A sign-in nobody finishes is abandoned. */
const LOGIN_LIFETIME = Duration.minutes(15);

/**
 * Connects a Claude subscription to an engine account from Grove's UI. Grove runs Anthropic's
 * unmodified `claude setup-token` for the account's volume and only relays its sign-in URL and the
 * code the person pastes back: the OAuth flow and its client are claude's own, and the long-lived
 * token it prints goes straight into the volume. Grove never reads it.
 */
export const EngineConnectLayer = (config: { readonly accounts: EngineAccountsConfig }) =>
	Layer.effect(
		EngineConnect,
		Effect.gen(function* () {
			const authority = yield* ActorAuthority;
			const sandbox = yield* Sandbox;
			const logins = new Map<string, Login>();
			const claudeAccounts = config.accounts.filter((account) => account.engine === "claude");

			// Only a person may put a subscription login into Grove; never an agent.
			const person = Effect.flatMap(CurrentPrincipal, (principal) =>
				principal.kind === "person"
					? authority.authorizeActor(principal, "account.connect")
					: Effect.fail(new ActorDenied({ reason: "Only a person can connect an account" })),
			);

			const account = (accountId: string) => {
				const found = claudeAccounts.find((candidate) => candidate.id === accountId);

				return found
					? Effect.succeed(found)
					: Effect.fail(new ThreadNotFound({ message: `No claude engine account ${accountId}` }));
			};

			const end = (accountId: string) =>
				Effect.gen(function* () {
					const login = logins.get(accountId);

					logins.delete(accountId);
					yield* login?.engine.stop ?? Effect.void;
				});

			const connection = (entry: EngineAccountsConfig[number]) =>
				sandbox.authStatus(entry.configVolume).pipe(
					Effect.map(parseAuthStatus),
					Effect.orElseSucceed(() => parseAuthStatus("")),
					Effect.map((status): AccountConnection => ({
						accountId: entry.id,
						label: entry.label,
						email: entry.email ?? null,
						connected: status.loggedIn,
						method: status.method,
						expiresAt: status.expiresAt,
						loginUrl: logins.get(entry.id)?.url ?? null,
					})),
				);

			const conflict = (message: string) => new ThreadConflict({ message });

			return {
				connections: person.pipe(
					Effect.andThen(Effect.forEach(claudeAccounts, connection, { concurrency: 2 })),
					Effect.map((accounts) => ({ accounts })),
				),

				begin: (input) =>
					Effect.gen(function* () {
						yield* person;
						const entry = yield* account(input.accountId);

						// A new sign-in replaces one left waiting.
						yield* end(entry.id);

						const url = yield* Deferred.make<string>();
						const exited = yield* Deferred.make<number | null>();
						const refused = yield* Deferred.make<string>();
						const state: { login: Login | undefined } = { login: undefined };

						const engine = yield* sandbox
							.login(
								{ configVolume: entry.configVolume },
								{
									onLine: (line) =>
										Effect.gen(function* () {
											const found = loginUrl(line);

											if (found) {
												yield* Deferred.succeed(url, found);

												return;
											}

											const text = line.replace(/^Paste code here if prompted >\s*/, "").trim();

											if (state.login?.answering && text !== "") {
												yield* Deferred.succeed(state.login.refused, text);
											}
										}),
									onExit: (code) => Deferred.succeed(exited, code).pipe(Effect.asVoid),
								},
							)
							.pipe(Effect.mapError((error) => conflict(error.message)));

						const offered = yield* Deferred.await(url).pipe(
							Effect.raceFirst(Deferred.await(exited).pipe(Effect.as(undefined))),
							Effect.timeoutOption(URL_TIMEOUT),
							Effect.map(Option.getOrUndefined),
						);

						if (!offered) {
							yield* engine.stop;

							return yield* conflict("claude did not offer a sign-in URL");
						}

						const login: Login = { engine, url: offered, exited, refused, answering: false };

						state.login = login;
						logins.set(entry.id, login);

						yield* Effect.sleep(LOGIN_LIFETIME).pipe(
							Effect.andThen(
								Effect.suspend(() =>
									logins.get(entry.id) === login ? end(entry.id) : Effect.void,
								),
							),
							Effect.forkDetach,
						);

						return yield* connection(entry);
					}),

				complete: (input) =>
					Effect.gen(function* () {
						yield* person;
						const entry = yield* account(input.accountId);
						const login = logins.get(entry.id);

						if (!login || (yield* Deferred.isDone(login.exited))) {
							logins.delete(entry.id);

							return yield* conflict("This sign-in has ended. Start it again.");
						}

						login.refused = yield* Deferred.make<string>();
						login.answering = true;
						// claude's terminal UI takes Enter as a carriage return.
						yield* login.engine.send(`${input.code.trim()}\r`);

						// claude exits once it has the credentials; output without an exit is a refusal.
						const outcome = yield* Deferred.await(login.exited).pipe(
							Effect.map((code) => ({ exited: true as const, code })),
							Effect.raceFirst(
								Deferred.await(login.refused).pipe(
									Effect.flatMap((reason) =>
										Deferred.await(login.exited).pipe(
											Effect.map((code) => ({ exited: true as const, code })),
											Effect.timeoutOption(REFUSAL_GRACE),
											Effect.map(Option.getOrElse(() => ({ exited: false as const, reason }))),
										),
									),
								),
							),
							Effect.timeoutOption(CODE_TIMEOUT),
							Effect.map(
								Option.getOrElse(() => ({
									exited: false as const,
									reason: "claude did not answer the code in time",
								})),
							),
						);

						// After a refusal `claude setup-token` waits to start over with a new URL, so this
						// sign-in is spent either way.
						if (!outcome.exited) {
							yield* end(entry.id);

							return yield* conflict(`${outcome.reason} Start the sign-in again.`);
						}

						logins.delete(entry.id);

						const result = yield* connection(entry);

						return result.connected
							? result
							: yield* conflict("claude finished without a login. Start the sign-in again.");
					}),

				disconnect: (input) =>
					Effect.gen(function* () {
						yield* person;
						const entry = yield* account(input.accountId);

						yield* end(entry.id);

						yield* sandbox
							.logout(entry.configVolume)
							.pipe(Effect.mapError((error) => conflict(error.message)));

						return yield* connection(entry);
					}),
			};
		}),
	);
