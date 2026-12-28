<script lang="ts">
	import { resolve } from "$app/paths";
	import { page } from "$app/state";
	import agents from "@primer/octicons/build/svg/agent-16.svg";
	import tabs from "@primer/octicons/build/svg/eye-16.svg";
	import hiddenIcon from "@primer/octicons/build/svg/eye-closed-16.svg";
	import inboxIcon from "@primer/octicons/build/svg/inbox-16.svg";
	import security from "@primer/octicons/build/svg/shield-16.svg";

	import { BATCH, clear } from "#lib/clear.ts";
	import Octicon from "#lib/components/Octicon.svelte";
	import Preview from "#lib/components/Preview.svelte";
	import Repositories from "#lib/components/Repositories.svelte";
	import { getInbox } from "#lib/inbox.remote.ts";
	import type { Place } from "#lib/schema.ts";
	import { ago } from "#lib/time.ts";

	import type { PageProps } from "./$types";

	let { data }: PageProps = $props();

	const places: readonly { id: Place; label: string; icon: string }[] = [
		{ id: "inbox", label: "Inbox", icon: inboxIcon },
		{ id: "agents", label: "Agents", icon: agents },
		{ id: "tabs", label: "Keeping tabs on", icon: tabs },
		{ id: "security", label: "Security", icon: security },
	];

	const view = $derived(page.url.searchParams.get("view") === "all" ? "all" : "unread");
	const query = getInbox();
	// A failed refresh keeps the last list on screen instead of replacing the page with an error.
	const inbox = $derived(query.current ?? (await query));
	// Hidden tabs keep up too. GitHub asks clients to poll no faster than once a minute.
	$effect(() => {
		const timer = setInterval(() => void query.refresh(), 60_000);
		// Browsers may put the timer of a hidden tab to sleep.
		const refresh = () => {
			if (document.visibilityState === "visible") {
				void query.refresh();
			}
		};

		document.addEventListener("visibilitychange", refresh);

		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	});

	// Until its owner has agreed to sync, the app opens on what syncing would clear.
	const preview = $derived(!data.synced && inbox.hidden.length > 0);
	const place = $derived(
		places.find(({ id }) => id === page.url.searchParams.get("place"))?.id ??
			(preview ? "hidden" : "inbox"),
	);

	let clearedAt = "";

	$effect(() => {
		// Once per load, so what GitHub refuses waits for the next one.
		if (data.synced && inbox.hidden.length > 0 && clearedAt !== inbox.fetchedAt) {
			clearedAt = inbox.fetchedAt;
			void clear(query, inbox.hidden.slice(0, BATCH)).catch(() => undefined);
		}
	});

	const shown = $derived(
		inbox.items.filter((item) => item.place === place && (view === "all" || item.unread)),
	);

	const href = (next: { view?: string; place?: typeof place }) => {
		const to = next.place ?? place;
		const search = [
			(next.view ?? view) === "all" ? "view=all" : "",
			to === (preview ? "hidden" : "inbox") ? "" : `place=${to}`,
		]
			.filter(Boolean)
			.join("&");

		return search ? (`/?${search}` as const) : "/";
	};
</script>

<div class="shell">
	<nav class="places" aria-label="Notifications">
		{#each places as { id, label, icon } (id)}
			{@const unread = inbox.items.filter((item) => item.place === id && item.unread).length}
			<a href={resolve(href({ place: id }))} aria-current={place === id ? "page" : undefined}>
				<Octicon src={icon} />
				{label}
				{#if unread > 0}
					<span class="counter">{unread}<span class="sr-only">&nbsp;unread</span></span>
				{/if}
			</a>
		{/each}
		{#if preview}
			<a
				href={resolve(href({ place: "hidden" }))}
				aria-current={place === "hidden" ? "page" : undefined}
			>
				<Octicon src={hiddenIcon} />Hidden
				<span class="counter">{inbox.hidden.length}</span>
			</a>
		{/if}
	</nav>

	<main>
		{#if place !== "hidden"}<nav class="BtnGroup" aria-label="View">
				<a
					class="btn btn-sm BtnGroup-item"
					href={resolve(href({ view: "unread" }))}
					aria-current={view === "unread" ? "page" : undefined}>Unread</a
				>
				<a
					class="btn btn-sm BtnGroup-item"
					href={resolve(href({ view: "all" }))}
					aria-current={view === "all" ? "page" : undefined}>Last 7 days</a
				>
			</nav>{/if}
		{#if query.error}
			<p class="notice" role="status">
				Could not refresh: {query.error.message}. This list is from {ago(
					inbox.fetchedAt,
					new Date().toISOString(),
				)}.
			</p>
		{/if}
		{#if inbox.truncated}
			<p class="notice">You have more notifications than this page loads. These are the newest.</p>
		{/if}
		{#if place === "hidden"}
			<Preview inbox={query} items={inbox.hidden} />
		{:else if shown.length === 0}
			<p class="panel empty">All caught up.</p>
		{:else}
			<!-- Each page starts with nothing selected. -->
			{#key `${place} ${view}`}
				<Repositories items={shown} inbox={query} now={inbox.fetchedAt} />
			{/key}
		{/if}
	</main>
</div>

<style>
	.shell {
		display: grid;
		grid-template-columns: 220px minmax(0, 1fr);
		gap: var(--base-size-24);
		max-inline-size: 1280px;
		margin-inline: auto;
		padding: var(--base-size-16) var(--base-size-24) var(--base-size-24);
	}

	.places {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.places a {
		display: flex;
		align-items: center;
		gap: var(--base-size-8);
		padding: 6px var(--base-size-8);
		color: var(--fgColor-default);
		text-decoration: none;
		border-radius: var(--borderRadius-medium);
	}

	.places a > :global(.octicon) {
		color: var(--fgColor-muted);
	}

	.places .counter {
		margin-inline-start: auto;
	}

	.places a:hover {
		background: var(--control-transparent-bgColor-hover);
	}

	.btn:not([aria-current]) {
		color: var(--fgColor-muted);
		background: transparent;
	}

	a[aria-current] {
		background: var(--control-transparent-bgColor-selected);
	}

	main {
		display: grid;
		align-content: start;
		gap: var(--base-size-16);
		min-inline-size: 0;
	}

	@media (width < 48rem) {
		.shell {
			grid-template-columns: minmax(0, 1fr);
			gap: var(--base-size-16);
			padding: var(--base-size-16);
		}

		.places {
			flex-flow: row wrap;
		}
	}
</style>
