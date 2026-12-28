<script lang="ts">
	import { browser } from "$app/env";

	import { getScan } from "#lib/inbox.remote.ts";
	import type { Person } from "#lib/schema.ts";

	let { person }: { person: Person } = $props();

	const verdicts = {
		reported: { label: "AI", why: "People reported this account to AgentScan as automated" },
		automation: { label: "Likely AI", why: "AgentScan finds this account's activity automated" },
		mixed: {
			label: "Suspicious",
			why: "AgentScan finds some of this account's activity automated",
		},
	};
	// Labels arrive after the page: they need several requests to GitHub for each person.
	const query = $derived(browser && person.scan ? getScan({ login: person.login }) : undefined);
	const scan = $derived(query?.current);
	const labels = $derived([
		...(scan?.verdict ? [{ ...verdicts[scan.verdict], verdict: scan.verdict }] : []),
		...(scan?.bountyHunter
			? [
					{
						label: "Bounty hunter",
						why: "AgentScan finds this account working on paid bounties",
						verdict: "mixed",
					},
				]
			: []),
	]);
</script>

{#each labels as { label, why, verdict } (label)}
	<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for AgentScan. -->
	<a
		class="scan"
		data-verdict={verdict}
		href="https://agentscan.tools/user/{person.login}"
		target="_blank"
		rel="noreferrer"
		title={why}>{label}</a
	>
{/each}

<style>
	.scan {
		flex: none;
		padding-inline: 7px;
		font-size: var(--text-body-size-small);
		line-height: 18px;
		color: var(--fgColor-attention);
		white-space: nowrap;
		border: 1px solid var(--borderColor-attention-muted);
		border-radius: var(--borderRadius-full);
	}

	.scan[data-verdict="reported"],
	.scan[data-verdict="automation"] {
		color: var(--fgColor-danger);
		border-color: var(--borderColor-danger-muted);
	}
</style>
