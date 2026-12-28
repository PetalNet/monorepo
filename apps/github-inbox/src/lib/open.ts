import type { Attachment } from "svelte/attachments";

/** Call back when a link is followed, in this tab or, by a middle click, in another. */
export const onOpen =
	(open: () => void): Attachment<HTMLAnchorElement> =>
	(link) => {
		const middle = (event: MouseEvent) => {
			if (event.button === 1) {
				open();
			}
		};

		link.addEventListener("click", open);
		link.addEventListener("auxclick", middle);

		return () => {
			link.removeEventListener("click", open);
			link.removeEventListener("auxclick", middle);
		};
	};
