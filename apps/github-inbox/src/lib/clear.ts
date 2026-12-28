import type { RemoteQuery } from "$app/server";

import { clearThreads } from "./inbox.remote.ts";
import type { Cleared, Hidden, Inbox } from "./schema.ts";

/** Most notifications the server clears in one call. */
export const BATCH = 25;

/** Show on the list what GitHub has marked. */
export const settle = (
	inbox: RemoteQuery<Inbox>,
	ids: readonly string[],
	as: Hidden["as"],
): void => {
	if (!inbox.current) {
		return;
	}

	const { items, hidden } = inbox.current;

	inbox.set({
		...inbox.current,
		items:
			as === "read"
				? items.map((item) => (ids.includes(item.id) ? { ...item, unread: false } : item))
				: items.filter(({ id }) => !ids.includes(id)),
		hidden: hidden.filter(({ id }) => !ids.includes(id)),
	});
};

/**
 * Mark up to a batch of notifications on GitHub, then on the list. Leaves alone any that changed
 * since they were listed.
 */
export const clear = async (
	inbox: RemoteQuery<Inbox>,
	batch: readonly Pick<Hidden, "id" | "as" | "updatedAt">[],
): Promise<Cleared> => {
	const cleared = await clearThreads({
		threads: batch.map(({ id, as, updatedAt }) => ({ id, as, updatedAt })),
	});

	for (const as of ["done", "read"] as const) {
		const ids = batch.filter((thread) => thread.as === as).map(({ id }) => id);

		settle(
			inbox,
			ids.filter((id) => cleared.ids.includes(id)),
			as,
		);
	}

	return cleared;
};
