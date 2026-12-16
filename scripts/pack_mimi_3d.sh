#!/bin/bash
# Rendered by scripts/mimi_3d.py. Pack in timeline order, eight columns per action.
set -euo pipefail
frames="${1:?Supply the Blender output directory}/frames"
dest="$(dirname "$0")/../surfaces/gui/src/assets/mimi-3d"
mkdir -p "$dest"
pack_motion() {
  local name=$1 start=$2 rows=$3
  local last=$(( start + 8*rows - 1 ))
  for ((i=start; i<=last; i++)); do test -s "$frames/$(printf '%04d' "$i").png"; done
  ffmpeg -y -v error -start_number "$start" -i "$frames/%04d.png" -vf "tile=8x$rows" -frames:v 1 "$frames/$name.png"
  cwebp -quiet -q 91 -m 5 -alpha_q 100 -sharp_yuv "$frames/$name.png" -o "$dest/$name.webp"
}
cp "$frames/0001.png" "$dest/preview.png"
pack_motion idle 1 8
pack_motion working 65 6
pack_motion alert 113 4
pack_motion nap 145 6
pack_motion wake 193 4
