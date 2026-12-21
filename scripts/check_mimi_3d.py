"""Check packed Mimi assets without importing Blender.

python3 scripts/check_mimi_3d.py [thinking wink ...]
Add --frames /path/to/render/frames for exact cell-by-cell alpha verification.
The packer also calls --plan to check all input files before running FFmpeg.
"""

import argparse
import ast
import re
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "surfaces/gui/src/assets/mimi-3d"
CELL = 192
COLS = 8
LOOPS = {"idle", "working", "alert", "nap", "sleep", "slumber"}
TRANSITIONS = {
    "rise": ("nap", "idle"),
    "awaken": ("sleep", "idle"),
    "settle": ("idle", "nap"),
    "drowse": ("idle", "sleep"),
    "openBook": ("idle", "working"),
    "perk": ("idle", "alert"),
}


def timeline():
    source = ast.parse((HERE / "mimi_3d.py").read_text(encoding="utf-8"))
    declaration = next(
        node.value
        for node in source.body
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "MOTIONS" for t in node.targets)
    )
    motions = ast.literal_eval(declaration)
    if not motions or len(motions) != len(declaration.keys):
        raise ValueError("MOTIONS must contain unique action names")
    start = 1
    for name, count in motions.items():
        if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]*", name) or count <= 0 or count % COLS:
            raise ValueError(f"Invalid atlas entry {name!r}, {count!r} frames")
        yield name, (start, count)
        start += count


def png(frames, index):
    return frames / f"{index:04d}.png"


def validate_inputs(frames, selected):
    for name, (start, count) in selected.items():
        for i in range(start, start + count):
            path = png(frames, i)
            with Image.open(path) as image:
                if image.format != "PNG" or image.mode != "RGBA" or image.size != (CELL, CELL):
                    raise ValueError(f"{name}: expected a {CELL}px RGBA PNG at {path}")
                image.verify()


def rgb(image):
    # Hidden RGB behind transparent fur can change in WebP. Compare what
    # actually appears over a dark desktop so flashes stand out.
    return Image.alpha_composite(Image.new("RGBA", image.size, "#292929"), image).convert("RGB")


def difference(first, last):
    return sum(ImageStat.Stat(ImageChops.difference(first, last)).mean) / 3


def check_sheet(path, start, count, frames):
    with Image.open(path) as atlas:
        if (
            atlas.format != "WEBP"
            or atlas.mode != "RGBA"
            or atlas.size != (CELL * COLS, CELL * (count // COLS))
        ):
            raise ValueError(
                f"{path}: expected {count} transparent {CELL}px cells in {COLS} columns"
            )
        cells = []
        margin = CELL
        for i in range(count):
            x, y = i % COLS * CELL, i // COLS * CELL
            cell = atlas.crop((x, y, x + CELL, y + CELL))
            alpha = cell.getchannel("A")
            if alpha.getextrema() != (0, 255):
                raise ValueError(f"{path.name} cell {i}: missing transparency or opaque foreground")
            # Ignore near-transparent subpixel noise at the edge of the paw shadow.
            left, top, right, bottom = alpha.point(lambda a: 255 if a > 16 else 0).getbbox()
            margin = min(margin, left, top, CELL - right, CELL - bottom)
            if not margin:
                raise ValueError(f"{path.name} cell {i}: clipped foreground")
            if frames:
                with Image.open(png(frames, start + i)) as source:
                    if ImageChops.difference(source.getchannel("A"), alpha).getbbox():
                        raise ValueError(
                            f"{path.name} cell {i}: alpha differs from frame {start + i}"
                        )
            cells.append(rgb(cell))

    changes = [difference(a, b) for a, b in zip(cells, cells[1:])]
    peak = max(changes)
    # The existing jumping wake peaks near 13/255, the fastest full-body move.
    if peak > 22 or peak == 0:
        raise ValueError(
            f"{path.name}: possible flash or frozen sheet near cell {changes.index(peak) + 1} ({peak:.2f})"
        )
    seam = difference(cells[-1], cells[0])
    if path.stem in LOOPS and seam > max(2.5, 1.25 * peak):
        raise ValueError(f"{path.name}: loop jumps by {seam:.2f} at the seam")
    print(
        f"{path.stem}: {count} frames, {margin}px margin, peak change {peak:.2f}, seam {seam:.2f}"
    )
    return cells[0], cells[-1]


def verify(assets, frames, selected):
    checked = {
        name: check_sheet(assets / f"{name}.webp", start, count, frames)
        for name, (start, count) in selected.items()
    }
    if "idle" in checked:
        with (
            Image.open(assets / "preview.png") as preview,
            Image.open(assets / "idle.webp") as idle,
        ):
            first = idle.crop((0, 0, CELL, CELL))
            if (
                preview.size != first.size
                or preview.mode != "RGBA"
                or difference(rgb(preview), rgb(first)) > 2
            ):
                raise ValueError("preview.png must match the opening idle pose")

    def opening(name):
        if name in checked:
            return checked[name][0]
        # An action-only render can reference an unchanged sheet on disk.
        path = assets / f"{name}.webp"
        if not path.exists():
            path = ASSETS / path.name
        with Image.open(path) as sheet:
            return rgb(sheet.crop((0, 0, CELL, CELL)))

    for name, (first, last) in checked.items():
        if name in LOOPS:
            continue
        origin, target = TRANSITIONS.get(name, ("idle", "idle"))
        distance_in = difference(opening(origin), first)
        distance_out = difference(last, opening(target))
        if max(distance_in, distance_out) > 2.5:
            raise ValueError(
                f"{origin} → {name} → {target}: pose mismatch ({distance_in:.2f}, {distance_out:.2f})"
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--assets", type=Path, default=ASSETS)
    parser.add_argument("--frames", type=Path)
    parser.add_argument("names", nargs="*")
    args = parser.parse_args()
    motions = dict(timeline())
    names = args.names or list(motions)
    invalid = set(names) - motions.keys()
    if invalid:
        parser.error(f"unknown actions: {', '.join(sorted(invalid))}")
    if len(set(names)) != len(names):
        parser.error("supply each action once")
    selected = {name: motions[name] for name in names}
    try:
        if args.plan:
            if not args.frames:
                parser.error("--plan requires --frames")
            validate_inputs(args.frames, selected)
            for name, (start, count) in selected.items():
                print(name, start, count // COLS)
        else:
            verify(args.assets, args.frames, selected)
    except (OSError, ValueError, SyntaxError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
