"""Mimi, an articulated desktop companion. Run from Blender 5 in background mode.

One self-contained file builds the character, materials, lights, camera and the
five actions. Every action is baked on the same timeline for editing in Blender.
"""

import argparse
import sys
from math import cos, pi, radians, sin
from pathlib import Path

import bpy
from mathutils import Vector

MOTIONS = {"idle": 64, "working": 48, "alert": 32, "nap": 48, "wake": 32}
TAU = 2 * pi
FPS = 16


def color(code):
    def linear(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return tuple(linear(int(code[i : i + 2], 16) / 255) for i in [0, 2, 4]) + (1,)


def material(name, code, roughness=0.56, metal=0, velvet=0, glow=0):
    m = bpy.data.materials.new(name)
    if not m.node_tree:
        m.use_nodes = True
    m.diffuse_color = color(code)
    shader = m.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = m.diffuse_color
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Sheen Weight"].default_value = velvet
    shader.inputs["Specular IOR Level"].default_value = 0.33
    if glow:
        shader.inputs["Emission Color"].default_value = m.diffuse_color
        shader.inputs["Emission Strength"].default_value = glow
    return m


def node(name, parent=None, loc=(0, 0, 0), data=None):
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.parent, obj.location = parent, loc
    return obj


def finish(name, parent, loc, paint, ry=0):
    obj = bpy.context.object
    obj.name, obj.parent, obj.location = name, parent, loc
    obj.rotation_euler.y = radians(ry)
    obj.data.materials.append(paint)
    for p in obj.data.polygons:
        p.use_smooth = True
    return obj


def oval(name, parent, loc, radii, paint, ry=0, taper=0):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=36, ring_count=24)
    obj = finish(name, parent, loc, paint, ry)
    for v in obj.data.vertices:
        x, y, z = v.co
        v.co = (x * radii[0] * (1 + taper * z), y * radii[1] * (1 + taper * z), z * radii[2])
    return obj


def bevel(obj, width):
    mod = obj.modifiers.new("Soft edges", "BEVEL")
    mod.width = width
    mod.segments = 4
    mod.harden_normals = True
    obj.modifiers.new("Smooth normals", "WEIGHTED_NORMAL")
    return obj


def cylinder(name, parent, loc, r, depth, paint, edge):
    bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=r, depth=depth)
    return bevel(finish(name, parent, loc, paint), edge)


def box(name, parent, loc, size, paint, edge):
    bpy.ops.mesh.primitive_cube_add(size=1)
    obj = finish(name, parent, loc, paint)
    for v in obj.data.vertices:
        v.co = [a * b for a, b in zip(v.co, size)]
    return bevel(obj, edge)


def line(name, parent, points, width, paint):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth, curve.bevel_resolution = width, 3
    curve.use_fill_caps = True
    spline = curve.splines.new("BEZIER")
    spline.bezier_points.add(len(points) - 1)
    for b, coord in zip(spline.bezier_points, points):
        b.co = coord
        b.handle_left_type = b.handle_right_type = "AUTO"
    curve.materials.append(paint)
    return node(name, parent, data=curve)


def pose(obj, f, loc=None, angles=None, scale=None):
    for prop, val in [("location", loc), ("rotation_euler", angles), ("scale", scale)]:
        if val is not None:
            setattr(obj, prop, val)
            obj.keyframe_insert(data_path=prop, frame=f)


