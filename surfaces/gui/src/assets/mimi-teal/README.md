# Teal Mimi

The owner supplied the QualiTaTi puppy artwork and approved its use in MimiWork on 15 September 2026. The original sprites use the built-in image generation tool and hatch-pet assembly.

`spritesheet.webp` is a transparent 1536 × 2288 sheet with 8 columns and 11 rows of 192 × 208 cells. `preview.png` shows the first seated frame. All row and column numbers below start at zero.

| Rows | Artwork | Cells |
| --- | --- | --- |
| 0 | Seated blink | 6 |
| 1, 2 | Run right, run left | 8 each |
| 3 | Static compatibility fallback, unused in playback | 4 |
| 4 | Jump | 5 |
| 5 | Sad and resting poses | 8 |
| 6 | Waiting for input | 6 |
| 7 | Working | 6 |
| 8 | Review and head tilt | 6 |
| 9, 10 | Clockwise gaze directions | 16 total |

## Playback

Teal Mimi has the same 33 choices as 3D Mimi, plus Looking around, Head tilt
and Scamper. The variable-duration atlas supplies those three cuts, idle,
work, attention, the completion jump, napping and the gentle rise. The
remaining 27 use the seated portrait drawn as separate SVG parts in
`TealPortrait.tsx`. The white coat, teal line, paws, eyes and tuft follow
the first pose of the atlas. The drawing uses the same 192 × 208 coordinate
system with 8 px of space at each side for a square viewport.

`tealMotion.ts` animates the eyes, eyelids, ears, jaw, tongue, paws and tail.
`TealMimiSprite.tsx` shares the visitor sheets and cue times in
`MimiScenes.tsx`. The bluebird perches on Teal Mimi’s ear. The butterfly
approaches her nose between her eyes. The tear and eyebrows follow her
head as she moves. The studio and the companion render the same poses.

The idle phase blinks quietly. The companion interleaves the original
gaze sweep, tilt and scamper with positive expressions and visitor scenes.
The scamper stays inside the hover area. Row 3 is excluded from playback.
Work and requests for input take priority. Hovering over a napping Mimi or
focusing the control plays Gentle rise without announcing a completed task.

Sleeping and Waking up form a seated sequence. Napping and Gentle rise
use the curled-up drawings on row 5. The task phase called sleep still
uses row 7, while wake plays the row 4 completion jump once.

Hidden windows pause playback. Reduced motion keeps a single pose without
a visitor and preserves the completion deadline. To review a gesture or
make a sequence, follow the instructions in
[the motion preview guide](../../../../../scripts/mimi-studio/README.md).
