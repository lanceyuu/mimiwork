# 3D Mimi

**3D Mimi** is the default in Settings under **Mimi style**. An explicit
Classic or Teal choice is preserved. Clearing the preference restores 3D.
3D Mimi has the 28 Classic actions and 13 additional work and rest actions.
The desktop app combines transparent character renders with the same timed
visitors and mood details as Classic. It runs without Blender.

## Editable scene

From the repository root, render to a fresh directory with Blender 5, then pack
the frames with FFmpeg, cwebp and Python 3 with Pillow. The second command
validates and replaces 35 WebP sheets and the settings preview in this directory.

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
The rig controls the eyelids, pupils, jaw, tongue, paws, tail, tassel and book. The timeline markers identify the actions. To inspect a
few frames, append `--test 1 304 400 544 700` to the Blender command.
For a partial render, append `--actions wink yawn` and pass the same names
after `"$out"` in the pack command. The Blender file always includes every
action. Run `python3 scripts/check_mimi_3d.py` to check the packed sheets,
or add `--frames "$out/frames"` to check alpha against a full render.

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
| 225–288 | thinking | Follows movement overhead |
| 289–320 | wink | Closes one eye and tips her head |
| 321–352 | tired | Blinks heavily and nods off |
| 353–384 | happy | Pants and wags her tail |
| 385–416 | love | Leans into a heart with her eyes closed |
| 417–448 | tongue | Sticks out her tongue |
| 449–512 | groom | Licks both sides of her nose |
| 513–576 | yawn | Opens her mouth wide and lowers her head |
| 577–624 | sniff | Sniffs twice with an ear flick |
| 625–688 | happyHop | Crouches, hops twice and lands |
| 689–720 | scratch | Rubs her ear with a hind paw |
| 721–736 | sleep | Breathes with her eyes closed while sitting up |
| 737–760 | awaken | Wakes from upright sleep |
| 761–792 | rise | Lifts her head and stands up after a nap |
| 793–840 | angry | Tenses her ears and huffs |
| 841–888 | sad | Looks down and lowers her ears and tail |
| 889–936 | puzzled | Tilts her head both ways and squints |
| 937–960 | settle | Closes her eyes and lowers her chest onto her paws |
| 961–976 | drowse | Closes her eyes while sitting up, also used on the web |
| 977–992 | openBook | Looks down to read, played backwards when putting the book away |
| 993–1000 | perk | Lifts her ears and tilts her head for an approval |
| 1001–1080 | typing | Opens a laptop, taps in bursts, pauses to read and closes it |
| 1081–1160 | notes | Writes three lines in a spiral notebook |
| 1161–1240 | inspect | Sweeps a magnifying glass from one eye to the other |
| 1241–1304 | stretch | Lowers her chest and extends her front paws |
| 1305–1360 | wave | Raises a paw and waves |
| 1361–1408 | shakeOff | Shakes her head, followed by her ears and tassel |
| 1409–1488 | firefly | Watches a firefly land on her nose and fly away |
| 1489–1568 | breathe | Blinks, glances aside and flicks one ear |
| 1569–1632 | slumber | Breathes slowly while seated, keeping her paws planted |

## Playback

Each sheet contains eight columns of 192 px cells at 16 fps. The camera and
floor stay fixed, including during jumps. The 14 scenes in `MimiScenes.tsx`
combine timed gestures, visitors and mood effects. Angry, Sad and Puzzled each
use a dedicated render within their scene, giving 41 distinct choices in
`Mimi3DSprite.tsx`. The simultaneous 24 fps visitor sheets live in
`../mimi-pet/`. Their source is in the QualiTaTi v5 repository under
`frontend/scripts/mimi-pet/`.

The desktop phase `sleep` means a task is running. It cycles through reading,
typing, inspecting and writing. At rest Mimi looks around, pauses, then
draws one of four new gestures without replacement. The existing timer for
visitors and naps continues independently. A change of phase interrupts the
rotation. Individual gallery motions keep their own clocks.
Phase `wake` means completion and plays the jump once (action `done`, sheet
`wake.webp`). The sleep gesture uses `slumber.webp` and wakes with action `wake`
(sheet `awaken.webp`). Leaving an inactivity nap plays `rise` quietly.
The four-second seated breath and three-second nap expand the rib cage
and lift the head slightly, without shifting the paws. The original short
`sleep` take remains on the Blender timeline for older projects.
Hidden windows pause playback. Reduced motion keeps a single pose.

The four entrance sheets are internal to the player. The gallery and studio
offer 41 actions. `mimi3DTransitions.ts` routes the last visible cell
through a matching pose before a new action begins. It finishes a jump at
the next landing and matches head height when a nap ends early. The new
state takes effect immediately, while the player holds the pose through
decoding. The entrance plays once before the shared body and visitor clock
starts. `check_mimi_3d.py` checks both ends of each entrance against the
corresponding resting and loop poses.

## Reviewing the animations

Open `#companion-gallery` in the local GUI for the Classic and 3D loops.
To preview one action or play a sequence offline, run these commands from
the repository root with the GUI development dependencies installed.

```sh
node scripts/mimi-studio/build.cjs "$out/MimiWork.html"
node scripts/mimi-studio/check.cjs "$out/MimiWork.html"
```

The preview includes 3D and Teal. Put the web studio's `Classic.html` beside
it to enable the link to Classic Mimi.
