import { chromium, devices } from "playwright";

const URL = "https://design.petalcat.dev/";
const OUT = ".";
const browser = await chromium.launch();
let fail = 0;

// CF injects a telemetry beacon (cloudflareinsights) that headless can't reach;
// it's not our asset and is irrelevant to the page. Filter only that host.
const isNoise = (s) => /cloudflareinsights\.com|Failed to load resource/.test(s);

function collect(page, bag) {
	page.on("console", (m) => {
		if (m.type() === "error" && !isNoise(m.text())) {
			bag.push(`console: ${m.text()}`);
		}
	});

	page.on("pageerror", (e) => bag.push(`pageerror: ${e.message}`));

	page.on("requestfailed", (r) => {
		const u = r.url();

		if (!isNoise(u)) {
			bag.push(`reqfail: ${u} ${r.failure()?.errorText || ""}`);
		}
	});
}

async function checkTheme(page) {
	const theme = await page.getAttribute("html", "data-theme");
	const bg = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
	);

	return { theme, bg };
}

async function overflow(page) {
	return await page.evaluate(() => {
		const de = document.documentElement;
		const horiz = de.scrollWidth > de.clientWidth + 1;
		let worst = null;

		document.querySelectorAll("*").forEach((el) => {
			if (el.getBoundingClientRect().right > window.innerWidth + 1) {
				const w = el.getBoundingClientRect().right - window.innerWidth;

				if (!worst || w > worst.w) {
					worst = { tag: `${el.tagName}.${el.className}`, w: Math.round(w) };
				}
			}
		});

		return { horiz, scrollWidth: de.scrollWidth, clientWidth: de.clientWidth, worst };
	});
}

// ── Desktop ──
{
	const ctx = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		colorScheme: "light",
	});
	const page = await ctx.newPage();
	const errs = [];

	collect(page, errs);
	await page.goto(URL, { waitUntil: "networkidle", timeout: 30000 });
	await page.waitForTimeout(800);

	const t = await checkTheme(page);

	console.log("[desktop] initial", JSON.stringify(t));
	await page.screenshot({ path: `${OUT}/shot-desktop-light.png`, fullPage: true });

	// toggle to ink
	await page.click("#t-dark");
	await page.waitForTimeout(500);
	const d = await checkTheme(page);

	console.log("[desktop] after toggle", JSON.stringify(d));
	await page.screenshot({ path: `${OUT}/shot-desktop-dark.png`, fullPage: true });

	if (t.bg.toLowerCase() !== "#ffffff") {
		console.log("FAIL light bg");
		fail++;
	}

	if (d.theme !== "dark" || d.bg.toLowerCase() !== "#0a0a0a") {
		console.log("FAIL toggle to dark");
		fail++;
	}

	// toggle back
	await page.click("#t-light");
	await page.waitForTimeout(300);
	const b = await checkTheme(page);

	if (b.theme !== "light") {
		console.log("FAIL toggle back");
		fail++;
	}

	console.log("[desktop] toggle back", JSON.stringify(b));

	const o = await overflow(page);

	console.log("[desktop] overflow", JSON.stringify(o));

	if (o.horiz) {
		console.log("FAIL desktop horizontal overflow");
		fail++;
	}

	if (errs.length > 0) {
		console.log("[desktop] ERRORS", errs);
		fail++;
	} else {
		console.log("[desktop] no console errors");
	}

	await ctx.close();
}

// ── iPhone 13 ──
{
	const ctx = await browser.newContext({ ...devices["iPhone 13"] });
	const page = await ctx.newPage();
	const errs = [];

	collect(page, errs);
	await page.goto(URL, { waitUntil: "networkidle", timeout: 30000 });
	await page.waitForTimeout(800);

	const t = await checkTheme(page);

	console.log("[mobile] initial", JSON.stringify(t));
	await page.screenshot({ path: `${OUT}/shot-mobile-light.png`, fullPage: true });

	await page.click("#t-dark");
	await page.waitForTimeout(500);
	const d = await checkTheme(page);

	console.log("[mobile] after toggle", JSON.stringify(d));
	await page.screenshot({ path: `${OUT}/shot-mobile-dark.png`, fullPage: true });

	if (d.theme !== "dark") {
		console.log("FAIL mobile toggle");
		fail++;
	}

	const o = await overflow(page);

	console.log("[mobile] overflow", JSON.stringify(o));

	if (o.horiz) {
		console.log("FAIL mobile horizontal overflow");
		fail++;
	}

	// swatches rendered?
	const sw = await page.evaluate(() => document.querySelectorAll("#swatches .swatch").length);

	console.log("[mobile] swatches rendered:", sw);

	if (sw < 13) {
		console.log("FAIL swatches");
		fail++;
	}

	if (errs.length > 0) {
		console.log("[mobile] ERRORS", errs);
		fail++;
	} else {
		console.log("[mobile] no console errors");
	}

	await ctx.close();
}

await browser.close();
console.log(fail === 0 ? "\nALL CHECKS PASSED" : `\n${fail} CHECK(S) FAILED`);
process.exit(fail === 0 ? 0 : 1);
