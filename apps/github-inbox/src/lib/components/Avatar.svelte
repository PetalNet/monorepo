<script lang="ts">
	import person from "@primer/octicons/build/svg/person-16.svg";

	import Octicon from "./Octicon.svelte";

	/** Decorative: the name always stands next to it. */
	let { url }: { url: string | null } = $props();
</script>

{#if url}
	<img src={url} alt="" width="20" height="20" loading="lazy" />
{:else}
	<Octicon src={person} />
{/if}

<style>
	img {
		flex: none;
		border-radius: var(--borderRadius-full);
		/* GitHub's own avatar ring keeps dark pictures visible on a dark page. */
		box-shadow: 0 0 0 1px var(--avatar-borderColor);
	}
</style>
