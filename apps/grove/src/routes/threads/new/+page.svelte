<script lang="ts">
	import AccountMenu from "#lib/components/AccountMenu.svelte";
	import ThreadCreateForm from "#lib/components/ThreadCreateForm.svelte";
</script>

<svelte:head><title>New thread · Grove</title></svelte:head>
<main class="mx-auto max-w-2xl px-4 py-8 sm:px-8">
	<header class="mb-8 flex items-center justify-between gap-4">
		<a class="link" href="/threads">Back to threads</a><AccountMenu />
	</header>
	<h1 class="mb-8 text-2xl font-normal">New thread</h1>
	<ThreadCreateForm />
</main>
