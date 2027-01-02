<script lang="ts">
	import approved from "@primer/octicons/build/svg/check-16.svg";
	import reviewed from "@primer/octicons/build/svg/code-review-16.svg";
	import comment from "@primer/octicons/build/svg/comment-16.svg";
	import reviewRequested from "@primer/octicons/build/svg/eye-16.svg";
	import changesRequested from "@primer/octicons/build/svg/file-diff-16.svg";
	import forcePush from "@primer/octicons/build/svg/git-compare-16.svg";
	import merged from "@primer/octicons/build/svg/git-merge-16.svg";
	import ready from "@primer/octicons/build/svg/git-pull-request-16.svg";
	import closed from "@primer/octicons/build/svg/issue-closed-16.svg";
	import reopened from "@primer/octicons/build/svg/issue-reopened-16.svg";
	import assigned from "@primer/octicons/build/svg/person-16.svg";
	import opened from "@primer/octicons/build/svg/plus-circle-16.svg";
	import commits from "@primer/octicons/build/svg/repo-push-16.svg";
	import progress from "@primer/octicons/build/svg/tools-16.svg";
	import type { Attachment } from "svelte/attachments";

	import { onOpen } from "#lib/open.ts";
	import type { Activity, ActivityKind } from "#lib/schema.ts";
	import { ago } from "#lib/time.ts";

	import Avatar from "./Avatar.svelte";
	import Octicon from "./Octicon.svelte";
	import ScanLabels from "./ScanLabels.svelte";
	import Title from "./Title.svelte";

	/** Longer pushes list their latest commits. */
	const LISTED = 5;

	let {
		activity,
		author,
		sinceReview,
		now,
		onopen,
	}: {
		activity: Activity;
		/** Whether the row already links to the interdiff since my review. */
		sinceReview: boolean;
		/** The thread's author, whose labels the row already shows. */
		author: string | undefined;
		now: string;
		onopen: () => void;
	} = $props();

	const icons: Record<ActivityKind, string> = {
		opened,
		commits,
		force_push: forcePush,
		rebase: forcePush,
		comment,
		approved,
		changes_requested: changesRequested,
		reviewed,
		review_requested: reviewRequested,
		assigned,
		progress,
		ready,
		merged,
		closed,
		reopened,
	};
	const unsigned = (html: string) => html.replaceAll(/\?jwt=[^"]*/g, "");
	let kept = "";
	// Every refresh signs pictures anew. Keeping the old HTML keeps them from loading again.
	const excerpt = $derived.by(() => {
		const next = activity.excerpt ?? "";

		if (unsigned(next) !== unsigned(kept)) {
			kept = next;
		}

		return kept;
	});

	/** Gives pictures that have yet to load their latest address, since old ones expire. */
	const resign =
		(html: string | null): Attachment<HTMLElement> =>
		(node) => {
			const latest = document.createElement("template");

			latest.innerHTML = html ?? "";

			const pictures = latest.content.querySelectorAll("img");

			node.querySelectorAll("img").forEach((picture, index) => {
				const src = pictures.item(index).src;

				if (src !== picture.src && (!picture.complete || picture.naturalWidth === 0)) {
					picture.src = src;
				}
			});
		};

	const internal = $derived(activity.kind === "force_push" || activity.kind === "rebase");
</script>

<li class="line" data-kind={activity.kind}>
	<Octicon src={icons[activity.kind]} />
	<Avatar url={activity.actor?.avatarUrl ?? null} />
	<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Links leave for GitHub, except the interdiff, whose path the server builds. -->
	<a
		href={activity.url}
		target={internal ? undefined : "_blank"}
		rel="noreferrer"
		{@attach onOpen(onopen)}
	>
		{activity.actor?.login ?? "Someone"}
		{activity.text}{#if activity.kind === "force_push" && !sinceReview}<span class="interdiff"
				>View interdiff</span
			>{/if}
	</a>
	{#if activity.actor && activity.actor.login !== author}<ScanLabels person={activity.actor} />{/if}
	<time datetime={activity.at}>{ago(activity.at, now)}</time>
	{#if excerpt}
		<!-- eslint-disable-next-line svelte/no-at-html-tags -- The server sanitized it. -->
		<div class="detail excerpt" {@attach resign(activity.excerpt)}>{@html excerpt}</div>
	{/if}
	{#if activity.commits.length > 0}
		<ol class="detail">
			{#each activity.commits.slice(-LISTED) as commit (commit.oid)}
				<li>
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
					<a href={commit.url} target="_blank" rel="noreferrer" {@attach onOpen(onopen)}
						><code>{commit.oid.slice(0, 7)}</code> <Title text={commit.headline} /></a
					>
				</li>
			{/each}
			{#if activity.commits.length > LISTED}
				<li>and {activity.commits.length - LISTED} earlier</li>
			{/if}
		</ol>
	{/if}
</li>

<style>
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		column-gap: var(--base-size-8);
		min-inline-size: 0;
		color: var(--fgColor-muted);
	}

	.line[data-kind="approved"] :global(.octicon) {
		color: var(--fgColor-success);
	}

	.line[data-kind="changes_requested"] :global(.octicon) {
		color: var(--fgColor-danger);
	}

	.line[data-kind="merged"] :global(.octicon) {
		color: var(--fgColor-done);
	}

	.line > a {
		max-inline-size: 100%;
		color: var(--fgColor-default);
	}

	.interdiff {
		color: var(--fgColor-accent);
		margin-inline-start: var(--base-size-8);
	}

	/* Lines up with the name, past the icon and the avatar. */
	.detail {
		flex-basis: 100%;
		min-inline-size: 0;
		padding-inline-start: 52px;
		list-style: none;
	}

	ol a {
		display: block;
		color: inherit;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	ol a:hover {
		color: var(--fgColor-accent);
	}

	code {
		font-family: var(--fontStack-monospace);
		font-size: var(--text-codeInline-size);
	}

	.excerpt {
		overflow-wrap: anywhere;
	}

	.excerpt :global(:is(p, ul, ol, pre, table, details)) {
		margin: 0 0 var(--base-size-4);
	}

	.excerpt :global(img) {
		max-inline-size: 100%;
		max-block-size: 240px;
		inline-size: auto;
		block-size: auto;
		vertical-align: middle;
	}

	.excerpt :global(:is(ul, ol)) {
		padding-inline-start: var(--base-size-24);
	}

	.excerpt :global(code) {
		padding: 0.2em 0.4em;
		font-family: var(--fontStack-monospace);
		font-size: var(--text-codeInline-size);
		background: var(--bgColor-neutral-muted);
		border-radius: var(--borderRadius-medium);
	}

	.excerpt :global(pre) {
		padding: var(--base-size-8);
		overflow-x: auto;
		tab-size: 4;
		background: var(--bgColor-muted);
		border-radius: var(--borderRadius-medium);
	}

	/* The lines of a suggested change. */
	.excerpt :global(pre > :is(del, ins)) {
		display: block;
		padding-inline: var(--base-size-4);
		white-space: pre-wrap;
		text-decoration: none;
	}

	.excerpt :global(pre > del) {
		color: var(--diffBlob-deletionLine-fgColor);
		background: var(--diffBlob-deletionLine-bgColor);
	}

	.excerpt :global(pre > ins) {
		color: var(--diffBlob-additionLine-fgColor);
		background: var(--diffBlob-additionLine-bgColor);
	}

	.excerpt :global(pre code) {
		padding: 0;
		background: none;
	}

	.excerpt :global(table) {
		display: block;
		overflow-x: auto;
		/* Room for the outer half of the collapsed borders. */
		padding: 1px;
		overflow-wrap: normal;
	}

	.excerpt :global(:is(th, td)) {
		padding: var(--base-size-4) var(--base-size-8);
		border: 1px solid var(--borderColor-muted);
	}

	time {
		flex: none;
		margin-inline-start: auto;
		font-size: var(--text-body-size-small);
	}

	@media (width < 48rem) {
		.line > a {
			flex: 1;
		}

		.detail {
			padding-inline-start: var(--base-size-24);
		}
	}
</style>
