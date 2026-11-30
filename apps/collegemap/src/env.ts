import { defineEnvVars } from "@sveltejs/kit/env";

export const variables = defineEnvVars({
	DATABASE_URL: { schema: (input) => input ?? "" },
	// Signs session cookies. Empty here so the build's postbuild analyse runs without it;
	// lib/server/auth.ts refuses to sign or verify a session while it is empty.
	SESSION_SECRET: { schema: (input) => input ?? "" },
	// Invite code for /signup. Empty closes sign-ups: anyone could otherwise make an account.
	SIGNUP_CODE: { schema: (input) => input ?? "" },
});
