import { Context, Effect } from "effect";

import type { VaultView } from "./engine.ts";
import { WriteRejected } from "./errors.ts";
import { tiers, type Tier } from "./schema.ts";

export interface AgentPrincipal {
	readonly agent: string;
	readonly tiers: readonly Tier[];
	readonly adoptUnowned?: true;
}

/** Absent only for trusted in-process administration; every MCP operation requires a principal. */
export const VaultPrincipal = Context.Reference("vault-engine/VaultPrincipal", {
	defaultValue: (): AgentPrincipal | undefined => undefined,
});

export const readableTiers = Effect.map(VaultPrincipal, (principal) => principal?.tiers ?? tiers);

/** Check the IDs embedded in a full record before returning it or including it in a run. */
export const requireReadableRefs = (view: VaultView, ids: readonly string[]) =>
	Effect.flatMap(VaultPrincipal, (principal) => {
		if (
			principal &&
			ids.some((id) => {
				const tier = id.startsWith("memory/") ? "agent" : view.locate(id)?.tier;

				return tier === undefined || !principal.tiers.includes(tier);
			})
		) {
			return Effect.fail(new WriteRejected({ message: "Record unavailable" }));
		}

		return Effect.void;
	});

export const requireTier = (tier: Tier) =>
	Effect.flatMap(readableTiers, (allowed) =>
		allowed.includes(tier)
			? Effect.void
			: Effect.fail(new WriteRejected({ message: "Record unavailable" })),
	);
