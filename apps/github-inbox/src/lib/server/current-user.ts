import { Context } from "effect";

import type { User } from "../schema.ts";

export interface SignedIn extends User {
	/** GitHub OAuth token. It never leaves the server. */
	readonly token: string;
}

/**
 * Whoever made the request. Provided to each request, never to the whole app.
 *
 * @effect-leakable-service
 */
export class CurrentUser extends Context.Service<CurrentUser, SignedIn>()(
	"github-inbox/CurrentUser",
) {}
