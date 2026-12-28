<script lang="ts">
	import { refreshAll } from "$app/navigation";
	import type { RemoteQuery } from "$app/server";
	import check from "@primer/octicons/build/svg/check-16.svg";

	import { BATCH, clear } from "#lib/clear.ts";
	import { startSync } from "#lib/inbox.remote.ts";
	import type { Inbox } from "#lib/schema.ts";

	import Octicon from "./Octicon.svelte";
	import Title from "./Title.svelte";

	let { inbox, items }: { inbox: RemoteQuery<Inbox>; items: Inbox["hidden"] } = $props();

	const groups = $derived([...Map.groupBy(items, (item) => item.why)]);
	const count = (as: "done" | "read") => items.filter((item) => item.as === as).length;
	const action = $derived(
		(["done", "read"] as const)
			.filter((as) => count(as) > 0)
			.map((as) => `${count(as).toString()} as ${as}`)
			.join(" and "),
	);
	let progress = $state<{ done: number; total: number }>();
	let failed = $state(false);

	const sync = async () => {
		// Exactly what is on screen, even if a refresh changes the list meanwhile.
		const shown = [...items];

		failed = false;
		progress = { done: 0, total: shown.length };

		try {
			for (let start = 0; start < shown.length; start += BATCH) {
				const batch = shown.slice(start, start + BATCH);
				const cleared = await clear(inbox, batch);

				if (cleared.failed === batch.length) {
					failed = true;

					return;
				}

				progress = { done: start + batch.length, total: shown.length };
			}

			await startSync();
			await refreshAll();
		} catch {
			failed = true;
		} finally {
			progress = undefined;
		}
	};
</script>

<section class="intro">
	<h1 class="f3">Review what gets cleared</h1>
	<p>
		Your rules hide these notifications here. Nothing has changed on GitHub yet. Once you mark them,
		this app keeps doing the same for new ones like them. Security alerts are never cleared.
	</p>
	<button class="btn btn-primary" disabled={progress !== undefined} onclick={sync}>
		<Octicon src={check} />
		{progress
			? `Marking ${progress.done.toString()} of ${progress.total.toString()}`
			: `Mark ${action}`}
	</button>
	{#if failed}
		<p role="alert" class="failed">
			GitHub refused, so syncing is still off. The notifications listed here were not marked. Try
			again.
		</p>
	{/if}
</section>
{#each groups as [why, group] (why)}
	<section class="panel">
		<h2 class="panel-header f5">
			{why}
			<span class="as">Will be marked as {group[0]?.as}</span>
			<span class="counter">{group.length}</span>
		</h2>
		<ul>
			{#each group as item (item.id)}
				<li>
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
					<a href={item.url} target="_blank" rel="noreferrer"><Title text={item.title} /></a>
					<span>{item.repo}{item.number === null ? "" : `#${item.number.toString()}`}</span>
				</li>
			{/each}
		</ul>
	</section>
{/each}

<style>
	.intro {
		display: grid;
		gap: var(--base-size-12);
		justify-items: start;
		max-inline-size: 42rem;
	}

	p {
		margin: 0;
	}

	.failed {
		color: var(--fgColor-danger);
	}

	button {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-8);
	}

	.as {
		margin-inline-start: auto;
		color: var(--fgColor-muted);
	}

	ul {
		list-style: none;
	}

	li {
		display: flex;
		flex-wrap: wrap;
		gap: var(--base-size-4) var(--base-size-16);
		justify-content: space-between;
		padding: var(--base-size-8) var(--base-size-16);
	}

	li + li {
		border-block-start: 1px solid var(--borderColor-muted);
	}

	li a {
		color: inherit;
	}

	li span {
		color: var(--fgColor-muted);
	}
</style>
