/** Refresh every minute, and on coming back to the tab. Returns what stops it. */
export const poll = (refresh: () => Promise<void>) => {
	// Hidden tabs keep up too. GitHub asks clients to poll no faster than once a minute.
	const timer = setInterval(() => void refresh(), 60_000);
	// Browsers may put the timer of a hidden tab to sleep.
	const onVisible = () => {
		if (document.visibilityState === "visible") {
			void refresh();
		}
	};

	document.addEventListener("visibilitychange", onVisible);

	return () => {
		clearInterval(timer);
		document.removeEventListener("visibilitychange", onVisible);
	};
};
