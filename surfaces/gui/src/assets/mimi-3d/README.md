# 3D Mimi

Select **3D Mimi** in Settings under **Mimi style**. Classic remains the default.
The floating desktop companion renders one transparent sheet at a time. Blender
is only needed when changing the model or the animation.

## Editable scene

From the repository root, render to a fresh directory with Blender 5, then pack
the frames with FFmpeg and cwebp. The second command replaces the five WebP
files and the settings preview in this directory.

```sh
out="$(mktemp -d)"
/Applications/Blender.app/Contents/MacOS/Blender --background --factory-startup \
  --python-exit-code 1 --python scripts/mimi_3d.py -- "$out"
bash scripts/pack_mimi_3d.sh "$out"
```

The first command also saves a self-contained `Mimi.blend` in the output
directory. Press Space in the camera view to preview the timeline. Use F12 to
see the lit coat, brown eyes and black tassel. The eyes follow the proportions
of the Classic portrait. `EYE_SCALE` keeps the openings in the coat aligned
with the eyes and lashes. Cream fur around the wider, relaxed mouth keeps it
visible at 110 px. Hair curves follow the head, ears, muzzle, chest and legs.
The rig also controls the eyelids, paws,
tail, tassel and book. The timeline markers identify the actions. To inspect a
few frames, append `--test 1 80 113 160 205` to the Blender command.

Cycles lights the fur from above and to the right, with a cooler fill and
a rim light. A soft cast shadow and four paw shadows share the transparent
render. These five layers face the camera because the orthographic view
looks straight across the floor. Their width and transparency follow the
jump. Keep the 3D player free of CSS shadows so the ground stays in place
as Mimi lifts off. Check the lit render on light and dark backgrounds.

| Timeline | Sheet | Action |
| --- | --- | --- |
| 1–64 | idle | Blinks, looks around and wags her tail |
| 65–112 | working | Looks down to read and turns a page |
| 113–144 | alert | Tilts her head and perks up her ears |
| 145–192 | nap | Rests her head above her paws and breathes slowly |
| 193–224 | wake | Crouches, jumps and settles back to idle |

## Playback

The camera, scale and floor stay fixed across all five actions. Each sheet
contains eight columns of 192 px cells. The player runs at 16 fps. The internal
`sleep` phase selects `working`. The `wake` action plays once. The remaining
actions loop for as long as their phase is active. The first idle frame also
serves as the settings thumbnail and loading fallback. A hidden window pauses
the clock. Reduced motion keeps a single pose and preserves completion timing.

Use the local GUI's `#companion-gallery` to inspect all five actions together.
The Classic visitors use separate 24 fps sheets in `../mimi-pet/`. Their source
is in the QualiTaTi v5 repository under `frontend/scripts/mimi-pet/`.
