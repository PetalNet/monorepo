import { BETTER_AUTH_URL } from "$app/env/private";
import { command, form, getRequestEvent, query } from "$app/server";
import { error, redirect } from "@sveltejs/kit";
import { Effect, Schema } from "effect";

import { groveApi } from "./server/api";
import { GroveAuth } from "./server/auth";

const accountEvent = () => {
	const event = getRequestEvent();

	if (!event.locals.actor || !event.locals.user) {
		error(401, "Sign in to manage your account");
	}

	return { event, user: event.locals.user };
};

export const currentAccount = query(() => {
	const { user } = accountEvent();

	return { name: user.name, email: user.email };
});

const AccountInput = Schema.toStandardSchemaV1(
	Schema.Struct({ name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80)) }),
);

export const updateAccount = form(AccountInput, async ({ name }) => {
	const { event, user } = accountEvent();

	await groveApi.run(
		Effect.flatMap(GroveAuth, (auth) => auth.updateAccount(event.request.headers, name)),
		event,
	);

	// Refreshes in this request must see the saved name rather than the hook's pre-update snapshot.
	event.locals.user = { ...user, name };
	await currentAccount().refresh();

	return { saved: true };
});

export const signOut = form(async () => {
	const event = getRequestEvent();

	if (!BETTER_AUTH_URL || event.request.headers.get("origin") !== new URL(BETTER_AUTH_URL).origin) {
		error(403, "Invalid request origin");
	}

	await groveApi.runRaw(
		Effect.flatMap(GroveAuth, (auth) => auth.endSession(event.request.headers, "/")),
		event,
	);

	redirect(303, "/");
});

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

/**
 * The browser reports an unexpected error it rendered as an error page, so it reaches the server's
 * log next to server errors. Only signed-in browsers report, and the text is JSON-encoded: it is
 * the browser's, and must stay one log line.
 */
export const reportClientError = command(
	Schema.toStandardSchemaV1(
		Schema.Struct({ path: text(500), message: text(2000), stack: text(8000) }),
	),
	(report) => {
		if (!getRequestEvent().locals.actor) {
			return;
		}

		console.error(`Grove browser error ${JSON.stringify(report)}`);
	},
);
