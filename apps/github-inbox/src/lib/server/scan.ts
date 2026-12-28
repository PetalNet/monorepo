import { fromGitHub } from "@unveil/identity/providers/github";
import { report } from "@unveil/identity/report";
import { Cache, Context, Effect, Exit, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { Scan } from "../schema.ts";
import type { CurrentUser } from "./current-user.ts";
import { GitHub, GitHubError } from "./github.ts";

/** Accounts people reported to AgentScan and its maintainers confirmed. */
const REPORTED =
	"https://raw.githubusercontent.com/MatteoGabriele/agentscan/main/data/verified-automations-list.json";

const nothing: Scan = { verdict: null, bountyHunter: false };

/**
 * AgentScan's opinion of GitHub accounts, worked out here from their public activity, so no other
 * service learns whose notifications you get. Everyone who signs in shares the answers.
 */
export class Scans extends Context.Service<
	Scans,
	{
		/** Finds nothing when GitHub does not answer. */
		readonly get: (login: string) => Effect.Effect<Scan, never, CurrentUser>;
	}
>()("github-inbox/Scans") {
	static readonly layer = Layer.effect(
		Scans,
		Effect.gen(function* () {
			const github = yield* GitHub;
			const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
			const reported = yield* Cache.makeWith(
				(url: string) =>
					client.get(url).pipe(
						Effect.flatMap(
							HttpClientResponse.schemaBodyJson(
								Schema.Array(Schema.Struct({ username: Schema.String })),
							),
						),
						Effect.map((list) => new Set(list.map(({ username }) => username.toLowerCase()))),
						Effect.timeout("10 seconds"),
					),
				{
					capacity: 1,
					timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 day" : "5 minutes"),
				},
			);
			const scans = yield* Cache.makeWith(
				Effect.fnUntraced(function* (
					login: string,
				): Effect.fn.Return<Scan, GitHubError, CurrentUser> {
					const [known, account] = yield* Effect.all(
						[
							Effect.orElseSucceed(Cache.get(reported, REPORTED), () => new Set<string>()),
							github.publicActivity(login),
						],
						{ concurrency: "unbounded" },
					);
					const { classification, isBountyHunter, isGitHubApp } = yield* Effect.try({
						try: () => report(fromGitHub(account)),
						catch: (cause) =>
							new GitHubError({ message: "AgentScan could not read this account", cause }),
					});

					if (known.has(login)) {
						return { verdict: "reported", bountyHunter: isBountyHunter };
					}

					return isGitHubApp
						? nothing
						: {
								verdict:
									classification === "automation" || classification === "mixed"
										? classification
										: null,
								bountyHunter: isBountyHunter,
							};
				}),
				{
					capacity: 2000,
					timeToLive: (exit) => (Exit.isSuccess(exit) ? "2 days" : "5 minutes"),
					requireServicesAt: "lookup",
				},
			);

			return {
				get: (login) => Effect.orElseSucceed(Cache.get(scans, login.toLowerCase()), () => nothing),
			};
		}),
	);
}
