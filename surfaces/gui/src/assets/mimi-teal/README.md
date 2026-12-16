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

`src/components/TealMimiSprite.tsx` uses the original sheet for every pose. On 16 December 2026 the idle sequence gained a gaze sweep, a listening tilt and a short scamper to the left and back. Four quiet blinks separate the gestures. Running stays inside the companion’s hover zone and clear of the close button. The owner previously rejected waving, so playback excludes row 3.

During a nap Mimi curls up on row 5, columns 3 and 4. Both poses align the paws to the seated baseline. Busy tasks use row 7, completion plays the row 4 jump once, and requests for input use row 6. These phases interrupt idle gestures immediately.

Hidden windows pause the current frame. Reduced motion keeps a single pose for each phase and preserves the completion callback. Changing the motion preference during a jump keeps the original completion time.
