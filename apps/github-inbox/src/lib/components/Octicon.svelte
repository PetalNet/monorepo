<script lang="ts">
	let { src, label }: { src: string; label?: string } = $props();
</script>

<span
	class="octicon"
	role={label ? "img" : undefined}
	aria-label={label}
	aria-hidden={label ? undefined : true}
	style:mask-image={`url("${src}")`}
></span>

<style>
	.octicon {
		display: inline-block;
		flex: none;
		inline-size: 16px;
		block-size: 16px;
		background: currentColor;
		mask-repeat: no-repeat;
		forced-color-adjust: none;
	}
</style>
