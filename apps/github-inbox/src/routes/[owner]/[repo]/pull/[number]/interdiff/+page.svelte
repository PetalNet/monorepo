<script lang="ts">
	import { resolve } from "$app/paths";
	import { page } from "$app/state";
	import arrowLeft from "@primer/octicons/build/svg/arrow-left-16.svg";

	import Octicon from "#lib/components/Octicon.svelte";
	import Patch from "#lib/components/Patch.svelte";
	import Title from "#lib/components/Title.svelte";
	import { getInterdiff } from "#lib/inbox.remote.ts";

	import type { PageProps } from "./$types";

	let { params }: PageProps = $props();
	const before = $derived(page.url.searchParams.get("before") ?? "");
	const after = $derived(page.url.searchParams.get("after") ?? "");
	const diff = $derived(await getInterdiff({ ...params, before, after }));
	const github = $derived(`https://github.com/${params.owner}/${params.repo}`);
</script>

<svelte:head><title>Interdiff · {diff.title} #{params.number}</title></svelte:head>

<main>
	<a class="back" href={resolve("/")}><Octicon src={arrowLeft} />Notifications</a>
	<header>
		<h1 class="f3">
			<Title text={diff.title} />
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
			<a href="{github}/pull/{params.number}">#{params.number}</a>
		</h1>
		<p>
			What changed in this pull request from <code>{before.slice(0, 7)}</code> to
			<code>{after.slice(0, 7)}</code>.
			{#if diff.rebased}It was also rebased; changes from the base branch are left out.{/if}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
			<a href="{github}/compare/{before}..{after}">Compare the raw commits on GitHub</a>
		</p>
	</header>

	{#if diff.conflicts.length > 0}
		<div class="notice">
			<p>
				The old version conflicts with the new base in these files. Their diffs include conflict
				markers and both sides of each conflict.
			</p>
			<ul>
				{#each diff.conflicts as path (path)}<li><code>{path}</code></li>{/each}
			</ul>
		</div>
	{/if}

	{#if diff.patch === ""}
		<p class="panel empty">
			{diff.rebased
				? "Only a rebase. The pull request's own changes are the same."
				: "The contents are the same. Only the commits changed."}
		</p>
	{:else}
		<Patch patch={diff.patch} />
	{/if}
</main>

<style>
	main {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--base-size-16);
		max-inline-size: 1280px;
		margin-inline: auto;
		padding: var(--base-size-24);
	}

	.back {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-4);
		justify-self: start;
	}

	header p {
		margin: var(--base-size-8) 0 0;
		color: var(--fgColor-muted);
	}

	.notice p {
		margin: 0;
	}

	.notice ul {
		margin-block-start: var(--base-size-8);
		padding-inline-start: var(--base-size-24);
	}
</style>
