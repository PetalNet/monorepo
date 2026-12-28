import type { User } from "#lib/schema.ts";
import { syncCookie } from "#lib/server/sync.ts";

import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = ({
	cookies,
	locals: { user },
}): { user: User | null; synced: boolean } => ({
	user: user && { login: user.login, avatarUrl: user.avatarUrl },
	synced: user !== null && cookies.get(syncCookie) === user.login,
});
