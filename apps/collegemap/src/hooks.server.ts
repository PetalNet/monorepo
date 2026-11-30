import { building } from "$app/env";
import type { Handle, ServerInit } from "@sveltejs/kit/hooks";

import { getSession, sessionSecret } from "#lib/server/auth.ts";

// Refuse to start without a session secret, rather than serve pages that fail on first login.
export const init: ServerInit = () => {
	if (!building) {
		sessionSecret();
	}
};

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.user = await getSession(event.cookies);

	return resolve(event);
};
