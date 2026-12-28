import type { RemoteQuery } from "$app/server";

import { clearHidden } from "./inbox.remote.ts";
import type { Cleared, Hidden, Inbox } from "./schema.ts";

/** Most notifications the server clears in one call. */
export const BATCH = 25;

/** Clear up to a batch of hidden notifications on GitHub, then take them off the list. */
export const clear = async (
	inbox: RemoteQuery<Inbox>,
	batch: readonly Hidden[],
): Promise<Cleared> => {
	const cleared = await clearHidden({
		threads: batch.map(({ id, as, updatedAt }) => ({ id, as, updatedAt })),
	});

	if (inbox.current) {
		inbox.set({
			...inbox.current,
			hidden: inbox.current.hidden.filter(({ id }) => !cleared.ids.includes(id)),
		});
	}

	return cleared;
};