def stage():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    s.name = "Mimi"
    s.render.engine = "CYCLES"
    s.cycles.samples = 32
    s.cycles.use_denoising = True
    s.cycles.max_bounces = 4
    s.cycles.use_adaptive_sampling = False
    s.cycles.use_animated_seed = False
    s.render.film_transparent = True
    s.render.use_persistent_data = True
    s.render.fps = FPS
    s.render.resolution_x = s.render.resolution_y = 192
    s.render.resolution_percentage = 100
    s.render.image_settings.file_format = "PNG"
    s.render.image_settings.color_mode = "RGBA"
    s.view_settings.view_transform = "AgX"
    s.view_settings.look = "AgX - Medium High Contrast"
    s.world = bpy.data.worlds.new("Studio fill")
    s.world.color = (0.44, 0.475, 0.55)
    camera = node("Portrait", loc=(0, -235, 88), data=bpy.data.cameras.new("Desktop"))
    camera.rotation_euler = (
        (Vector((0, 0, 44.5)) - camera.location).to_track_quat("-Z", "Y").to_euler()
    )
    camera.data.type = "ORTHO"
    camera.data.ortho_scale, camera.data.clip_end = 104, 450
    s.camera = camera
    for name, pos, power, size, rgb in [
        ("Big softbox", (-75, -100, 145), 252000, 95, (1, 0.895, 0.8)),
        ("Card", (65, -105, 70), 119000, 88, (0.76, 0.9, 1)),
        ("Rim", (45, 59, 122), 285000, 65, (1, 0.88, 0.66)),
        ("Low bounce", (-62, 18, 54), 74000, 62, (0.65, 0.9, 1)),
    ]:
        light = node(name, loc=pos, data=bpy.data.lights.new(name, "AREA"))
        light.rotation_euler = (
            (Vector((0, 0, 48)) - light.location).to_track_quat("-Z", "Y").to_euler()
        )
        light.data.energy, light.data.shape = power, "DISK"
        light.data.size, light.data.color = size, rgb
    return s


def mortarboard(head):
    twill = material("Midnight twill", "151A2C", 0.75, velvet=0.02)
    trim = material("Silk grosgrain", "30354D", 0.42)
    board = node("Graduation cap", head, (0, 1, 13))
    board.rotation_euler = (radians(2), radians(3), radians(-3))
    crown = cylinder("Crown", board, (0, 0, 2.8), 18.7, 10.1, twill, 1.24)
    crown.scale.y = 0.94
    cylinder("Ribbon", board, (0, 0, 1.6), 18.85, 1.45, trim, 0.48).scale.y = 0.94
    top = box("Mortarboard", board, (0, 0, 8.53), (46.8, 46.8, 2.2), twill, 0.81)
    top.rotation_euler.z = pi / 4
    oval("Cap button", board, (0, 0, 9.65), (2, 2, 1.14), gold)
    line(
        "Cord",
        board,
        [(0, 0, 9.75), (12, -6.5, 9.93), (24, -10.1, 9.3), (25, -10.3, 7.9)],
        0.52,
        gold,
    )
    swing = node("Tassel hinge", board, (25, -10.3, 8))
    line("Braid", swing, [(0, 0, 0), (0.1, 0, -5), (0, 0, -9.1)], 0.49, gold)
    oval("Knot", swing, (0, 0, -9.2), (1.29, 1.29, 1.4), gold)
    for n in range(10):
        a = n * TAU / 10
        line(
            "Silk fringe",
            swing,
            [
                (0.52 * cos(a), 0.52 * sin(a), -10),
                (1.16 * cos(a), 1.16 * sin(a), -14),
                (2 * cos(a), 2 * sin(a), -18.5 + 0.29 * cos(a * 3)),
            ],
            0.64,
            gold,
        )
    cylinder("Binding", swing, (0, 0, -11.2), 1.52, 1.25, teal, 0.3)
    return swing


