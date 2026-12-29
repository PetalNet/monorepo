import { getRequestEvent } from "$app/server";
import { isAPIError } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { refreshAccessToken } from "better-auth/oauth2";
import { sveltekitCookies } from "better-auth/svelte-kit";
import { Cache, Context, Data, Effect, Exit, Layer } from "effect";

import type { SignedIn } from "./current-user.ts";

export class AuthError extends Data.TaggedError("AuthError")<{
	readonly message: string;
	readonly cause: unknown;
}> {}

export interface AuthConfig {
	readonly baseUrl: string;
	readonly secret: string;
	readonly clientId: string;
	readonly clientSecret: string;
}

/**
 * Sign-in with GitHub. There is no database: the session and the GitHub token live in encrypted,
 * HTTP-only cookies. The server keeps renewed tokens in memory for an hour.
 */
export class Auth extends Context.Service<
	Auth,
	{
		readonly user: (headers: Headers) => Effect.Effect<SignedIn | null, AuthError>;
		/** Start signing in, and get the GitHub page to send the browser to. */
		readonly signIn: (headers: Headers, returnTo: string) => Effect.Effect<string, AuthError>;
		readonly signOut: (headers: Headers) => Effect.Effect<void, AuthError>;
		/** Answers GitHub's redirect back. */
		readonly handler: (request: Request) => Effect.Effect<Response>;
	}
>()("github-inbox/Auth") {
	static readonly layer = (config: AuthConfig) =>
		Layer.effect(
			Auth,
			Effect.gen(function* () {
				/**
				 * Renewed tokens by the refresh token that got them. GitHub takes each refresh token once,
				 * but requests keep sending the old one until the browser stores the new cookie, which it
				 * never does if the tab closes first. GitHub's tokens last eight hours.
				 */
				const renewed = yield* Cache.makeWith(
					(refreshToken: string) =>
						Effect.tryPromise({
							try: () =>
								refreshAccessToken({
									refreshToken,
									options: { clientId: config.clientId, clientSecret: config.clientSecret },
									tokenEndpoint: "https://github.com/login/oauth/access_token",
								}),
							catch: (cause) =>
								new AuthError({ message: "Could not renew the GitHub token", cause }),
						}),
					{ capacity: 1000, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 hour" : 0) },
				);
				const services = yield* Effect.context();
				const auth = betterAuth({
					appName: "GitHub Inbox",
					baseURL: config.baseUrl,
					secret: config.secret,
					account: { encryptOAuthTokens: true },
					// Only the server may read the token.
					disabledPaths: ["/get-access-token", "/refresh-token", "/account-info", "/list-accounts"],
					socialProviders: {
						github: {
							clientId: config.clientId,
							clientSecret: config.clientSecret,
							// GitHub has no read-only scope for private repositories.
							scope: ["notifications", "repo"],
							mapProfileToUser: (profile) => ({ name: profile.login }),
							refreshAccessToken: (refreshToken) =>
								Effect.runPromiseWith(services)(Cache.get(renewed, refreshToken)),
						},
					},
					plugins: [sveltekitCookies(getRequestEvent)],
				});
				const call = <A>(message: string, run: () => Promise<A>) =>
					Effect.tryPromise({ try: run, catch: (cause) => new AuthError({ message, cause }) });

				return {
					user: Effect.fnUntraced(function* (headers: Headers) {
						const session = yield* call("Could not read the session", () =>
							auth.api.getSession({ headers }),
						);

						if (!session) {
							return null;
						}

						const token = yield* call("Could not read the GitHub token", () =>
							auth.api.getAccessToken({ headers, body: { useAccountCookie: true } }),
						).pipe(
							// Without its token cookie a session is no use; sign in again.
							Effect.catchIf(
								({ cause }) => isAPIError(cause),
								() => Effect.succeed(null),
							),
						);

						return token
							? {
									login: session.user.name,
									avatarUrl: session.user.image ?? null,
									token: token.accessToken,
								}
							: null;
					}),
					signIn: Effect.fnUntraced(function* (headers: Headers, returnTo: string) {
						const { url } = yield* call("Could not start signing in", () =>
							auth.api.signInSocial({
								headers,
								body: {
									provider: "github",
									callbackURL: returnTo,
									errorCallbackURL: "/",
									disableRedirect: true,
								},
							}),
						);

						return url ?? (yield* Effect.die("Better Auth gave no GitHub sign-in page"));
					}),
					signOut: (headers) =>
						Effect.asVoid(call("Could not sign out", () => auth.api.signOut({ headers }))),
					handler: (request) => Effect.promise(() => auth.handler(request)),
				};
			}),
		);
}
