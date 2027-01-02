<script lang="ts">
	import type { RemoteQuery } from "$app/server";
	import check from "@primer/octicons/build/svg/check-16.svg";
	import discussion from "@primer/octicons/build/svg/comment-discussion-16.svg";
	import merged from "@primer/octicons/build/svg/git-merge-16.svg";
	import open from "@primer/octicons/build/svg/git-pull-request-16.svg";
	import closed from "@primer/octicons/build/svg/git-pull-request-closed-16.svg";
	import draft from "@primer/octicons/build/svg/git-pull-request-draft-16.svg";
	import issueClosed from "@primer/octicons/build/svg/issue-closed-16.svg";
	import issueOpen from "@primer/octicons/build/svg/issue-opened-16.svg";
	import readIcon from "@primer/octicons/build/svg/read-16.svg";
	import security from "@primer/octicons/build/svg/shield-16.svg";
	import runFailed from "@primer/octicons/build/svg/x-circle-16.svg";

	import amp from "#lib/assets/amp.svg";
	import { settle } from "#lib/clear.ts";
	import { markDone, markRead } from "#lib/inbox.remote.ts";
	import { onOpen } from "#lib/open.ts";
	import type { Inbox, Item, SubjectState } from "#lib/schema.ts";
	import { ago } from "#lib/time.ts";

	import ActivityLine from "./ActivityLine.svelte";
	import Octicon from "./Octicon.svelte";
	import ScanLabels from "./ScanLabels.svelte";
	import Title from "./Title.svelte";

	let {
		item,
		inbox,
		now,
		selected,
		onselect,
	}: {
		item: Item;
		inbox: RemoteQuery<Inbox>;
		now: string;
		selected: boolean;
		onselect: (on: boolean) => void;
	} = $props();

	const states: Record<SubjectState, { icon: string; label: string }> = {
		open: { icon: open, label: "Open pull request" },
		draft: { icon: draft, label: "Draft pull request" },
		merged: { icon: merged, label: "Merged pull request" },
		closed: { icon: closed, label: "Closed pull request" },
		"issue-open": { icon: issueOpen, label: "Open issue" },
		"issue-closed": { icon: issueClosed, label: "Closed issue" },
		"run-failed": { icon: runFailed, label: "Failed workflow run" },
		other: { icon: discussion, label: "Notification" },
	};
	const status = $derived(
		item.place === "security" && item.state === "other"
			? { icon: security, label: "Security alert" }
			: states[item.state],
	);
	let failed = $state<"read" | "done">();
	let pending = $state(false);

	/** Tell GitHub first, so the list never shows a change GitHub did not take. */
	const mark = async (as: "read" | "done") => {
		// Following the interdiff link removes this row before GitHub answers.
		const { id } = item;
		const list = inbox;

		failed = undefined;
		pending = true;

		try {
			await (as === "read" ? markRead : markDone)({ id });

			settle(list, [id], as);
		} catch {
			failed = as;
		} finally {
			pending = false;
		}
	};

	const opened = () => {
		if (item.unread) {
			void mark("read");
		}
	};
</script>

