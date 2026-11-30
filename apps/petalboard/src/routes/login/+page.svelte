<script lang="ts">
	import type { PageData } from "./$types";

	const { data }: { data: PageData } = $props();
</script>

<h1 class="mb-2">Log in</h1>
<p class="text-dark-900/75 mb-8 max-w-[60ch]">Log in to create and manage your events.</p>

<a
	href="/login/oidc?redirectTo={encodeURIComponent(data.redirectTo)}"
	class="bg-primary-gradient shadow-button inline-block rounded-full px-7 py-3.5 font-semibold text-white no-underline hover:-translate-y-px"
	>Log in with PetalNet</a
>
