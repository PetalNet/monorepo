import { createHash } from "node:crypto";

import { Effect, FileSystem, Option, Schema } from "effect";

import { WriteRejected } from "./errors.ts";
import type { AgentPrincipal } from "./principal.ts";
import { Tier, tiers } from "./schema.ts";

const Grants = Schema.fromJsonString(
	Schema.Array(
		Schema.Struct({
			agent: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/)),
			sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
			tiers: Schema.optionalKey(Schema.Array(Tier)),
		}),
	).check(Schema.isMinLength(1)),
);

/** Only server-managed token digests are stored. Never include the config in a parse error. */
export function parseGrants(json: string) {
	const grants = new Map<string, AgentPrincipal>();
	const agents = new Set<string>();
	const parsed = Schema.decodeOption(Grants)(json, { onExcessProperty: "error" });

	if (Option.isNone(parsed)) {
		throw new Error("Invalid vault agent grants");
	}

	for (const grant of parsed.value) {
		if (grants.has(grant.sha256) || agents.has(grant.agent)) {
			throw new Error("Invalid vault agent grants");
		}

		agents.add(grant.agent);
		grants.set(grant.sha256, { agent: grant.agent, tiers: grant.tiers ?? ["shared"] });
	}

	return (header: string | undefined) => {
		const token = /^Bearer ([a-zA-Z0-9_-]{32,128})$/i.exec(header ?? "")?.[1];

		return token === undefined
			? undefined
			: grants.get(createHash("sha256").update(token).digest("hex"));
	};
}

/**
 * Select a mode once at startup. A configured file that cannot be loaded never selects loopback
 * trust.
 */
export const loadAuthentication = Effect.fnUntraced(function* (
	file: string | undefined,
	serverAgent: string,
) {
	if (file === undefined) {
		return (): AgentPrincipal => ({ agent: serverAgent, tiers, adoptUnowned: true });
	}

	const json = yield* (yield* FileSystem.FileSystem).readFileString(file);

	return yield* Effect.try({
		try: () => parseGrants(json),
		catch: () => new WriteRejected({ message: "Invalid vault agent grants" }),
	});
});
