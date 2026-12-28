<script lang="ts">
	import type { RemoteQuery } from "$app/server";

	import type { Inbox, Item } from "#lib/schema.ts";

	import NotificationRow from "./NotificationRow.svelte";

	let { items, inbox, now }: { items: readonly Item[]; inbox: RemoteQuery<Inbox>; now: string } =
		$props();

	const repositories = $derived([...Map.groupBy(items, (item) => item.repo)]);
</script>

{#each repositories as [repo, group] (repo)}
	<section class="panel">
		<h2 class="panel-header f5">{repo}</h2>
		<ul>
			{#each group as item (item.id)}
				<NotificationRow {item} {inbox} {now} />
			{/each}
		</ul>
	</section>
{/each}
