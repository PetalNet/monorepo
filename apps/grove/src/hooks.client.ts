import type { HandleClientError } from "@sveltejs/kit/hooks";

import { reportClientError } from "#lib/client-errors.remote.ts";

/** An unexpected error in the browser would otherwise never reach the server's log. */
export const handleError: HandleClientError = (caught) => {
	if (caught.kind !== "unknown") {
		return;
	}

	const { error, event } = caught;

	void reportClientError({
		path: event.url.pathname.slice(0, 500),
		message: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
		stack: (error instanceof Error ? (error.stack ?? "") : "").slice(0, 8000),
	}).catch(() => undefined);
};
