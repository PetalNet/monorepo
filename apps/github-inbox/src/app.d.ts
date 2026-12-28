import type { SignedIn } from "#lib/server/current-user.ts";

// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
	namespace App {
		interface Locals {
			/** Holds the GitHub token. Send only `login` and `avatarUrl` to the browser. */
			user: SignedIn | null;
		}
	}
}
