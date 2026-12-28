<script lang="ts">
	import { resolve } from "$app/paths";
	import favicon from "@primer/octicons/build/svg/bell-16.svg";

	import "@primer/primitives/dist/css/primitives.css";
	import "@primer/primitives/dist/css/functional/themes/light.css";
	import "@primer/primitives/dist/css/functional/themes/dark.css";
	import "@primer/css/dist/base.css";
	import "@primer/css/dist/buttons.css";
	import "@primer/css/dist/utilities.css";
	import "../app.css";
	import { signOut } from "#lib/account.remote.ts";
	import Avatar from "#lib/components/Avatar.svelte";
	import SignIn from "#lib/components/SignIn.svelte";

	import type { LayoutProps } from "./$types";

	let { children, data }: LayoutProps = $props();
</script>

<svelte:head>
	<title>Notifications</title>
	<link rel="icon" href={favicon} />
	{#if data.plausible}
		<script
			defer
			data-domain={data.plausible.domain}
			data-api={`${data.plausible.origin}/api/event`}
			src={`${data.plausible.origin}/js/script.js`}
		></script>
	{/if}
</svelte:head>

{#if data.user}
	<header>
		<a class="f3" href={resolve("/")}>Notifications</a>
		<span class="user"><Avatar url={data.user.avatarUrl} />{data.user.login}</span>
		<form {...signOut}><button class="btn btn-sm">Sign out</button></form>
	</header>
	{@render children()}
{:else}
	<SignIn />
{/if}

<style>
	header {
		display: flex;
		align-items: center;
		gap: var(--base-size-12);
		max-inline-size: 1280px;
		margin-inline: auto;
		padding: var(--base-size-16) var(--base-size-24) 0;
	}

	a {
		margin-inline-end: auto;
		color: inherit;
	}

	.user {
		display: flex;
		align-items: center;
		gap: var(--base-size-8);
	}

	@media (width < 48rem) {
		header {
			padding-inline: var(--base-size-16);
		}
	}
</style>
