<script lang="ts">
	import { page } from "$app/state";
	import mark from "@primer/octicons/build/svg/mark-github-16.svg";

	import { signIn } from "#lib/account.remote.ts";

	import Octicon from "./Octicon.svelte";

	const failed = $derived(page.url.searchParams.has("error"));
	const returnTo = $derived(page.url.pathname + (failed ? "" : page.url.search));
</script>

<main class="panel">
	<h1 class="f3">GitHub notifications that say what happened</h1>
	{#if failed}
		<p class="notice" role="alert">GitHub did not sign you in. Try again.</p>
	{/if}
	<p>
		This app reads your notifications and pull requests, and marks notifications as read or done. It
		shows you which ones it would clear, and waits for your approval, before it clears any.
	</p>
	<p>
		GitHub will also ask for write access to your repositories, because it has no read-only choice
		for private ones. This app never writes to them.
	</p>
	<form {...signIn}>
		<input {...signIn.fields.returnTo.as("hidden", returnTo)} />
		<button class="btn btn-primary"><Octicon src={mark} />Sign in with GitHub</button>
	</form>
</main>

<style>
	main {
		display: grid;
		gap: var(--base-size-16);
		max-inline-size: 32rem;
		margin: var(--base-size-40) auto;
		padding: var(--base-size-24);
	}

	p {
		margin: 0;
	}

	button {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-8);
	}
</style>
