const units = [
	["day", 86_400_000],
	["hour", 3_600_000],
	["minute", 60_000],
] as const;

const format = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });

/** How long before `now` something happened. */
export const ago = (at: string, now: string) => {
	const elapsed = Date.parse(now) - Date.parse(at);
	const unit = units.find(([, size]) => elapsed >= size);

	return unit ? format.format(-Math.floor(elapsed / unit[1]), unit[0]) : "just now";
};