def puppy_face(head):
    iris = material("Chestnut", "563123", 0.32)
    eye = material("Onyx", "120E18", 0.18)
    glint = material("Eye lights", "FFFBF4", 0.2, glow=0.65)
    pink = material("Rosy pink", "FA7580", 0.45)
    smile = material("Smile", "4C2530", 0.65)
    oval("Cotton", head, (0, 0, 0), (24.3, 19.65, 21), fur, taper=-0.08)
    ears, eyes, lids = [], [], []
    for side in (-1, 1):
        ear = node("Ear", head, (side * 18.6, -0.2, 7.4))
        ears.append(ear)
        oval("Silky ear", ear, (side * 3.9, 0, -10.4), (8.6, 11.6, 15.1), ear_fur, 9 * side, -0.12)
        for dx, y, z, tilt, r in [
            (1.3, -6.8, -13.1, -6, 5),
            (4.8, -5, -12.8, -9, 5.2),
            (8.4, -1.6, -12, -17, 4.1),
        ]:
            oval("Ear curl", ear, (side * dx, y, z), (r, 5, 11.5), ear_fur, tilt * side, 0.16)
        oval("Cheek", head, (side * 13, -9.2, -6.5), (9.5, 7.35, 10), fur, side * 18)
        oval("Cheek tuft", head, (side * 17, -8.7, -7.5), (5.95, 4.8, 7.9), fur, -side * 26, 0.21)
        oval("Fringe", head, (side * 9.9, -12.7, 10.77), (7.38, 3.8, 3.64), fur, -side * 24, 0.14)
        socket = node("Blink", head, (side * 9.67, -17.8, 1.33))
        socket.rotation_euler.z = side * 0.32
        eyes.append(socket)
        oval("Iris", socket, (0, 0, 0), (4.1, 2.43, 4.65), iris)
        oval("Pupil", socket, (-side * 0.2, -0.8, 0.48), (3.66, 2.14, 3.84), eye)
        oval("Window", socket, (-1, -2.77, 1.84), (1.02, 0.44, 1.06), glint)
        oval("Pinpoint", socket, (1.62, -2.71, -0.36), (0.45, 0.32, 0.45), glint)
        lid = node("Lid", head, (side * 9.67, -18.22, 1.35))
        lid.rotation_euler.z = side * 0.45
        line("Sleeping", lid, [(-3.73, 0.21, 0.5), (0, -0.67, -0.82), (3.73, 0.21, 0.5)], 0.59, ink)
        lids.append(lid)
    mouth = oval("Mouth", head, (0, -21.15, -9.47), (4.39, 2.35, 3.66), smile)
    tongue = node("Tongue", head, (0, -23.13, -9.84))
    oval("Tongue tip", tongue, (0, 0, -1.66), (2.96, 1.22, 3.35), pink)
    line("Crease", tongue, [(0, -1.15, -0.41), (0, -1.21, -2.41)], 0.16, smile)
    for side in (-1, 1):
        oval("Muzzle", head, (side * 4.85, -18.8, -5.66), (6.91, 5.97, 5.79), fur, 15 * side)
    oval("Nose", head, (0, -24.21, -3.1), (4.55, 3.18, 3.45), ink, taper=0.28)
    return ears, eyes, lids, tongue, mouth


def body_rig(root):
    body = node("Chest", root, (0, 0, 24.5))
    oval("Body", body, (0, 1, -1), (18.6, 15, 21.3), fur, taper=-0.17)
    oval("Bib", body, (0, -8, 0.1), (14.5, 9.73, 16.8), fur)
    oval("Collar", body, (0, -0.2, 10.1), (17.65, 16.97, 5.70), teal)
    tag = node("Paw charm", body, (0, -18.4, 6.26))
    oval("Enamel", tag, (0, 0, 0), (3.99, 1.21, 4.23), gold)
    oval("Pad", tag, (0, -1.14, -0.74), (1.7, 0.39, 1.43), teal)
    for i in [-1, 0, 1]:
        oval("Toe", tag, (i * 1.52, -1.13, 1.76 - 0.62 * abs(i)), (0.61, 0.32, 0.76), teal, 17 * i)
    paws = []
    for side in (-1, 1):
        oval("Haunch", root, (side * 14.77, 3.4, 12.35), (9.74, 12.54, 11.84), fur, -8 * side)
        oval("Hind paw", root, (side * 18.6, -2.6, 5.25), (7.02, 10.65, 5.2), fur)
        leg = node("Front leg", root, (side * 9.78, -10.02, 23.64))
        oval("Foreleg", leg, (0, -0.4, -8.67), (7.15, 6.58, 12.78), fur, side * 4)
        paw = node("Paw", leg, (0, -4.54, -18.12))
        oval("Foot", paw, (0, 0, 0.48), (8.12, 9.72, 6.11), fur)
        for i in (-1, 0, 1):
            oval("Toe", paw, (3.65 * i, -6.31 + abs(i), -0.74), (3.92, 4.68, 4.32), fur)
        paws.append((leg, paw))
    tail = node("Wag", root, (-14, 9, 12))
    oval("Tail", tail, (-10, 0, 5), (11.8, 5.9, 6.96), fur, 21)
    oval("Plume", tail, (-18, 0, 11.44), (6.42, 6.01, 11.42), fur, -27, -0.12)
    oval("Tail curl", tail, (-18.7, 0, 17.41), (5.66, 5.96, 7.77), fur, 22)
    oval("Tip", tail, (-15.55, 0.28, 20.24), (5.01, 5.16, 5.03), fur, 20)
    return body, tag, paws, tail


