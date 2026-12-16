#!/bin/bash
# bash scripts/pack_mimi_3d.sh /path/to/render [thinking wink ...]
# Without action names, pack the entire Blender timeline. A partial render
# updates only those sheets, including the preview only when idle is selected.
set -euo pipefail
frames="${1:?Supply the Blender output directory}/frames"
shift
scripts="$(cd "$(dirname "$0")" && pwd)"
dest="$scripts/../surfaces/gui/src/assets/mimi-3d"
mkdir -p "$dest"
stage="$(mktemp -d "$dest/.pack.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

# Check every requested input before encoding. Stage on the destination
# filesystem so a failed render or encoder never replaces a working sheet.
python3 "$scripts/check_mimi_3d.py" --plan --frames "$frames" -- "$@" > "$stage/plan"
while read -r name start rows; do
  ffmpeg -nostdin -y -v error -start_number "$start" -i "$frames/%04d.png" \
    -vf "tile=8x$rows" -frames:v 1 "$stage/$name.png"
  cwebp -quiet -q 91 -m 5 -alpha_q 100 -sharp_yuv "$stage/$name.png" -o "$stage/$name.webp"
  if [[ "$name" == idle ]]; then
    cp "$frames/0001.png" "$stage/preview.png"
  fi
done < "$stage/plan"
python3 "$scripts/check_mimi_3d.py" --assets "$stage" --frames "$frames" -- "$@"
while read -r name start rows; do
  mv -f "$stage/$name.webp" "$dest/$name.webp"
done < "$stage/plan"
if [[ -f "$stage/preview.png" ]]; then
  mv -f "$stage/preview.png" "$dest/preview.png"
fi