<li class="row" class:unread={item.unread}>
	{#if item.unread}<span class="dot" role="img" aria-label="Unread"></span>{/if}
	<label class="select">
		<input
			type="checkbox"
			aria-label={`Select ${item.title}`}
			checked={selected}
			onchange={(event) => {
				onselect(event.currentTarget.checked);
			}}
		/>
	</label>
	<span class="state" data-state={item.state}>
		<Octicon src={status.icon} label={status.label} />
	</span>
	<div class="body">
		<h3>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
			<a href={item.url} target="_blank" rel="noreferrer" {@attach onOpen(opened)}
				><Title text={item.title} /></a
			>
			{#if item.number !== null}<span class="number">#{item.number}</span>{/if}
		</h3>
		{#if item.author !== null || item.sinceReview !== null}
			<p class="meta">
				{#if item.author}
					by {item.author.login}
					<ScanLabels person={item.author} />
				{/if}
				{#if item.sinceReview !== null}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- The server builds the interdiff path. -->
					<a href={item.sinceReview} {@attach onOpen(opened)}>Changes since your review</a>
				{/if}
			</p>
		{/if}
		{#if item.activity.length === 0}
			<p>
				{item.author === null ? "Updated" : "Nothing from other people. Updated"}
				{ago(item.updatedAt, now)}
			</p>
		{:else}
			{#if !item.fresh}<p>
					{item.unread ? "Nothing new from people. Latest:" : "Read. Latest:"}
				</p>{/if}
			<ul>
				{#each item.activity as activity (`${activity.kind} ${activity.actor?.login ?? ""} ${activity.kind === "progress" ? activity.text : ""}`)}
					<ActivityLine
						{activity}
						author={item.author?.login}
						sinceReview={item.sinceReview !== null}
						{now}
						onopen={opened}
					/>
				{/each}
			</ul>
			{#if item.truncated}<p>
					More happened before this. Open it on GitHub to see everything.
				</p>{/if}
		{/if}
		{#if failed}<p role="alert" class="failed">
				GitHub did not mark this as {failed}. Try again.
			</p>{/if}
	</div>
	<div class="actions">
		{#each item.ampThreads as thread, index (thread)}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for Amp. -->
			<a class="btn btn-sm" href={thread} target="_blank" rel="noreferrer">
				Open in
				<span class="amp" role="img" aria-label="Amp" style:mask-image={`url("${amp}")`}></span>
				{#if item.ampThreads.length > 1}{index + 1}{/if}
			</a>
		{/each}
		{#if item.unread}
			<button
				class="btn btn-sm"
				aria-label={`Mark ${item.title} as read`}
				disabled={pending}
				onclick={() => mark("read")}
			>
				<Octicon src={readIcon} />Read
			</button>
		{/if}
		<button
			class="btn btn-sm"
			aria-label={`Mark ${item.title} as done`}
			disabled={pending}
			onclick={() => mark("done")}
		>
			<Octicon src={check} />Done
		</button>
	</div>
</li>

<style>
	.row {
		position: relative;
		display: grid;
		grid-template-columns: auto auto minmax(0, 1fr) auto;
		gap: var(--base-size-12);
		padding: var(--base-size-12) var(--base-size-16) var(--base-size-12) var(--base-size-24);
		list-style: none;
	}

	.row + :global(.row) {
		border-block-start: 1px solid var(--borderColor-muted);
	}

	.dot {
		position: absolute;
		inset: 19px auto auto var(--base-size-8);
		inline-size: 8px;
		block-size: 8px;
		background: var(--bgColor-accent-emphasis);
		border-radius: var(--borderRadius-full);
	}

	.state {
		padding-block-start: 2px;
		color: var(--fgColor-muted);
	}

	.state[data-state="open"],
	.state[data-state="issue-open"] {
		color: var(--fgColor-open);
	}

	.state[data-state="merged"],
	.state[data-state="issue-closed"] {
		color: var(--fgColor-done);
	}

	.state[data-state="run-failed"] {
		color: var(--fgColor-danger);
	}

	.state[data-state="closed"] {
		color: var(--fgColor-closed);
	}

	h3 {
		font-size: var(--text-body-size-medium);
		color: var(--fgColor-muted);
	}

	h3 a {
		color: inherit;
	}

	.unread h3 a {
		color: var(--fgColor-default);
	}

	.number,
	p {
		color: var(--fgColor-muted);
	}

	p {
		margin: var(--base-size-4) 0 0;
	}

	.meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--base-size-4) var(--base-size-8);
	}

	/* Amp's wordmark, on the baseline of the text beside it. */
	.amp {
		display: inline-block;
		inline-size: 22px;
		aspect-ratio: 281 / 144;
		vertical-align: -3px;
		background: currentColor;
		mask-repeat: no-repeat;
		mask-size: contain;
		forced-color-adjust: none;
	}

	.failed {
		color: var(--fgColor-danger);
	}

	ul {
		display: grid;
		gap: var(--base-size-4);
		margin-block-start: var(--base-size-4);
		list-style: none;
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		align-content: start;
		justify-content: end;
		max-inline-size: 300px;
		gap: var(--base-size-8);
	}

	button {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-4);
	}

	@media (width < 48rem) {
		.row {
			grid-template-columns: auto auto minmax(0, 1fr);
		}

		.actions {
			grid-column: 3;
			justify-content: start;
		}
	}
</style>
