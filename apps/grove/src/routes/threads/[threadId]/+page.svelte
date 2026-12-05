<script lang="ts">
	import { page } from "$app/state";
	import { onMount } from "svelte";

	import AccountMenu from "#lib/components/AccountMenu.svelte";
	import { sendMessage, stopThread, threadEvents } from "#lib/threads.remote.ts";
	import { renderEvent } from "#lib/threads/render.ts";

	const threadId = $derived(page.params.threadId ?? "");
	const log = $derived(threadEvents({ threadId }));
	const data = $derived(await log);
	const lines = $derived(data.events.flatMap((event) => renderEvent(event.type, event.payload)));
	const live = $derived(
		["queued", "starting", "running", "held_quota"].includes(data.thread.state),
	);
	let error = $state("");

	// Poll while the thread can still change; the log is the source of truth.
	onMount(() => {
		const timer = setInterval(() => {
			if (live) {
				void log.refresh();
			}
		}, 1000);

		return () => {
			clearInterval(timer);
		};
	});
</script>

<svelte:head><title>{data.thread.title} · Grove</title></svelte:head>
<main class="mx-auto max-w-4xl px-4 py-8 sm:px-8">
	<header class="mb-6 flex flex-wrap items-center justify-between gap-4">
		<a class="link" href="/threads">Back to threads</a><AccountMenu />
	</header>
	<h1 class="text-2xl font-normal">{data.thread.title}</h1>
	<p class="mt-2 text-sm" role="status" data-state={data.thread.state}>
		{data.thread.state.replaceAll("_", " ")}{data.thread.heldUntil
			? ` until ${new Date(data.thread.heldUntil).toLocaleString()}`
			: ""} · {data.thread.accountId}{data.thread.model ? ` · ${data.thread.model}` : ""}
	</p>
	<ol class="border-base-300 mt-6 grid gap-3 border-t pt-6" aria-label="Transcript">
		{#each lines as line, index (index)}
			<li
				class="text-sm break-words whitespace-pre-wrap"
				class:font-mono={line.kind === "tool" || line.kind === "system" || line.kind === "brake"}
				class:text-error={line.kind === "brake"}
				class:font-medium={line.kind === "user"}
				data-kind={line.kind}
			>
				{line.kind === "user" ? "You: " : ""}{line.text}
			</li>
		{/each}
	</ol>
	<form
		class="mt-8 grid gap-2"
		{...sendMessage.enhance(async ({ element, submit }) => {
			error = "";

			try {
				await submit();
				element.reset();
			} catch (cause) {
				error = cause instanceof Error ? cause.message : "Could not send.";
			}
		})}
	>
		<input {...sendMessage.fields.threadId.as("hidden", threadId)} />
		<label class="fieldset">
			<span class="fieldset-legend">Message</span>
			<textarea
				class="textarea bg-base-300 w-full"
				{...sendMessage.fields.text.as("text")}
				rows="3"
				required></textarea>
		</label>
		<div class="flex gap-2">
			<button class="btn btn-primary" disabled={sendMessage.pending > 0}>Send</button>
		</div>
	</form>
	{#if live || data.thread.state === "idle"}
		<form class="mt-4" {...stopThread}>
			<input {...stopThread.fields.threadId.as("hidden", threadId)} />
			<button class="btn btn-ghost">Stop thread</button>
		</form>
	{/if}
	{#if error}<p class="text-error mt-2" role="alert">{error}</p>{/if}
</main>
