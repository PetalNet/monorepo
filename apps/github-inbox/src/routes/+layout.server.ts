import { BETTER_AUTH_URL, PLAUSIBLE_ORIGIN } from "$app/env/private";

import type { User } from "#lib/schema.ts";
import { syncCookie } from "#lib/server/sync.ts";

import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = ({
	cookies,
	locals: { user },
}): {
	user: User | null;
	synced: boolean;
	agents: readonly string[];
	plausible: { origin: string; domain: string } | null;
} => ({
	user: user && { login: user.login, avatarUrl: user.avatarUrl },
	plausible:
		PLAUSIBLE_ORIGIN !== undefined && BETTER_AUTH_URL !== undefined
			? {
					origin: new URL(PLAUSIBLE_ORIGIN).origin,
					domain: new URL(BETTER_AUTH_URL).hostname,
				}
			: null,
	agents: [...(user?.agents ?? [])],
	synced: user !== null && cookies.get(syncCookie) === user.login,
});
