# MimiWork motion preview

Open `MimiWork.html` directly in a browser. The English review page embeds the 3D and Teal artwork, React, Public Sans and its license. Place the separate `Classic.html` beside it for the **Classic Mimi** link. The preview runs locally without a server or a MimiWork account.

## Review a motion

The preview starts with the duckling and cycles through all 33 3D motions. The library groups them into Visitors, Feelings, Sleep, Gestures and Work. Teal Mimi has eight shortcuts, including Looking around, Head tilt and Scamper.

- Choose a motion to play it alone. **Replay** restarts the current motion by itself. **Repeat** loops the current selection, the full library or a mix.
- Drag the time slider to pause and inspect a pose. Left and right move by 1/16 second. Hold Shift to step by half a second.
- **App size** shows the 110 px desktop sprite. **Large** shows 3D Mimi at 240 px or Teal Mimi at 192 px.
- **Still mode** stops playback and keeps manual seeking available. The system reduced-motion setting enables it automatically. Switching tabs pauses the clock until the tab becomes visible.
- Use **+** to add a motion to **My mix**. Add it again to repeat it. **Select all** fills the mix. Reorder entries with the arrows, remove them with × or use **Shuffle**. Select a row to start there, or choose **Play mix** to start at the beginning. Each style keeps its own mix until the page closes.
- **Try bedtime** fills an empty 3D mix with Tired, Yawn, Sleeping and Waking up. Sleeping plays two breaths. Use Napping followed by Gentle rise for the lying-down sequence. Task complete is the separate celebration.

## Regenerate and check

Run these commands from the MimiWork repository root with the GUI dependencies and Playwright's Chromium and WebKit browsers installed.

```sh
node scripts/mimi-studio/build.cjs /tmp/mimi-review/MimiWork.html
node scripts/mimi-studio/check.cjs /tmp/mimi-review/MimiWork.html /tmp/mimi-review/screenshots
```

The optional last argument saves a live playback screenshot and four viewport screenshots per browser. The check opens the generated file with network requests blocked, advances a test clock through every motion, checks 3D and visitor image dimensions and exercises playback, reduced motion, hidden tabs, sizing, repeats and custom mixes.

The builder uses `surfaces/gui/node_modules/esbuild` and the GUI sources directly. The preview supplies time to `Mimi3DFrame` and reads durations from `THREE_D_ACTIONS`. A build-only export exposes the Teal pose lists and atlas for seeking without changing the app. Regenerate after changing the GUI renderer, timings or artwork. The Latin variable Public Sans font is distributed under the license in `OFL-PublicSans.txt`.
