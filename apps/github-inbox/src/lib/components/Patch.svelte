<script lang="ts">
	import { FileDiff, parsePatchFiles } from "@pierre/diffs";
	import type { Attachment } from "svelte/attachments";

	let { patch }: { patch: string } = $props();

	const files = $derived(parsePatchFiles(patch).flatMap((parsed) => parsed.files));

	/**
	 * GitHub's look, from Primer's diff colors. The library's own color settings are tints it mixes
	 * into the background, so they cannot give the exact colors.
	 */
	const github = `
		[data-line], [data-no-newline] {
			&[data-line-type="change-addition"] {
				--diffs-computed-diff-line-bg: var(--diffBlob-additionLine-bgColor);
			}
			&[data-line-type="change-deletion"] {
				--diffs-computed-diff-line-bg: var(--diffBlob-deletionLine-bgColor);
			}
		}
		[data-column-number], [data-gutter-buffer] {
			&[data-line-type="change-addition"] {
				--diffs-computed-diff-line-bg: var(--diffBlob-additionNum-bgColor);
				color: var(--diffBlob-additionNum-fgColor);
			}
			&[data-line-type="change-deletion"] {
				--diffs-computed-diff-line-bg: var(--diffBlob-deletionNum-bgColor);
				color: var(--diffBlob-deletionNum-fgColor);
			}
		}
		[data-indicators="classic"] [data-line]::before {
			color: inherit !important;
		}
		[data-diffs-header="default"] {
			min-height: 0;
			padding-block: var(--base-size-8);
			background: var(--bgColor-muted);
			border-block-end: 1px solid var(--borderColor-default);
		}
		[data-separator-wrapper], [data-separator-content] {
			color: var(--diffBlob-hunkLine-fgColor);
			/* The row behind them has the color, which is translucent in dark mode. */
			background: none;
		}
	`;

	const diff =
		(fileDiff: (typeof files)[number]): Attachment<HTMLElement> =>
		(containerWrapper) => {
			const view = new FileDiff({
				preferredHighlighter: "highlights",
				theme: { light: "github-light-default", dark: "github-dark-default" },
				themeType: "system",
				diffStyle: "unified",
				diffIndicators: "classic",
				hunkSeparators: "line-info-basic",
				unsafeCSS: github,
			});

			view.render({ fileDiff, containerWrapper });

			return () => {
				view.cleanUp();
			};
		};
</script>

{#each files as file (file.name)}
	<div class="panel" {@attach diff(file)}></div>
{/each}

<style>
	.panel {
		--diffs-font-family: var(--fontStack-monospace);
		--diffs-font-size: var(--text-body-size-small);
		--diffs-header-font-family: var(--fontStack-sansSerif);
		--diffs-gap-block: 0px;
		--diffs-gap-style: none;
		--diffs-addition-color-override: var(--fgColor-success);
		--diffs-deletion-color-override: var(--fgColor-danger);
		--diffs-bg-addition-emphasis-override: var(--diffBlob-additionWord-bgColor);
		--diffs-bg-deletion-emphasis-override: var(--diffBlob-deletionWord-bgColor);
		--diffs-bg-separator-override: var(--diffBlob-hunkLine-bgColor);
	}
</style>
