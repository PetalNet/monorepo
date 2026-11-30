# Eli design review — PASS 4 queue (collect while pass 3 runs; apply after a399814 lands)

Pass 3 (running, a399814): M3 card/tile state-layer, chips spacing, blank-line preservation, theme-flip 1px jump.

PASS 4 items (from Eli's continued review, 2026-06-07):

- **Note box-shadow wraps too far around the radius.** Radius itself is fine; the shadow shouldn't wrap that far around the corner. Tighten the note's box-shadow (reduce spread/blur/reach) so it doesn't bleed around the rounded corner.
- **"Don't" cards need to read clearly GREEN.** Currently too subtle (or not actually green). Make the anti-pattern/"don't" cards more saturated green / add green if absent. (Confirm current state against the page first.)

(Append more as Eli sends them. Keep fixes SIMPLE + Tailwind/DaisyUI-compatible per Eli's standing steer. Cross-browser verify. Don't conflict with pass 3 — launch pass 4 only after a399814 finishes editing index.html.)
