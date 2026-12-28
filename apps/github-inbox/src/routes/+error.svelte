<script lang="ts">
	import { page } from "$app/state";
</script>

<svelte:head><title>Something went wrong · Notifications</title></svelte:head>
<main class="container-md p-4">
	<h1 class="f3 mb-3">Something went wrong</h1>
	<p class="notice">{page.error?.message}</p>
</main>
