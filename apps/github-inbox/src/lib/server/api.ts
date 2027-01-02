import { building } from "$app/env";
import {
	BETTER_AUTH_SECRET,
	BETTER_AUTH_URL,
	GITHUB_CLIENT_ID,
	GITHUB_CLIENT_SECRET,
} from "$app/env/private";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
	defaultLogCause,
	mapOperationErrors,
	operation,
	operationError,
	type OperationErrors,
} from "@petalnet/effect-api";
import { createServer, SvelteKitRequestEvent } from "@petalnet/effect-sveltekit";
import * as Sentry from "@sentry/sveltekit";
import { Cause, Context, Data, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import {
	Cleared,
	ClearRequest,
	Inbox,
	Interdiff,
	InterdiffQuery,
	Pulls,
	Scan,
	ScanQuery,
	ThreadRef,
} from "../schema.ts";
import { Auth, AuthError } from "./auth.ts";
import { CurrentUser } from "./current-user.ts";
import { GitHub, GitHubError } from "./github.ts";
import { GitError, githubConfig, Interdiffs } from "./interdiff.ts";
import { Scans } from "./scan.ts";

class SignInRequired extends Data.TaggedError("SignInRequired") {}

const errors = {
	GitHubError: operationError(GitHubError, { status: 502, message: (error) => error.message }),
	GitError: operationError(GitError, { status: 502, message: (error) => error.message }),
} satisfies OperationErrors<GitHubError | GitError>;

const authErrors = {
	SignInRequired: operationError(SignInRequired, {
		status: 401,
		message: "Sign in with GitHub first",
	}),
	AuthError: operationError(AuthError, {
		status: 500,
		message: (error) => error.message,
	}),
} satisfies OperationErrors<SignInRequired | AuthError>;

// Building the app imports this module without the environment, and never signs anyone in.
const authLayer = Layer.unwrap(
	Effect.sync(() => {
		if (building) {
			return Layer.succeed(Auth, {
				user: () => Effect.succeed(null),
				signIn: () => Effect.die("building"),
				signOut: () => Effect.die("building"),
				handler: () => Effect.die("building"),
			});
		}

		return Auth.layer({
			baseUrl: BETTER_AUTH_URL ?? "",
			secret: BETTER_AUTH_SECRET ?? "",
			clientId: GITHUB_CLIENT_ID ?? "",
			clientSecret: GITHUB_CLIENT_SECRET ?? "",
		});
	}),
);

/** Every operation acts as the signed-in user, with their own GitHub token. */
export const api = createServer({
	title: "GitHub Inbox API",
	version: "1.0.0",
	basePath: "/api",
	services: Scans.layer.pipe(
		Layer.provideMerge(GitHub.layer),
		Layer.provide(Interdiffs.layer(githubConfig)),
		Layer.provide([FetchHttpClient.layer, NodeServices.layer]),
		Layer.merge(authLayer),
	),
	mapFailure: mapOperationErrors(errors),
	logCause: (operationName, cause) => {
		defaultLogCause(operationName, cause);

		if (Sentry.isEnabled()) {
			Sentry.captureException(Cause.squash(cause), {
				tags: { operation: operationName },
			});
		}
	},
	auth: {
		browser: Effect.gen(function* () {
			const { locals } = yield* SvelteKitRequestEvent;

			return locals.user ? Context.make(CurrentUser, locals.user) : yield* new SignInRequired();
		}),
		errors: authErrors,
		mcp: false,
	},
	operations: [
		operation({
			name: "inbox.list",
			description:
				"List notifications with what happened since the last read, and the ones the rules hide.",
			method: "GET",
			path: "/notifications",
			input: Schema.Struct({}),
			output: Inbox,
			handler: () => Effect.flatMap(GitHub, (github) => github.inbox),
			errors,
		}),
		operation({
			name: "inbox.read",
			description: "Mark a notification as read, on GitHub too.",
			method: "PATCH",
			path: "/notifications/:id",
			input: ThreadRef,
			output: Schema.Struct({}),
			handler: ({ id }) => Effect.flatMap(GitHub, (github) => Effect.as(github.read(id), {})),
			errors,
		}),
		operation({
			name: "inbox.done",
			description: "Mark a notification as done.",
			method: "DELETE",
			path: "/notifications/:id",
			input: ThreadRef,
			output: Schema.Struct({}),
			handler: ({ id }) => Effect.flatMap(GitHub, (github) => Effect.as(github.done(id), {})),
			errors,
		}),
		operation({
			name: "inbox.clear",
			description: "Mark notifications as done or read, unless they changed since listing.",
			method: "POST",
			path: "/notifications/clear",
			input: ClearRequest,
			output: Cleared,
			handler: (request) => Effect.flatMap(GitHub, (github) => github.clear(request)),
			errors,
		}),
		operation({
			name: "pull.mine",
			description: "List your open pull requests, drafts included.",
			method: "GET",
			path: "/pulls",
			input: Schema.Struct({}),
			output: Pulls,
			handler: () => Effect.flatMap(GitHub, (github) => github.pulls),
			errors,
		}),
		operation({
			name: "person.scan",
			description: "What AgentScan makes of someone's public activity.",
			method: "GET",
			path: "/people/:login/scan",
			input: ScanQuery,
			output: Scan,
			handler: ({ login }) => Effect.flatMap(Scans, (scans) => scans.get(login)),
			errors,
		}),
		operation({
			name: "pull.interdiff",
			description: "What a force-push changed in a pull request, leaving out its base branch.",
			method: "GET",
			path: "/repos/:owner/:repo/pulls/:number/interdiff",
			input: InterdiffQuery,
			output: Interdiff,
			handler: (query) => Effect.flatMap(GitHub, (github) => github.interdiff(query)),
			errors,
		}),
	],
});

if (import.meta.hot) {
	import.meta.hot.dispose(() => void api.dispose());
}
