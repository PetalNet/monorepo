<script lang="ts">
	import { FileDiff, parsePatchFiles } from "@pierre/diffs";
	import type { Attachment } from "svelte/attachments";

	let { patch }: { patch: string } = $props();

	const files = $derived(parsePatchFiles(patch).flatMap((parsed) => parsed.files));

	const diff =
		(fileDiff: (typeof files)[number]): Attachment<HTMLElement> =>
		(containerWrapper) => {
			const view = new FileDiff({
				preferredHighlighter: "highlights",
				theme: { light: "github-light-default", dark: "github-dark-default" },
				themeType: "system",
				diffStyle: "unified",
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
		--diffs-font-size: var(--text-codeBlock-size);
		--diffs-header-font-family: var(--fontStack-sansSerif);
	}
</style>
