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

	import { onOpen } from "#lib/open.ts";
	import type { Activity, ActivityKind } from "#lib/schema.ts";
	import { ago } from "#lib/time.ts";

	import Avatar from "./Avatar.svelte";
	import Octicon from "./Octicon.svelte";
	import ScanLabels from "./ScanLabels.svelte";
	import Title from "./Title.svelte";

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
		ready,
		merged,
		closed,
		reopened,
	};
	const internal = $derived(activity.kind === "force_push" || activity.kind === "rebase");
</script>

<li data-kind={activity.kind}>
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
	{#if activity.excerpt}<span class="excerpt"><Title text={activity.excerpt} /></span>{/if}
	<time datetime={activity.at}>{ago(activity.at, now)}</time>
</li>

<style>
	li {
		display: flex;
		align-items: center;
		gap: var(--base-size-8);
		min-inline-size: 0;
		color: var(--fgColor-muted);
	}

	li[data-kind="approved"] :global(.octicon) {
		color: var(--fgColor-success);
	}

	li[data-kind="changes_requested"] :global(.octicon) {
		color: var(--fgColor-danger);
	}

	li[data-kind="merged"] :global(.octicon) {
		color: var(--fgColor-done);
	}

	a {
		flex: none;
		max-inline-size: 100%;
		color: var(--fgColor-default);
	}

	.interdiff {
		margin-inline-start: var(--base-size-8);
		color: var(--fgColor-accent);
	}

	.excerpt {
		flex: 1;
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	time {
		flex: none;
		margin-inline-start: auto;
		font-size: var(--text-body-size-small);
	}

	@media (width < 48rem) {
		li {
			flex-wrap: wrap;
		}

		a {
			flex: 1;
		}

		.excerpt {
			flex-basis: 100%;
			order: 1;
			padding-inline-start: 52px;
		}
	}
</style>
