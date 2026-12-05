<script lang="ts">
	import Plus from "@lucide/svelte/icons/plus";

	import { listThreads } from "#lib/threads.remote.ts";

	const list = $derived(await listThreads());
	const stateLabel: Record<string, string> = {
		queued: "Queued",
		starting: "Starting",
		running: "Running",
		idle: "Idle",
		held_quota: "Held at limit",
		stopped: "Stopped",
		stopped_billing: "Stopped: billing",
		failed: "Failed",
	};
	const attentionLabel: Record<string, string> = {
		needs_you: "Needs you",
		held: "Held",
		error: "Error",
	};
</script>

<svelte:head><title>Threads · Grove</title></svelte:head>
<main class="mx-auto max-w-5xl px-4 py-8 sm:px-8">
	<header class="mb-8 flex flex-wrap items-center justify-between gap-4">
		<h1 class="text-2xl font-normal">Threads</h1>
		<div class="flex items-center gap-2">
			<a class="btn btn-primary" href="/threads/new"
				><Plus size={16} aria-hidden={true} />New thread</a
			>
		</div>
	</header>
	{#if list.threads.length === 0}
		<section class="card bg-base-200"><div class="card-body p-8">No threads yet.</div></section>
	{:else}
		<ul class="list">
			{#each list.threads as thread (thread.threadId)}
				<li class="list-row border-base-300 border-b px-0 py-4">
					<div class="list-col-grow min-w-0">
						<h2 class="font-medium">
							<a class="link" href="/threads/{thread.threadId}">{thread.title}</a>
							{#if attentionLabel[thread.attention]}<span
									class="badge badge-sm ml-2"
									class:badge-error={thread.attention === "error"}
									data-attention={thread.attention}>{attentionLabel[thread.attention]}</span
								>{/if}
						</h2>
						<p class="mt-1 text-sm">
							{stateLabel[thread.state] ?? thread.state}{thread.heldUntil
								? ` until ${new Date(thread.heldUntil).toLocaleString()}`
								: ""} · {thread.accountId}{thread.model ? ` · ${thread.model}` : ""}
						</p>
						{#if thread.statusLine}<p class="mt-1 truncate text-sm">{thread.statusLine}</p>{/if}
						<p class="font-mono text-xs break-all">{thread.threadId}</p>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</main>
