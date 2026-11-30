# Eli design review — "paper" pass — 2026-06-07

STATUS: HOLD. Eli said "don't change until I've finished with ink." Do NOT apply these yet; he has more coming (the "ink" pass). Capture only. Apply after he signals done.

## Constraints / context

- We're **Tailwind + DaisyUI**. The design system should work WITHOUT them, but keep those constraints in mind.
- Don't need full **WCAG AAA** — too much; aim for it only where reasonable.
- Icons: **lucide** is the icon library. NEVER inline SVG or emoji. If an icon isn't in lucide, write it to an EXTERNAL file. (Contradicts current DESIGN.md §9 "Custom inline SVG conventions" + my emoji use — fix on ink pass.)

## Color / accent

- **Coral accent feels too much like the Claude feel. Need our OWN accent. → ASK PARKER.** (current spec uses coral/petal — revisit.)
- **Ban borders.** Borders are bad. ACTION ELI ASKED FOR (not rhetorical): check Material — does it use borders? He finds `--bg` hideous; tiles sometimes feel better with a border than a card-with-bg, but that's the only place.
- Backgrounds appearing to **fade in** — feels bad. Confirm whether bgs are being faded in; if so, remove.

## Components

- **Material tile hover feels off — double-check against Material.**
- **No dialogs / similar exist** — we need them.
- Header goes **slightly transparent during color/theme switch** so you see content behind it — bug, fix.
- **"A new question arrived." doesn't do anything** — dead notification, wire it or remove.

## Typography

- All fonts EXCEPT caption, hero, and hero-subline are **too strong to be so kerned** — feels too heavy. Reduce weight/kerning on the rest.

## Spacing

- Use an **8pt system, not 4pt.** (current spec is 4pt — change on ink pass.)

## Editor (ProseMark / read+edit toggle)

- Read and edit modes are **NOT styled identically** — there should be ZERO visual diff when swapping modes (same line-height, etc.).

## Voice / copy (big one)

- **Less text, generally.** "You love to put text everywhere." Minimum viable text. No text explaining what something is.
- Empty states: too verbose. e.g. "All caught up — no open questions." → just **"All caught up."**
- **NEVER use an em dash in UI.** (My copy uses them liberally — purge from UI strings.)

## Motion / states

- **"thinking…" on idle is bad** — but on polling or streaming it's healthy/correct. So gate the thinking indicator to active states only, not idle.

## Eli "ink" pass (final — review now COMPLETE, "otherwise that's it")

- Fonts look fine in ink (ref https://css-tricks.com/dark-mode-and-variable-fonts/ — BUT we have a color switcher so we can't do that dark-mode variable-font trick).
- Reveal-on-scroll demo is broken AND it's an antipattern anyway → remove it.
- ANIMATIONS SHOULD CAUSE JOY: every state change gets an animation, but quick/subtle enough they read as "that's nice," not noticeable. Avoid heavy ones; if you genuinely need a fancy animation use svelte-motion (https://github.com/humanspeak/svelte-motion).
- "Your numbering is very off." → CHECK the design site / DESIGN.md numbering (sections? spacing scale? lists?) and fix. Clarify with Eli if ambiguous.

REVIEW IS DONE (paper + ink). Cleared to apply as ONE coherent revision + resync the design site. BLOCKER: the new accent color needs Parker (Eli vetoed coral) — building an inline accent-swatch picker on the page so Parker chooses visually.

## Eli review ROUND 2 (post-revision read-through, 2026-06-07) — batch these

- **CROSS-BROWSER BUG (Eli figured out the "cropping"):** `box-shadow: inset` + `border-radius` does NOT render consistently cross-browser (crops at the rounded corners). Our focus ring uses `inset 0 0 0 1.5px var(--petal)` on inputs/editor — SWAP it for a cross-browser-safe rounded ring (e.g. `outline` + `outline-offset` which follows radius on modern engines, or a pseudo-element ring), so it follows the corners on Gecko/WebKit/Chromium. Ties to the rule that the system works the same in every browser engine.
- **TOOLING (confirmed):** **markdoc-svelte** (CollierCZ/markdoc-svelte) for the derive-site-from-DESIGN.md step. (Eli briefly said "svelte-markdoc" then corrected back to markdoc-svelte.)
- **TILES — RESOLVED (Eli):** keep the name "tiles" (he's fine with it). The only fix = KILL THE HOVER EFFECT on tiles ("the hover effect can just die. Let's try that."). So NOT a full rework — just remove the tile hover state and see if that's the fix. (FYI for the record: M3 has no "tile" primitive; ours are outlined cards in a launcher grid — fine to keep calling them tiles.)
- **CHIPS bg full-page bug:** the chips' background spans the full page instead of being contained to its wrapper — layout bug, scope the bg to the wrapper.
- **TOASTS → snackbar:** restyle the toast to be Material-snackbar-y: bottom (not middle), rectangular (not "all circley"), understated/present (not attention-seeking). Currently feels like it's looking for attention.
- **TOAST stacking CAP:** don't allow unlimited stacking. Cap visible at ~5 + scrollback for older; otherwise it covers too much space (and Eli will spam it).
- **EDITOR read/edit parity NOT there yet (Eli, specifics) — THE big one:** the ProseMark read(preview) and edit modes must be VISUALLY IDENTICAL (it's WYSIWYM — same rendered view, just editable). Mismatches to fix: (1) editor overall PADDING is wrong; (2) bullets are COLORED in preview but not in the editor — match; (3) FONT SIZES differ between preview and editor; (4) the blockquote in preview is smaller — size it UP to match the editor. "More inconsistencies but hard to spot with all the shifting" → the SHIFTING on swap is itself the bug; unify the edit-mode + read-mode CSS so the toggle is a true visual no-op (nothing should move/change). NOTE: earlier framing "height differs by content, by design" was wrong — the real issue is read/edit STYLE parity (padding/bullet-color/font-size/quote/line-height all unified). This supersedes the paper-pass "editor read/edit identical" line.

TOOLING (Eli, advisory → run adoption by Parker): render the spec→site with **markdoc-svelte** (https://github.com/CollierCZ/markdoc-svelte) — a Svelte 5 MDX variant, NOT mdsvex. (oxcontent is an alternative; Eli prefers markdoc-svelte.) Use this for the "make the design site DERIVE from DESIGN.md so they can't drift" piece, and it pairs with the ProseMark editor work.

---

Several of these directly revise current DESIGN.md (coral accent, borders, 4pt spacing, inline-SVG §9, em-dashes, verbose copy). Apply as a coherent revision AFTER Eli's ink pass, then re-sync the design site. Items needing Parker: the new accent color.
