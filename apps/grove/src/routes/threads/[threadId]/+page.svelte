<script lang="ts">
	import { page } from "$app/state";
	import { onMount } from "svelte";

	import { sendMessage, stopThread, threadEvents } from "#lib/threads.remote.ts";
	import { renderEvent } from "#lib/threads/render.ts";
	import type { ThreadEvents } from "#lib/threads/schema.ts";

	const threadId = $derived(page.params.threadId ?? "");
	const first = $derived(await threadEvents({ threadId }));
	// Events after the first page, fetched with `after` so a long log keeps updating.
	let tail = $state<{ threadId: string; log: ThreadEvents } | undefined>();
	const newer = $derived(tail?.threadId === threadId ? tail.log : undefined);
	// Sending or stopping refreshes the first page, which may now overlap the tail.
	const events = $derived.by(() => {
		const lastFirst = first.events.at(-1)?.seq ?? 0;

		return newer
			? [...first.events, ...newer.events.filter((event) => event.seq > lastFirst)]
			: first.events;
	});
	const thread = $derived(newer?.thread ?? first.thread);
	const lines = $derived(events.flatMap((event) => renderEvent(event.type, event.payload)));
	const live = $derived(["queued", "starting", "running", "held_quota"].includes(thread.state));
	let error = $state("");

	// Poll for new events while the page is open; the log is the source of truth.
	onMount(() => {
		let busy = false;
		const timer = setInterval(() => {
			if (busy) {
				return;
			}

			busy = true;

			const id = threadId;
			const after = String(events.at(-1)?.seq ?? 0);

			threadEvents({ threadId: id, after })
				.then((next) => {
					if (id === threadId) {
						tail = {
							threadId: id,
							log: { thread: next.thread, events: [...(newer?.events ?? []), ...next.events] },
						};
					}
				})
				.catch(() => undefined)
				.finally(() => {
					busy = false;
				});
		}, 1000);

		return () => {
			clearInterval(timer);
		};
	});
</script>

<svelte:head><title>{thread.title} · Grove</title></svelte:head>
<main class="mx-auto max-w-4xl px-4 py-8 sm:px-8">
	<header class="mb-6 flex flex-wrap items-center justify-between gap-4">
		<a class="link" href="/threads">Back to threads</a>
	</header>
	<h1 class="text-2xl font-normal">{thread.title}</h1>
	<p class="mt-2 text-sm" role="status" data-state={thread.state}>
		{thread.state.replaceAll("_", " ")}{thread.heldUntil
			? ` until ${new Date(thread.heldUntil).toLocaleString()}`
			: ""} · {thread.accountId}{thread.model ? ` · ${thread.model}` : ""}
	</p>
	{#if thread.statusLine}<p class="mt-1 text-sm" data-attention={thread.attention}>
			{thread.statusLine}
		</p>{/if}
	<ol class="border-base-300 mt-6 grid gap-3 border-t pt-6" aria-label="Transcript">
		{#each lines as line, index (index)}
			<li
				class="text-sm break-words whitespace-pre-wrap"
				class:font-mono={line.kind === "tool" || line.kind === "system" || line.kind === "brake"}
				class:text-error={line.kind === "brake"}
				class:font-medium={line.kind === "user"}
				class:border-base-300={line.subAgent}
				class:border-l-2={line.subAgent}
				class:pl-4={line.subAgent}
				data-kind={line.kind}
				data-sub-agent={line.subAgent ? "" : undefined}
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
	{#if live || thread.state === "idle"}
		<form class="mt-4" {...stopThread}>
			<input {...stopThread.fields.threadId.as("hidden", threadId)} />
			<button class="btn btn-ghost">Stop thread</button>
		</form>
	{/if}
	{#if error}<p class="text-error mt-2" role="alert">{error}</p>{/if}
</main>