def reading():
    paper = material("Ivory paper", "FFF2D6")
    book = node("Open book", loc=(0, -26, 11))
    book.rotation_euler.x = radians(28)
    for side in [-1, 1]:
        half = node("Cover", book)
        half.rotation_euler.y = radians(-13 * side)
        box("Binding", half, (side * 12.7, 0, 0), (25.8, 23, 1.5), teal, 0.57)
        box("Paper", half, (side * 12.3, 0, 2), (24.47, 21, 3), paper, 0.45)
        for j in range(4):
            box(
                "Type",
                half,
                (side * 11.9, 6 - 4 * j, 3.55),
                (15 if j != 3 else 10, 0.78, 0.12),
                teal,
                0.04,
            )
    box("Bookmark", book, (-8, -8, 5.68), (2.34, 11, 0.38), gold, 0.15).rotation_euler.y = radians(
        13
    )
    turn = node("Page turn", book, (0, 0, 3.78))
    box("Leaf", turn, (11.56, 0, 0), (23, 20.45, 0.29), paper, 0.12)
    for j in range(4):
        for z in (-0.165, 0.165):
            box("Ink", turn, (11.9, 6 - 4 * j, z), (15 if j != 3 else 10, 0.78, 0.1), teal, 0.04)
    return book, turn


def ease(x, a, b):
    u = min(1, max(0, (x - a) / (b - a)))
    return u * u * (3 - 2 * u)


def pulse(x, a, b, c):
    return ease(x, a, b) * (1 - ease(x, b, c))


