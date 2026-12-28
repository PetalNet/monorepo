<script lang="ts">
	import type { RemoteQuery } from "$app/server";
	import check from "@primer/octicons/build/svg/check-16.svg";
	import readIcon from "@primer/octicons/build/svg/read-16.svg";
	import { tick } from "svelte";
	import { SvelteSet } from "svelte/reactivity";

	import { BATCH, clear } from "#lib/clear.ts";
	import type { Inbox, Item } from "#lib/schema.ts";

	import NotificationRow from "./NotificationRow.svelte";
	import Octicon from "./Octicon.svelte";

	let { items, inbox, now }: { items: readonly Item[]; inbox: RemoteQuery<Inbox>; now: string } =
		$props();

	const repositories = $derived([...Map.groupBy(items, (item) => item.repo)]);
	const ids = new SvelteSet<string>();
	// Items can leave the list while they are selected.
	const selected = $derived(items.filter(({ id }) => ids.has(id)));
	const unread = $derived(selected.filter((item) => item.unread));
	let progress = $state<{ as: "read" | "done"; done: number; total: number }>();
	let failed = $state<"read" | "done">();
	let changed = $state(0);

	const select = (id: string, on: boolean) => {
		if (on) {
			ids.add(id);
		} else {
			ids.delete(id);
		}
	};

	const mark = async (as: "read" | "done") => {
		// Exactly what was selected, even if a refresh changes the list meanwhile.
		const chosen = as === "read" ? unread : selected;
		const list = inbox;

		failed = undefined;
		changed = 0;
		progress = { as, done: 0, total: chosen.length };

		try {
			for (let start = 0; start < chosen.length; start += BATCH) {
				const batch = chosen.slice(start, start + BATCH);
				const cleared = await clear(
					list,
					batch.map(({ id, updatedAt }) => ({ id, updatedAt, as })),
				);

				// Svelte leaves the counts stale when the list and the selection change together.
				await tick();
				cleared.ids.forEach((id) => ids.delete(id));
				changed += batch.length - cleared.ids.length - cleared.failed;
				progress.done += batch.length;

				if (cleared.failed > 0) {
					failed = as;

					break;
				}
			}
		} catch {
			failed = as;
		} finally {
			progress = undefined;
		}

		if (changed > 0) {
			void list.refresh();
		}
	};
</script>

<div class="bulk">
	<label class="all">
		<span class="select">
			<input
				type="checkbox"
				bind:checked={
					() => selected.length === items.length,
					(on: boolean) => {
						items.forEach(({ id }) => {
							select(id, on);
						});
					}
				}
				bind:indeterminate={
					() => selected.length > 0 && selected.length < items.length, () => undefined
				}
			/>
		</span>
		{selected.length > 0 ? `${selected.length.toString()} selected` : "Select all"}
	</label>
	{#if selected.length > 0}
		<button
			class="btn btn-sm"
			aria-label="Mark selected as read"
			disabled={progress !== undefined || unread.length === 0}
			onclick={() => mark("read")}
		>
			<Octicon src={readIcon} />Read
		</button>
		<button
			class="btn btn-sm"
			aria-label="Mark selected as done"
			disabled={progress !== undefined}
			onclick={() => mark("done")}
		>
			<Octicon src={check} />Done
		</button>
	{/if}
	<span role="status">
		{#if progress}
			Marking {progress.total} as {progress.as}{progress.done > 0
				? `, ${progress.done.toString()} so far`
				: ""}
		{:else if changed > 0}
			{changed} changed since you loaded this list, so {changed === 1 ? "it was" : "they were"} left alone.
		{/if}
	</span>
	{#if failed}
		<span role="alert" class="failed">
			GitHub did not mark everything as {failed}. What is still selected was not marked. Try again.
		</span>
	{/if}
</div>
{#each repositories as [repo, group] (repo)}
	<section class="panel">
		<h2 class="panel-header f5">{repo}</h2>
		<ul>
			{#each group as item (item.id)}
				<NotificationRow
					{item}
					{inbox}
					{now}
					selected={ids.has(item.id)}
					onselect={(on: boolean) => {
						select(item.id, on);
					}}
				/>
			{/each}
		</ul>
	</section>
{/each}

<style>
	/* Stays in reach on a long list. */
	.bulk {
		position: sticky;
		inset-block-start: 0;
		z-index: 1;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--base-size-8);
		min-block-size: 44px;
		margin-block: calc(-1 * var(--base-size-8));
		/* Lines up with the checkboxes of the rows, which sit inside a border. */
		padding: var(--base-size-8) var(--base-size-16) var(--base-size-8) 25px;
		color: var(--fgColor-muted);
		background: var(--bgColor-default);
	}

	.all {
		display: flex;
		align-items: center;
		gap: var(--base-size-12);
		margin-inline-end: var(--base-size-8);
		font-weight: inherit;
		cursor: pointer;
	}

	.all .select {
		margin-block: 0;
		align-self: center;
	}

	button {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-4);
	}

	.failed {
		color: var(--fgColor-danger);
	}
</style>
