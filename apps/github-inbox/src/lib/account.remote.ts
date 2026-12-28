import { form, getRequestEvent } from "$app/server";
import { redirect } from "@sveltejs/kit";
import { Effect, Schema } from "effect";

import { api } from "./server/api.ts";
import { Auth } from "./server/auth.ts";

const SignIn = Schema.toStandardSchemaV1(
	Schema.Struct({
		/** A path in this app. */
		returnTo: Schema.String.check(Schema.isPattern(/^\/(?![/\\])/)),
	}),
);

export const signIn = form(SignIn, async ({ returnTo }) => {
	const event = getRequestEvent();
	const url = await api.runRaw(
		Effect.flatMap(Auth, (auth) => auth.signIn(event.request.headers, returnTo)),
		event,
	);

	redirect(303, url, { external: true });
});

export const signOut = form(async () => {
	const event = getRequestEvent();

	await api.runRaw(
		Effect.flatMap(Auth, (auth) => auth.signOut(event.request.headers)),
		event,
	);

	redirect(303, "/");
});