def animate(scene):
    root = node("Mimi")
    body, tag, paws, tail = body_rig(root)
    head = node("Head", root)
    ears, eyes, lids, tongue, mouth = puppy_face(head)
    tassel = mortarboard(head)
    book, turn = reading()
    start = 1
    for action, count in MOTIONS.items():
        scene.timeline_markers.new(action, frame=start)
        for index in range(count):
            frame = start + index
            u = index / (count if action != "wake" else count - 1)
            t = u * TAU
            breath = sin(t)
            roll, nod, gaze = 0, 0, 0
            lift = crouch = ear_flick = wag = 0
            eyes_closed = 0
            swing, droop, tail_drop = 0, 0, 0
            tongue_size = 0.85 + 0.10 * breath
            if action == "idle":
                look = pulse(u, 0.14, 0.30, 0.59)
                back = pulse(u, 0.53, 0.70, 0.91)
                roll = 0.18 * look - 0.098 * back
                gaze = -0.28 * look + 0.23 * back
                nod = 0.055 * sin(2 * t)
                wag = 0.18 * sin(4 * t)
                ear_flick = 0.12 * pulse(u, 0.28, 0.34, 0.42)
                eyes_closed = pulse(u, 0.035, 0.077, 0.105) + pulse(u, 0.67, 0.70, 0.73)
                swing = 0.086 * sin(2 * t)
            elif action == "working":
                nod = 0.293 + 0.046 * sin(t * 2)
                gaze = -0.17 * cos(t * 2)
                roll = -0.047 * sin(t)
                eyes_closed = pulse(u, 0.417, 0.46, 0.504)
                wag = 0.092 * sin(2 * t)
                tongue_size = 0
            elif action == "alert":
                roll = 0.255 * cos(t)
                nod = -0.12 - 0.074 * cos(2 * t)
                ear_flick = 0.23 * (0.5 + 0.5 * cos(2 * t))
                wag = 0.24 * sin(4 * t)
                eyes_closed = pulse(u, 0.72, 0.78, 0.84)
                swing = 0.16 * sin(t)
            elif action == "nap":
                droop = 1
                roll, nod = -0.104, 0.061 + 0.014 * breath
                eyes_closed, tongue_size = 1, 0
                tail_drop, wag = -0.56, 0.033 * sin(t)
            elif action == "wake":
                jump = max(0, 1 - ((u - 0.4) / 0.206) ** 2)
                lift = 9.75 * jump
                crouch = 4.1 * pulse(u, 0, 0.145, 0.25) + 4.6 * pulse(u, 0.54, 0.65, 0.78)
                nod = 0.053 * crouch - 0.19 * jump
                roll = -0.103 * pulse(u, 0.68, 0.84, 1)
                ear_flick = 0.65 * pulse(u, 0.32, 0.54, 0.76)
                wag = 0.27 * sin(t * 4)
                swing = 0.36 * sin(t * 2) * sin(t / 2)
                eyes_closed = pulse(u, 0.06, 0.146, 0.24) + pulse(u, 0.55, 0.64, 0.72)
                tongue_size += 0.23 * jump

            # Head and chest settle down onto the front paws for a nap.
            pose(root, frame, (0, 0, lift), (0, 0, -0.052))
            pose(
                body,
                frame,
                (0, 0, 24.5 + 0.52 * breath - 9 * droop - crouch * 0.59),
                (0.17 * droop, 0.012 * breath, 0),
                (1, 1, 1 + 0.018 * breath - 0.19 * droop),
            )
            pose(
                head,
                frame,
                (0, -0.5 - 10 * droop, 56.9 + 0.74 * breath - 30.56 * droop - crouch),
                (nod, roll, gaze),
            )
            pose(tag, frame, angles=(0, 0.10 * sin(2 * t) + 0.014 * lift, 0))
            pose(tail, frame, angles=(0, tail_drop + wag, 0.28 * sin(t * 3) * (1 - droop)))
            pose(tassel, frame, angles=(-nod - 0.14, -roll + swing + 0.055, 0))
            pose(tongue, frame, scale=(1, 1, tongue_size) if tongue_size else (0.001,) * 3)
            pose(mouth, frame, scale=(1, 1, 0.21 if not tongue_size else 1))
            for i, side in enumerate((-1, 1)):
                pose(
                    ears[i],
                    frame,
                    angles=(0.04 * breath, -side * (ear_flick + 0.08 * droop) - 0.25 * roll, 0),
                )
                pose(paws[i][1], frame, angles=(0.8 * droop, 0, 0))
                pose(
                    paws[i][0],
                    frame,
                    loc=(side * (9.78 + 0.78 * droop), -10.02 - 3 * droop, 23.64 - 9.08 * droop),
                    angles=(-0.085 * lift / 10 - 0.84 * droop, -side * 0.021 * lift, 0),
                )
                closed = eyes_closed > 0.83
                pose(
                    eyes[i],
                    frame,
                    scale=(1, 1, max(0.001, 1 - eyes_closed)) if not closed else (0.001,) * 3,
                )
                pose(lids[i], frame, scale=(1, 1, 1) if closed else (0.001,) * 3)
            if index == 0:
                showing = action == "working"
                for prop in ["hide_render", "hide_viewport"]:
                    for obj in [book, *book.children_recursive]:
                        setattr(obj, prop, not showing)
                        obj.keyframe_insert(data_path=prop, frame=frame)
            pose(turn, frame, angles=(0, -0.23 - (pi - 0.46) * ease(u, 0.62, 0.96), 0))
        start += count
    scene.frame_start, scene.frame_end = 1, start - 1
    scene.frame_set(1)


def main():
    global fur, ear_fur, teal, ink, gold
    cli = argparse.ArgumentParser()
    cli.add_argument("output", type=Path)
    cli.add_argument("--test", type=int, nargs="+")
    opts = cli.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    out = opts.output.resolve()
    out.mkdir(exist_ok=True, parents=True)
    s = stage()
    fur = material("Cotton white", "FFFBF4", 0.75, velvet=0.2)
    ear_fur = material("Warm ivory", "EFDFCB", 0.72, velvet=0.24)
    teal = material("Teal", "00867D", 0.42)
    ink = material("Charcoal", "181623", 0.32)
    gold = material("Honey gold", "FFB632", 0.36, metal=0.39)
    animate(s)
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            space = area.spaces.active
            space.region_3d.view_perspective = "CAMERA"
            space.shading.color_type = "MATERIAL"
            space.overlay.show_overlays = False
    s.render.filepath = "//frames/"
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(out / "Mimi.blend"), compress=True)
    if opts.test:
        s.render.resolution_percentage = 200
        for f in opts.test:
            s.frame_set(f)
            s.render.filepath = str(out / f"test-{f}.png")
            bpy.ops.render.render(write_still=True)
    else:
        s.render.filepath = str(out / "frames") + "/"
        bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    main()
