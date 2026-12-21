"""Mimi, an articulated desktop companion. Run from Blender 5 in background mode.

One self-contained file builds the character, materials, lights, camera and the
animation library. Every action is baked on the same timeline for editing in Blender.
"""

import argparse
import sys
from array import array
from math import cos, exp, pi, radians, sin
from pathlib import Path
from random import Random

import bpy
from mathutils import Vector

MOTIONS = {
    "idle": 64,
    "working": 48,
    "alert": 32,
    "nap": 48,
    "wake": 32,
    "thinking": 64,
    "wink": 32,
    "tired": 32,
    "happy": 32,
    "love": 32,
    "tongue": 32,
    "groom": 64,
    "yawn": 64,
    "sniff": 48,
    "happyHop": 64,
    "scratch": 32,
    "sleep": 16,
    "awaken": 24,
    "rise": 32,
    "angry": 48,
    "sad": 48,
    "puzzled": 48,
    # Connect the forward-facing rest pose to each sustained posture.
    "settle": 24,
    "drowse": 16,
    "openBook": 16,
    "perk": 8,
    "typing": 80,
    "notes": 80,
    "inspect": 80,
    "stretch": 64,
    "wave": 56,
    "shakeOff": 48,
    "firefly": 80,
    "breathe": 80,
    # Preserve the short dream take and every existing Blender marker.
    "slumber": 64,
}
TAU = 2 * pi
FPS = 16
# Keep the eyes, eyelids and opening in the coat aligned as the face is edited.
EYE_SCALE = 0.85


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
    s.cycles.samples = 22
    s.cycles.use_denoising = True
    s.cycles.max_bounces = 3
    # Trace through all five overlapping shadow layers without stochastic cutoffs.
    s.cycles.min_transparent_bounces = 5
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
    s.view_settings.exposure = 0.94
    s.world = bpy.data.worlds.new("Studio fill")
    s.world.color = (0.078, 0.092, 0.119)
    camera = node("Portrait", loc=(0, -235, 44.5), data=bpy.data.cameras.new("Desktop"))
    camera.rotation_euler = (
        (Vector((0, 0, 44.5)) - camera.location).to_track_quat("-Z", "Y").to_euler()
    )
    camera.data.type = "ORTHO"
    camera.data.ortho_scale, camera.data.clip_end = 101, 450
    s.camera = camera
    for name, pos, power, size, rgb in [
        ("Big softbox", (102, -75, 156), 638000, 82, (1, 0.895, 0.8)),
        ("Card", (-48, -111, 65), 38400, 94, (0.76, 0.9, 1)),
        ("Rim", (-63, 54, 100), 182000, 68, (1, 0.88, 0.66)),
        ("Low bounce", (72, -3, 29), 16700, 72, (0.65, 0.9, 1)),
    ]:
        light = node(name, loc=pos, data=bpy.data.lights.new(name, "AREA"))
        light.rotation_euler = (
            (Vector((0, 0, 48)) - light.location).to_track_quat("-Z", "Y").to_euler()
        )
        light.data.energy, light.data.shape = power, "DISK"
        light.data.size, light.data.color = size, rgb
    return s


def ground_shadow(name, x, z, width, depth, strength):
    """Feathered, alpha-only shadow for an orthographic desktop view.

    A horizontal floor would be edge-on to this camera. Each footprint is
    projected onto the film plane behind Mimi. It only affects camera rays,
    so the coat and paw shadows from the studio lights stay independent.
    """
    bpy.ops.mesh.primitive_plane_add(size=2, location=(x, 35, z), rotation=(pi / 2, 0, 0))
    plane = bpy.context.object
    plane.name = name
    plane.scale = (width, depth, 1)
    plane.display_type = "WIRE"
    plane.visible_shadow = plane.visible_diffuse = plane.visible_glossy = False
    plane.visible_transmission = plane.visible_volume_scatter = False
    mat = bpy.data.materials.new(name)
    if not mat.node_tree:
        mat.use_nodes = True
    plane.data.materials.append(mat)
    tree = mat.node_tree
    tree.nodes.clear()
    tex = tree.nodes.new("ShaderNodeTexCoord")
    radius = tree.nodes.new("ShaderNodeVectorMath")
    radius.operation = "DISTANCE"
    radius.inputs[1].default_value = (0.5, 0.5, 0)
    fade = tree.nodes.new("ShaderNodeMapRange")
    fade.interpolation_type = "SMOOTHSTEP"
    fade.inputs["From Max"].default_value = 0.5
    fade.inputs["To Min"].default_value = 1 - strength
    fade.inputs["To Max"].default_value = 1
    glass = tree.nodes.new("ShaderNodeBsdfTransparent")
    out = tree.nodes.new("ShaderNodeOutputMaterial")
    for i, n in enumerate((tex, radius, fade, glass, out)):
        n.location = (235 * (i - 4), 0)
    tree.links.new(tex.outputs["UV"], radius.inputs[0])
    tree.links.new(radius.outputs["Value"], fade.inputs[0])
    tree.links.new(fade.outputs[0], glass.inputs[0])
    tree.links.new(glass.outputs[0], out.inputs[0])
    return plane, fade.inputs["To Min"], strength, width, depth


def shadow_rig():
    # A broad cast shadow falls opposite the softbox. Closer to the floor
    # each paw has a darker, narrower contact shadow.
    shadows = [ground_shadow("Cast shadow", -4, 1.65, 45, 7.3, 0.235)]
    for side in (-1, 1):
        shadows.append(ground_shadow("Hind paw shadow", 20 * side, 2.45, 16, 3.86, 0.29))
        shadows.append(ground_shadow("Front paw shadow", 9.7 * side, 0.46, 16.3, 3.40, 0.43))
    # Depth separation keeps overlapping transparent footprints from z-fighting.
    for i, (plane, *_) in enumerate(shadows):
        plane.location.y += i
    return shadows


def pose_shadows(shadows, frame, lift, droop):
    airborne = lift / 4.33
    for i, (plane, transmission, strength, width, depth) in enumerate(shadows):
        # The penumbra widens as the paws lift and contracts on landing.
        front = i in (2, 4)
        width_factor = 1 + (0.06 if not i else 0.21) * airborne + 0.04 * droop
        height_factor = 1 + (0.07 if not i else 0.58) * airborne + (0.1 if front else 0) * droop
        pose(plane, frame, scale=(width * width_factor, depth * height_factor, 1))
        transmission.default_value = 1 - strength * (1 - (0.26 if not i else 0.87) * airborne)
        transmission.keyframe_insert(data_path="default_value", frame=frame)


def coat_material(label, base, tip, variation=0.2):
    """Satin highlights on the fibers, warmer colour at their roots."""
    m = material(label, base, 0.68)
    nt = m.node_tree
    info = nt.nodes.new("ShaderNodeHairInfo")
    info.location = (-820, 380)
    comb = nt.nodes.new("ShaderNodeMixRGB")
    comb.location = (-600, 350)
    comb.inputs[1].default_value = color(base)
    comb.inputs[2].default_value = color(tip)
    nt.links.new(info.outputs["Intercept"], comb.inputs[0])
    shade = nt.nodes.new("ShaderNodeMixRGB")
    shade.location = (-380, 350)
    shade.blend_type = "MULTIPLY"
    shade.inputs[2].default_value = (1 - variation,) * 3 + (1,)
    nt.links.new(info.outputs["Random"], shade.inputs[0])
    nt.links.new(comb.outputs[0], shade.inputs[1])
    shader = nt.nodes.get("Principled BSDF")
    nt.links.new(shade.outputs[0], shader.inputs["Base Color"])
    shader.inputs["Specular IOR Level"].default_value = 0.115
    if label in ("Ivory silk", "Chin", "Cotton"):
        nt.links.new(shade.outputs[0], shader.inputs["Emission Color"])
        shader.inputs["Emission Strength"].default_value = {
            "Ivory silk": 0.028,
            "Chin": 0.096,
            "Cotton": 0.018,
        }[label]
    return m


def cubic(a, b, c, d, t):
    return b + 0.5 * t * ((c - a) + t * ((2 * a - 5 * b + 4 * c - d) + t * ((d - a) + 3 * (b - c))))


def interp(points, v):
    p = min(0.999999, max(0, v)) * (len(points) - 1)
    i = int(p)
    return cubic(
        points[max(0, i - 1)], points[i], points[i + 1], points[min(i + 2, len(points) - 1)], p - i
    )


def loft(name, parent, sections, paint, steps=48):
    """Soft closed volumes through rings defined by z, x, y, width and depth radii."""
    verts, faces = [], []
    rings = (len(sections) - 1) * 4 + 1
    sections = [Vector(row[:3]) for row in sections], [Vector(row[3:]) for row in sections]
    for i in range(rings):
        z, x, y = interp(sections[0], i / (rings - 1))
        w, d = interp(sections[1], i / (rings - 1))
        for j in range(steps):
            a = TAU * j / steps
            verts.append((x + max(0.015, w) * cos(a), y + max(0.015, d) * sin(a), z))
            if i:
                a = (i - 1) * steps + j
                b = (i - 1) * steps + (j + 1) % steps
                faces.append((a, b, b + steps, a + steps))
    faces.append(tuple(reversed(range(steps))))
    faces.append(tuple(range((rings - 1) * steps, rings * steps)))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.materials.append(paint)
    for p in mesh.polygons:
        p.use_smooth = True
    return node(name, parent, data=mesh)


def fibers(name, parent, paint, locks):
    """A single editable Curves object per coat region. Radius tapers to each tip."""
    data = bpy.data.hair_curves.new(name)
    data.add_curves([len(points) for points, r in locks])
    vertices, radii = array("f"), array("f")
    for points, r in locks:
        for i, point in enumerate(points):
            vertices.extend(point)
            radii.append(r * (1 - 0.94 * (i / (len(points) - 1)) ** 2.25))
    data.attributes["position"].data.foreach_set("vector", vertices)
    data.attributes.new("radius", "FLOAT", "POINT").data.foreach_set("value", radii)
    data.materials.append(paint)
    return node(name, parent, data=data)


def comb(
    name, parent, paint, side, guides, count, radius=0.083, wave=0.18, scatter=0.32, tips=0.055
):
    """Groom locks with interpolated flow, independent flyaways and soft ends.

    Face guides use Classic Mimi's 500px portrait landmarks. Each control
    specifies distance from the midline, image height, and depth toward camera.
    """
    guides = [
        [Vector((side * x / 5, -depth, (214 - y) / 5)) for x, y, depth in row] for row in guides
    ]
    locks = []
    for i in range(count):
        u = (i + rng.random()) / count
        rails = [interp(row, u) for row in zip(*guides)]
        length = rng.uniform(1 - tips, 1 + tips)
        curl = wave * (rng.random() + 0.52)
        phase = 6.28 * rng.random()
        clump = sin(43 * u + cos(97 * u))
        fly = 2.3 if i % 29 == 0 else 1
        dx, dy, dz = [rng.gauss(0, scatter) * fly for _ in range(3)]
        points = []
        for j in range(10):
            t = j / 9
            p = interp(rails, min(0.99999, t * length))
            if t * length > 1:
                p += (rails[-1] - rails[-2]) * ((t * length - 1) * (len(rails) - 1))
            p.x += dx + 0.20 * clump * sin(4 * t) + curl * sin(phase + 6 * t)
            p.y += dy + 0.19 * clump + curl * cos(phase + 7 * t)
            p.z += dz + 0.13 * sin(63 * u + 4 * t)
            if name == "Breast":
                p.y += max(0, (p.z + 17) * 0.38) + 2.2 * (max(0, t - 0.65) / 0.35) ** 2
                p.x += side * (
                    (0.85 * sin(t * 3.43 + u * 2.3) + 0.67 * sin(t * 2.67 + u * 11)) * sin(u * pi)
                    - 0.68 * (1 - u)
                )
            if name in ("Paw feathers", "Leg feathers"):
                p.x += side * 1.05 * (1 - u) ** 3
                p.y += 2.6 * (1 - u) ** 6
            if name == "Paw feathers":
                p.x += side * (u - 0.5) * t
                p.y -= 0.53 * sin(pi * t)
            if name in ("Brow", "Parting", "Tear shading", "Moustache"):
                # Comb hair away from the lid so blinks read clearly at 110 px.
                ratio = ((p.x * side - 6.61) / (3.17 * EYE_SCALE)) ** 2 + (
                    (p.z - 8.72) / (3.47 * EYE_SCALE)
                ) ** 2
                p.y += max(0, 1.22 - ratio) * 3.12
            if name == "Brow":
                p.y += min(3.6, max(0, p.z - 10.16) * 0.65)
                p.y += max(0, p.z - 11.9) * 0.54
            points.append(p)
        locks.append((points, radius * rng.uniform(0.56, 1.18) / fly**0.53))
    return fibers(name, parent, paint, locks)


def mortarboard(head):
    cloth = material("Black felt", "151514", 0.8)
    satin = material("Ribbon", "1B1B1D", 0.38)
    thread = material("Silk", "101012", 0.63)
    for m in (cloth, thread):
        m.node_tree.nodes.get("Principled BSDF").inputs["Specular IOR Level"].default_value = 0.055
    # The diamond in Classic is the underside. Its front corner is above the eyes.
    board = node("Graduation cap", head, (0, 0.6, 24.7))
    square = box("Board", board, (0, 0, 0), (46.55, 46.55, 0.86), cloth, 0.32)
    square.rotation_euler = (radians(-20.4), 0, pi / 4)
    square.rotation_mode = "ZXY"
    for name, bottom, height, rad, mat in [
        ("Cloth crown", 14.4, 11.4, 16.67, cloth),
        ("Bound edge", 13.65, 2.73, 17.41, satin),
    ]:
        verts, faces = [], []
        n = 144
        for z, r in [
            (bottom, rad - 0.31),
            (bottom + 0.30, rad),
            (bottom + height - 0.28, rad - 0.48),
            (bottom + height, rad - 0.74),
        ]:
            for i in range(n):
                a = i * TAU / n
                lowered = 1.97 * max(0, -sin(a)) ** 4 * exp(-abs(cos(a)) * 4)
                y = r * sin(a) * 1.055
                top = 24.54 - y * 0.364
                h = top - (bottom + height - z) if height > 6 and z > 21 else z - lowered
                verts.append((r * cos(a), y, h))
        for row in range(3):
            for i in range(n):
                a = row * n + i
                b = row * n + (i + 1) % n
                faces.append((a, b, b + n, a + n))
        faces.append(tuple(reversed(range(n))))
        faces.append(tuple(range(n * 3, n * 4)))
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(verts, [], faces)
        mesh.materials.append(mat)
        for p in mesh.polygons:
            p.use_smooth = True
        node(name, head, data=mesh)
    line(
        "Front seam",
        head,
        [(0, -18.41, 11.81), (0, -17.62, 15.92), (0, -17.12, 25.03)],
        0.155,
        thread,
    )
    hinge = node("Tassel hinge", head, (21.7, -10.07, 28.8))
    line("Cord", hinge, [(0, 0, 0), (0.07, 0, -3), (0, 0, -6.2)], 0.33, thread)
    oval("Knot", hinge, (0, 0, -6.65), (1.05, 1.05, 1.47), thread)
    cylinder("Wrap", hinge, (0, 0, -8.19), 1.27, 1.26, satin, 0.26)
    loft(
        "Fringe",
        hinge,
        [
            (-28.5, 0, 0, 2.8, 2.2),
            (-24, 0, 0, 2.59, 2.0),
            (-12, 0, 0, 2.11, 1.95),
            (-8.68, 0, 0, 1.06, 1.04),
        ],
        thread,
    )
    fringe = []
    for i in range(174):
        a = i * TAU / 174
        r = rng.uniform(2.84, 3.54)
        fringe.append(
            (
                [
                    (r * t * cos(a), r * t * sin(a), z)
                    for t, z in [
                        (0.32, -8.4),
                        (0.73, -13.1),
                        (0.82, -21),
                        (1, rng.uniform(-29.25, -28.3)),
                    ]
                ],
                rng.uniform(0.082, 0.137),
            )
        )
    fibers("Tassel threads", hinge, thread, fringe)
    return hinge


def puppy_face(head):
    iris = material("Warm brown", "38221B", 0.32)
    eye = material("Pupil", "0A0807", 0.18)
    glint = material("Small catchlight", "FFFAEE", 0.18, glow=0.64)
    tear = material("Eye contour", "674837", 0.87)
    leather = material("Nose leather", "151414", 0.41)
    depth = material("Nostril", "040303", 0.93)
    loft(
        "Skull",
        head,
        [
            (-14.6, 0, -2, 2, 2),
            (-12, 0, -2, 11.9, 12.9),
            (-6, 0, -0.8, 16.9, 16.25),
            (2, 0, 0, 16.9, 16.9),
            (9.2, 0, 0, 15.2, 15.33),
            (15.3, 0, 0, 14.4, 14.8),
            (19, 0, 0, 9, 10),
            (21, 0, 0, 3, 3),
        ],
        fur,
    )
    oval("Jaw", head, (0, -13, -10.65), (10.45, 7.56, 6.53), fur)
    oval("Nasal bridge", head, (0, -15.0, 2.52), (5, 5.67, 6.08), fur)
    line(
        "Lip",
        head,
        [
            (-3.2, -23.84, -4.38),
            (-1.65, -23.96, -4.22),
            (0, -23.92, -4.02),
            (1.65, -23.96, -4.22),
            (3.2, -23.84, -4.38),
        ],
        0.29,
        ink,
    )
    line("Philtrum", head, [(0, -24.4, -1.62), (0, -24.02, -2.86), (0, -23.92, -4.02)], 0.23, ink)
    oval("Lower lip", head, (0, -23.66, -4.31), (2.43, 0.32, 0.58), leather)
    oval("Nose", head, (0, -23.95, 0.13), (3.32, 2.75, 2.48), leather, taper=0.24)
    ears, eyes, lids = [], [], []
    for s in (-1, 1):
        oval("Nostril", head, (1.89 * s, -26.18, -0.21), (0.79, 0.58, 0.67), depth, s * 24)
        line(
            "Nose wing",
            head,
            [(1.6 * s, -26.54, -0.54), (2.34 * s, -25.99, -0.75), (3.03 * s, -25.22, -0.13)],
            0.16,
            depth,
        )
        oval("Cheek", head, (s * 8.7, -9, -3.88), (8.58, 8.31, 9.98), fur, ry=-13 * s)
        oval("Whisker pad", head, (s * 5.47, -17.2, -2.38), (6.13, 5.08, 6.82), fur, ry=-27 * s)
        ear = node("Ear hinge", head, (15.5 * s, 0, 11.3))
        ears.append(ear)
        base = node("Ear", ear, (-15.5 * s, 0, -11.3))
        loft(
            "Drop ear",
            base,
            [
                (-9.45, 19.1 * s, -0.6, 2.3, 2.5),
                (-8.14, 20 * s, -0.5, 5.44, 6.73),
                (-4, 20.2 * s, -0.6, 6, 8.4),
                (2, 19.2 * s, -0.35, 5.72, 8.45),
                (9, 16.95 * s, -0.16, 4.46, 7.1),
                (14.6, 13.4 * s, 0, 2.2, 3.8),
            ],
            ear_fur,
        )
        comb(
            "Ear coat",
            base,
            silk,
            s,
            [
                [(55, 143, 8), (63, 169, 10), (63, 209, 11), (64, 242, 11), (76, 267, 10)],
                [(61, 143, 9), (72, 171, 11), (77, 211, 12), (76, 247, 11), (83, 266, 10)],
                [(67, 143, 9), (85, 169, 11), (93, 211, 10), (94, 245, 10), (102, 259, 9)],
                [(72, 146, 6), (96, 164, 9.8), (111, 204, 9.43), (115, 241, 8.2), (118, 254, 5.8)],
                [(76, 147, 4), (102, 160, 6.7), (120, 200, 7.2), (127, 234, 5.3), (131, 248, 3)],
                [(76, 147, 1), (99, 165, 2), (121, 198, 2.3), (131, 228, 2), (126, 244, 1)],
            ],
            1930,
            0.104,
            0.255,
            0.42,
            0.03,
        )
        oval(
            "Socket",
            head,
            (s * 6.66, -15.13, 8.48),
            (3.28 * EYE_SCALE, 1.95, 3.12 * EYE_SCALE),
            tear,
        )
        socket = node("Blink", head, (s * 6.61, -16.71, 8.72))
        eyes.append(socket)
        socket.rotation_euler.z = s * 0.16
        oval("Rim", socket, (0, 0, 0), (2.67, 1.58, 2.66), ink)
        oval("Dark eye", socket, (0, -0.42, 0.03), (2.50, 1.67, 2.51), iris)
        oval("Pupil", socket, (-0.16 * s, -0.79, 0.15), (2.05, 1.54, 2.11), eye)
        oval("Catchlight", socket, (0.49, -2.16, 0.98), (0.283, 0.205, 0.315), glint)
        lid = node("Eyelids", head, (s * 6.61, -16.32, 8.52))
        lids.append(lid)
        oval("Closed eye", lid, (0, 0, 0), (3.02, 1.21, 3.12), ear_fur)
        patch = []
        for i in range(136):
            x = -3.25 + i * 6.5 / 135
            y = rng.uniform(-1.02, -0.88) + 0.035 * x * x
            patch.append(
                (
                    [
                        (x + 0.04 * s, y, rng.uniform(3.3, 4.1)),
                        (x, y - 0.22, 1.24),
                        (x + 0.14 * s, y - 0.37, -0.43),
                        (x + 0.37 * s, y + 0.07, rng.uniform(-3.65, -2.36)),
                    ],
                    0.078,
                )
            )
        fibers("Resting lids", lid, silk, patch)
        lash = line(
            "Lash",
            lid,
            [
                (-2.62, -1.39, 0.19),
                (-1.2, -1.69, -0.48),
                (0, -1.83, -0.72),
                (1.2, -1.69, -0.48),
                (2.62, -1.39, 0.19),
            ],
            0.258,
            ink,
        )
        lash.scale.x = EYE_SCALE
        comb(
            "Tear shading",
            head,
            honey,
            s,
            [
                [
                    (20, 158, 16.1),
                    (19, 168, 16.6),
                    (22, 175, 16.81),
                    (24, 184, 17.4),
                    (29, 193, 17.7),
                ],
                [
                    (25, 159, 16.56),
                    (21, 163, 17),
                    (23, 176, 17.4),
                    (32, 187, 17.4),
                    (46, 199, 17.4),
                ],
                [
                    (34, 156, 16.2),
                    (41, 159, 16.8),
                    (45, 175, 16.54),
                    (51, 188, 16.9),
                    (57, 205, 16.1),
                ],
                [
                    (41, 155, 15.2),
                    (49, 160, 15.75),
                    (50, 176, 16),
                    (55, 187, 16.9),
                    (66, 210, 15.4),
                ],
            ],
            360,
            0.066,
            0.085,
            0.11,
            0.08,
        )
        comb(
            "Brow",
            head,
            silk,
            s,
            [
                [(0, 132, 15.3), (1, 146, 16.59), (5, 160, 17.65), (9, 175, 18.3), (12, 187, 19.1)],
                [
                    (1, 132, 15.6),
                    (6, 143, 17.2),
                    (13, 154, 17.62),
                    (14, 170, 17.63),
                    (22, 185, 18.2),
                ],
                [
                    (5, 130, 15.2),
                    (19, 140, 17.8),
                    (33, 146, 17.66),
                    (42, 156, 17.21),
                    (49, 171, 16.75),
                ],
                [
                    (13, 130, 15.3),
                    (36, 140, 17.1),
                    (53, 161, 16.96),
                    (63, 191, 16.5),
                    (70, 210, 16.2),
                ],
                [
                    (29, 130, 14.6),
                    (51, 146, 16.17),
                    (64, 176, 15.75),
                    (69, 207, 15.21),
                    (79, 242, 12.2),
                ],
                [
                    (48, 134, 11.96),
                    (65, 153, 13.9),
                    (76, 181, 13.2),
                    (80, 215, 12.8),
                    (85, 253, 9.23),
                ],
                [
                    (58, 143, 9.1),
                    (72, 157, 11.43),
                    (82, 187, 10.87),
                    (88, 213, 11),
                    (88, 252, 9.42),
                ],
            ],
            1420,
            0.094,
            0.145,
            0.22,
            0.068,
        )
        comb(
            "Parting",
            head,
            silk,
            s,
            [
                [
                    (0, 154, 16.32),
                    (0, 173, 18.42),
                    (0, 185, 20.35),
                    (1, 195, 22.07),
                    (3, 206, 23.21),
                ],
                [
                    (4, 153, 16.02),
                    (7, 175, 18.4),
                    (11, 184, 20.56),
                    (14, 195, 21.82),
                    (17, 202, 22.79),
                ],
                [
                    (9, 166, 17.82),
                    (13, 175, 18.73),
                    (17, 184, 19.88),
                    (21, 192, 21.88),
                    (26, 201, 22.1),
                ],
            ],
            354,
            0.071,
            0.11,
            0.19,
            0.05,
        )
        comb(
            "Beard",
            head,
            cream,
            s,
            [
                [(0, 233, 20.23), (1, 249, 21.5), (3, 267, 21.23), (2, 283, 20.46), (3, 296, 18)],
                [(4, 231, 20.18), (9, 246, 21.97), (12, 263, 22), (11, 281, 21.17), (10, 296, 18)],
                [
                    (13, 234, 20.49),
                    (19, 246, 22.71),
                    (26, 265, 22.31),
                    (25, 286, 20.36),
                    (22, 298, 17.5),
                ],
                [
                    (27, 229, 19.6),
                    (35, 248, 21.86),
                    (40, 266, 21.7),
                    (43, 283, 19.4),
                    (34, 296, 16),
                ],
                [
                    (35, 224, 18.3),
                    (43, 247, 19.25),
                    (53, 267, 18.44),
                    (54, 280, 16.2),
                    (44, 291, 14.3),
                ],
            ],
            950,
            0.089,
            0.215,
            0.38,
            0.06,
        )
        comb(
            "Inner whiskers",
            head,
            cream,
            s,
            [
                [
                    (1, 212, 22.1),
                    (6, 217, 23.5),
                    (10, 225, 23.8),
                    (12, 239, 23.4),
                    (28, 252, 22.31),
                ],
                [
                    (10, 206, 22.13),
                    (22, 211, 24.34),
                    (28, 223, 24.17),
                    (37, 244, 23.74),
                    (41, 269, 23.03),
                ],
                [
                    (22, 206, 22.16),
                    (31, 213, 23.39),
                    (42, 228, 23.06),
                    (46, 250, 22.35),
                    (44, 278, 20),
                ],
            ],
            572,
            0.079,
            0.13,
            0.24,
            0.085,
        )
        comb(
            "Moustache",
            head,
            silk,
            s,
            [
                [
                    (1, 195, 21.15),
                    (11, 201, 23.1),
                    (25, 215, 24.27),
                    (32, 232, 24.54),
                    (39, 252, 23.51),
                    (37, 261, 22.46),
                ],
                [
                    (2, 192, 20.74),
                    (21, 196, 23.84),
                    (37, 212, 24.34),
                    (45, 233, 24.04),
                    (47, 259, 22.96),
                    (42, 281, 20),
                ],
                [
                    (4, 188, 20.32),
                    (27, 190, 22.98),
                    (48, 206, 23.18),
                    (58, 236, 23.22),
                    (57, 268, 22.12),
                    (44, 289, 19),
                ],
                [
                    (14, 184, 18.58),
                    (41, 193, 21.17),
                    (60, 216, 21.22),
                    (68, 248, 20.17),
                    (63, 273, 19.32),
                    (51, 289, 16.5),
                ],
                [
                    (27, 185, 17.13),
                    (50, 192, 18.21),
                    (68, 216, 17.4),
                    (75, 245, 16.2),
                    (69, 268, 15.7),
                    (56, 282, 13.56),
                ],
                [
                    (43, 185, 15.57),
                    (62, 201, 15.42),
                    (74, 220, 15.08),
                    (81, 242, 13.93),
                    (77, 259, 12.11),
                    (66, 275, 10.9),
                ],
            ],
            1650,
            0.085,
            0.157,
            0.29,
            0.049,
        )
    return ears, eyes, lids


def body_rig(root):
    body = node("Breathing", root, (0, 0, 24))
    loft(
        "Chest",
        body,
        [
            (-20, 0, 2, 10, 9),
            (-14, 0, 1.3, 18.3, 14.4),
            (-6, 0, 1.2, 20.72, 16.9),
            (5, 0, 1, 21.64, 16.21),
            (11, 0, 1.34, 19.86, 14.7),
            (18, 0, 2, 14.8, 12.3),
            (25, 0, 2, 9, 7),
        ],
        fur,
    )
    chest = node("Chest coat", body, (0, 0.27, 27.2))
    paws = []
    for s in (-1, 1):
        oval(
            "Sitting haunch", root, (s * 16.42, 5.75, 11.56), (7.53, 10.36, 10.12), fur, ry=-13 * s
        )
        oval("Hind paw", root, (s * 20.52, 1.33, 6.99), (6.92, 10.45, 4.27), fur, ry=-16 * s)
        leg = node("Elbow", root)
        loft(
            "Front leg",
            leg,
            [
                (-17, 0, -2, 4.3, 3.8),
                (-14, 0, -1.7, 7.6, 5.63),
                (-8, 0, 0, 8.13, 7.36),
                (2, 0, 0, 8.41, 7.62),
                (8, 0, 1.7, 7.36, 7.26),
                (11, 0, 3.8, 4, 4),
            ],
            fur,
        )
        paw = node("Paw", leg, (0, -3.9, -19.1))
        oval("Foot", paw, (0, 0, 0.77), (8.6, 7.6, 4.4), fur)
        for i in (-1, 0, 1):
            oval("Toe", paw, (3.32 * i, -6.11 + abs(i), -0.97), (3.27, 3.48, 3.09), fur)
        paws.append((leg, paw))
        leg_fur = node("Leg coat", leg, (-9.8 * s, 8.2, 27.6))
        comb(
            "Leg feathers",
            leg_fur,
            cotton,
            s,
            [
                [(8, 346, 10), (3, 373, 11), (6, 402, 13), (6, 429, 14.52), (5, 449, 16)],
                [(19, 334, 14), (17, 374, 14.6), (14, 403, 15), (13, 436, 16.56), (9, 453, 18.23)],
                [
                    (37, 340, 15),
                    (36, 374, 16.75),
                    (36, 402, 17.4),
                    (36, 428, 18.42),
                    (31, 448, 19.36),
                ],
                [
                    (63, 343, 15),
                    (57, 373, 17.7),
                    (63, 403, 17.73),
                    (62, 431, 18.9),
                    (61, 454, 20.34),
                ],
                [
                    (86, 340, 10),
                    (83, 374, 13.2),
                    (87, 397, 13.64),
                    (85, 423, 14.53),
                    (93, 450, 15.2),
                ],
                [
                    (103, 347, 5),
                    (100, 378, 8.5),
                    (96, 406, 9.2),
                    (98, 428, 10.72),
                    (100, 448, 10.99),
                ],
            ],
            1350,
            0.122,
            0.33,
            0.41,
            0.109,
        )
        sock = node("Paw coat", paw, (-9.8 * s, 12.1, 46.7))
        comb(
            "Paw feathers",
            sock,
            cotton,
            s,
            [
                [(5, 428, 15), (4, 449, 16), (2, 462, 16)],
                [(21, 431, 15.7), (14, 450, 20.42), (9, 463, 20.4)],
                [(38, 437, 16.9), (32, 449, 22.58), (27, 466, 22.05)],
                [(59, 436, 16.4), (55, 452, 23), (58, 467, 22.36)],
                [(76, 437, 16.41), (82, 454, 21.32), (85, 464, 19.52)],
                [(93, 425, 12), (97, 448, 14), (99, 459, 13)],
            ],
            731,
            0.094,
            0.27,
            0.30,
            0.055,
        )
        comb(
            "Breast",
            chest,
            cotton,
            s,
            [
                [(0, 259, 10), (1, 299, 14.97), (3, 339, 17.74), (3, 374, 18.27), (1, 399, 17.76)],
                [
                    (9, 260, 11),
                    (18, 302, 16.89),
                    (21, 341, 18.38),
                    (23, 380, 18.74),
                    (22, 402, 18.24),
                ],
                [
                    (27, 266, 10),
                    (39, 308, 16.7),
                    (48, 345, 17.6),
                    (47, 379, 17.88),
                    (48, 401, 17.54),
                ],
                [(53, 260, 11), (70, 295, 15.56), (80, 335, 15.24), (76, 372, 16), (73, 391, 16.4)],
                [
                    (68, 252, 4),
                    (92, 291, 10.18),
                    (98, 320, 10.63),
                    (99, 353, 10.32),
                    (97, 393, 12.32),
                ],
                [
                    (78, 258, 1),
                    (102, 280, 4.1),
                    (108, 319, 2.95),
                    (108, 350, 2.43),
                    (105, 379, 5.1),
                ],
            ],
            2420,
            0.118,
            0.45,
            0.43,
            0.118,
        )
        comb(
            "Hind leg",
            node("Haunch coat", root, (0, 0, 51.2)),
            silk,
            s,
            [
                [(82, 355, 1), (83, 396, 6), (90, 425, 7.82), (91, 444, 8)],
                [(100, 356, 0), (110, 396, 5), (114, 419, 8.23), (117, 441, 8)],
                [(108, 368, -1), (119, 397, 4), (127, 422, 5.31), (134, 437, 4.32)],
                [(109, 373, -1), (129, 398, 1), (136, 420, 1.96), (136, 432, 1)],
            ],
            720,
            0.095,
            0.18,
            0.32,
            0.053,
        )
    # A Coton's plumed tail lies behind her when she sits. It fans out on a hop.
    tail = node("Wag", root, (-13, 10, 8))
    arc = node("Plume", tail, (13, -10, 43.2))
    comb(
        "Tail",
        arc,
        silk,
        -1,
        [
            [(66, 429, -10), (106, 431, -11), (127, 398, -8), (113, 376, -7), (99, 369, -6)],
            [(66, 432, -10), (110, 432, -10), (136, 404, -7), (129, 375, -6), (108, 347, -6)],
            [(65, 435, -9), (117, 440, -9), (150, 411, -8), (141, 375, -6), (111, 336, -5)],
            [(67, 437, -8), (132, 439, -9), (156, 402, -8), (147, 363, -6), (119, 325, -5)],
        ],
        1280,
        0.12,
        0.37,
        0.38,
        0.07,
    )
    return body, paws, tail


def reading():
    paper = material("Ivory paper", "FFF2D6")
    book = node("Open book", loc=(0, -28, 13.86))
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


def hold(u, start, full, release, end):
    return ease(u, start, full) * (1 - ease(u, release, end))


def heart_charm():
    """A rounded, bevelled heart for the love gesture."""
    curve = bpy.data.curves.new("Heart", "CURVE")
    curve.dimensions = "2D"
    curve.fill_mode = "BOTH"
    curve.bevel_depth, curve.bevel_resolution, curve.extrude = 0.62, 4, 0.43
    spline = curve.splines.new("BEZIER")
    points = [(0, 3.2), (-3.29, 5), (-6.14, 1.39), (0, -5.44), (6.14, 1.39), (3.29, 5)]
    spline.bezier_points.add(len(points) - 1)
    for i, (x, y) in enumerate(points):
        b = spline.bezier_points[i]
        b.co = (x, y, 0)
        b.handle_left_type = b.handle_right_type = "VECTOR" if i in (0, 3) else "AUTO"
    spline.use_cyclic_u = True
    curve.materials.append(material("Rose", "ED5879", 0.32))
    return node("Affection", data=curve)


def scratch_leg(foot):
    # The left hind leg usually hides behind the haunch. Reveal the tapered
    # coat, toes and ankle as she lifts the paw into the fur below her ear.
    hock = node("Hock", foot.parent)
    foot_details = node("Hind toes", foot)
    oval("Raised leg", hock, (0, 0, 0), (4.72, 4.65, 16.9), ear_fur, taper=-0.16)
    for i in (-1, 0, 1):
        oval(
            "Small toe",
            foot_details,
            (i * 3.19, 7.61 - 0.96 * abs(i), 0.36),
            (2.91, 3.55, 2.92),
            fur,
        )
    # Use the same strand material as the leg feathers on the front paws.
    tuft_rng = Random(107)
    for parent, dims in ((hock, (4.72, 4.65, 16.9)), (foot_details, (6.92, 10.45, 4.27))):
        locks = []
        for _ in range(1080):
            a = tuft_rng.uniform(0, TAU)
            start = tuft_rng.uniform(-0.49, 1)
            length = tuft_rng.uniform(0.35, 0.84)
            points = []
            for j in range(6):
                f = j / 5
                q = start - length * f
                radius = (1 + 0.08 * sin(pi * f)) * max(0.05, 1 - max(-0.95, q) ** 2) ** 0.5
                if parent is hock:
                    radius *= 1 - 0.16 * q
                theta = a + 0.105 * f
                points.append(
                    (dims[0] * radius * cos(theta), dims[1] * radius * sin(theta), dims[2] * q)
                )
            locks.append((points, tuft_rng.uniform(0.063, 0.111)))
        fibers("Soft socks", parent, cotton, locks)
    return hock, foot_details


class ExpressionRig:
    def __init__(self, head, eyes):
        # The pupils can look up without moving the perch under the bluebird.
        self.pupils = [
            next(child for child in eye.children if child.name.startswith("Pupil")) for eye in eyes
        ]
        self.cheeks = [child for child in head.children if child.name.startswith("Beard")]
        self.nose = bpy.data.objects["Nose"]
        self.lower_lip = bpy.data.objects["Lower lip"]
        self.cavity = oval(
            "Mouth",
            head,
            (0, -24, -4.1),
            (1, 0.42, 1),
            material("Mouth interior", "351B22", 0.86),
            taper=0.28,
        )
        # A gentle curve at the corners keeps the open mouth expressive
        # while the original neutral lips remain in place when it closes.
        for point in self.cavity.data.vertices:
            point.co.z += 0.32 * point.co.x**2
        self.tongue = node("Tongue base", head)
        pink = material("Petal pink", "FA8296", 0.40, glow=0.10)
        oval("Tongue", self.tongue, (0, 0, -3.1), (2.34, 0.91, 3.83), pink, taper=-0.08)
        line(
            "Tongue groove",
            self.tongue,
            [(0, -0.75, -1.32), (0, -0.91, -3.2), (0, -0.84, -4.5)],
            0.092,
            material("Rose crease", "B64561", 0.56),
        )
        self.heart = heart_charm()
        # The left hind paw reaches the ear from behind the haunch.
        self.foot = bpy.data.objects["Hind paw"]
        self.hock, self.toes = scratch_leg(self.foot)


def animate_expression(rig, frame, look_x, look_z, jaw, pant, lick, heart, sniff, scratch, rub, u):
    for pupil, side in zip(rig.pupils, (-1, 1)):
        pose(pupil, frame, (-0.16 * side + look_x, -0.79, 0.15 + look_z))
    pose(
        rig.nose,
        frame,
        (0, -23.95 - sniff * 0.5, 0.13 + sniff * 0.56),
        scale=(1 + 0.12 * sniff, 1 + sniff * 0.08, 1 + sniff * 0.06),
    )
    for cheek in rig.cheeks:
        pose(cheek, frame, (0, 0.4 * jaw, -2.5 * jaw))
    pose(rig.lower_lip, frame, (0, -23.66 - 0.46 * jaw, -4.31 - 8.53 * jaw))
    # The upper lip remains attached to the nose as the lower jaw opens.
    pose(
        rig.cavity,
        frame,
        (0, -24.86, -4.07 - 4.09 * jaw),
        scale=(0.001 + 4.76 * ease(jaw, 0, 0.41), 1, 0.001 + 4.18 * jaw),
    )
    if lick:
        amount = abs(lick)
        pose(
            rig.tongue,
            frame,
            (0.53 * lick, -25.49 - 2.31 * amount, -4.73),
            (0, -(1 if lick > 0 else -1) * (1.42 + 1.39 * amount), 0),
            (0.82 * amount, amount, 1.06 * amount),
        )
    else:
        size = max(0.001, ease(pant, 0, 0.27))
        pose(
            rig.tongue,
            frame,
            (0, -25.42, -4.33 - 3.64 * jaw),
            (0, 0.073 * sin(4 * pi * u) * pant, 0),
            (size, size, max(0.001, pant)),
        )
    pose(
        rig.heart,
        frame,
        (-33.5 + 2.51 * sin(TAU * u), -18, 45 + 24 * u),
        (pi / 2, -0.20, 0.31 * sin(TAU * u)),
        (max(0.001, heart),) * 3,
    )
    # Anchor the ankle to the haunch. Aim the lower leg towards the paw as
    # the dog rubs her ear. The inactive hock folds inside the body.
    foot = Vector(
        (
            -20.52 - scratch * (5.85 - 1.88 * rub),
            1.33 - 11.6 * scratch,
            6.99 + scratch * (31.4 + 4.45 * rub),
        )
    )
    ankle = Vector((-19.9 - scratch * 5.84, 3.8, 8.15 + 3.86 * scratch))
    leg = foot - ankle
    pose(
        rig.foot,
        frame,
        foot,
        (scratch * (1.15 + 0.14 * rub), radians(16) + scratch * 0.14, 0),
        (1 - 0.14 * scratch, 1 - 0.11 * scratch, 1),
    )
    pose(rig.toes, frame, scale=(max(0.001, scratch),) * 3)
    pose(
        rig.hock,
        frame,
        (ankle + foot) * 0.5,
        leg.to_track_quat("Z", "Y").to_euler(),
        (max(0.001, scratch), max(0.001, scratch), max(0.001, leg.length * 0.040 * scratch)),
    )


def workbench():
    # The camera looks along +Y. Hinges, pen point and lens centre are
    # local origins, so the accessories can turn without sliding.
    enamel = material("Lagoon enamel", "076B70", 0.30, metal=0.25)
    trim = material("Sea glass", "8EDBD2", 0.25, metal=0.45)
    paper = material("Writing paper", "FFF6DC")
    laptop = node("Mimi's laptop", loc=(-8, -48, 2.8))
    box("Base", laptop, (0, 13, 0), (51, 31, 2.7), enamel, 1.15)
    box("Keyboard", laptop, (0, 15, 1.45), (46, 22, 0.65), ink, 0.29)
    for row in range(3):
        for col in range(10):
            box("Key", laptop, (4.38 * col - 19.71, 9 + 5.2 * row, 2), (3.7, 3.8, 0.86), trim, 0.36)
    lid = node("Screen hinge", laptop)
    box("Rounded lid", lid, (0, 0, 12.2), (50, 2.4, 25), teal, 1.14)
    box("Display", lid, (0, 1.25, 12.1), (47, 0.2, 22), ink, 0.09)
    oval("Paw print", lid, (0, -1.18, 10.6), (3.5, 0.35, 2.6), paper)
    for x in (-3.4, 0, 3.4):
        oval("Toe print", lid, (x, -1.19, 15.9 - abs(x) * 0.48), (1.29, 0.28, 1.69), paper, x * 5)

    pad = node("Notepad", loc=(4, -31, 11))
    pad.rotation_euler = (radians(34), radians(-6), 0)
    box("Hardback", pad, (0, 0, 0), (47, 31, 1.7), enamel, 0.8)
    box("Pages", pad, (0, 0, 1.4), (44, 28, 2.1), paper, 0.75)
    for i in range(-4, 5):
        box("Spiral", pad, (i * 4.5, 14, 2.4), (1.3, 5, 1.4), gold, 0.6)
    marks = []
    for row in range(3):
        mark = node("Handwriting", pad, (-16, 7 - row * 6.5, 2.64))
        line("Ink stroke", mark, [(j * 2, sin(j * 2) * 0.92, 0) for j in range(12 - row)], 0.74, enamel)
        marks.append(mark)
    pencil = node("Pencil tip")
    box("Yellow pencil", pencil, (0, 0, 19.5), (4.6, 4.6, 29), gold, 1.17)
    cylinder("Ferrule", pencil, (0, 0, 34.6), 2.64, 3.8, trim, 0.46)
    cylinder("Eraser", pencil, (0, 0, 38), 2.48, 4, material("Coral", "F37665"), 0.66)
    bpy.ops.mesh.primitive_cone_add(vertices=32, radius1=0.26, radius2=2.45, depth=6)
    finish("Sharpened cedar", pencil, (0, 0, 3), paper)
    oval("Graphite", pencil, (0, 0, 0.83), (0.72, 0.72, 1.32), ink)

    glass = node("Looking glass")
    for radius, width, paint in [(12, 1.95, enamel), (10.4, 0.64, gold)]:
        bpy.ops.mesh.primitive_torus_add(major_radius=radius, minor_radius=width)
        finish("Lens rim", glass, (0, 0, 0), paint).rotation_euler.x = pi / 2
    line("Reflection", glass, [(-8, -1, 2), (-6.6, -1, 5.2), (-4, -1, 7.2)], 0.69, paper)
    cylinder("Handle", glass, (0, 0, -23.2), 2.46, 22.6, enamel, 0.84)
    cylinder("Brass collar", glass, (0, 0, -15.5), 2.8, 3.5, gold, 0.52)

    bug = node("Firefly")
    glow = material("Firefly light", "FFB12C", glow=1.35)
    oval("Lantern", bug, (0, 0, 0), (2.24, 2.24, 2.66), glow)
    oval("Head", bug, (0, 0, 2.1), (1.78, 1.62, 1.38), ink)
    wings = []
    for side in (-1, 1):
        wing = node("Wing joint", bug, (0, 0, 1.7))
        oval("Wing", wing, (side * 2.5, 0, 1), (3.12, 0.48, 1.58), trim, -side * 24)
        wings.append(wing)
    return laptop, lid, pad, marks, pencil, glass, bug, wings


def show_prop(obj, frame, visible):
    for part in [obj, *obj.children_recursive]:
        for prop in ("hide_render", "hide_viewport"):
            setattr(part, prop, not visible)
            part.keyframe_insert(data_path=prop, frame=frame)


def animate(scene):
    root = node("Mimi")

    head = node("Head", root)
    ears, eyes, lids = puppy_face(head)
    tassel = mortarboard(head)
    body, paws, tail = body_rig(root)
    book, turn = reading()
    shadows = shadow_rig()
    expression = ExpressionRig(head, eyes)
    laptop, lid, pad, marks, pencil, glass, bug, wings = workbench()
    props = {"typing": [laptop], "notes": [pad, pencil], "inspect": [glass], "firefly": [bug]}
    pads = node("Waving paw pads", paws[0][1])
    leather = material("Rosewood paw pads", "8A4F47")
    oval("Pad", pads, (0, 0, -3.32), (3.6, 2.85, 0.56), leather)
    for toe in (-1, 0, 1):
        oval("Toe pad", pads, (toe * 3.32, -5.7 + abs(toe), -3.88), (1.36, 1.68, 0.43), leather)
    props["wave"] = [pads]
    for group in props.values():
        for prop in group:
            show_prop(prop, 1, False)
    start = 1
    for action, count in MOTIONS.items():
        scene.timeline_markers.new(action, frame=start)
        for prop in props.get(action, []):
            show_prop(prop, start, True)
            show_prop(prop, start + count, False)
        for index in range(count):
            frame = start + index
            u = index / (
                count if action in ("idle", "working", "alert", "nap", "sleep", "slumber") else count - 1
            )
            t = u * TAU
            breath = sin(t)
            # A shorter inhale and a slow release. The paw contacts and
            # shadows stay fixed. Only the rib cage and head carry the rise.
            inhale = pulse(u, 0, 0.39, 0.98) if action in ("slumber", "nap") else 0
            roll, nod, gaze = 0, 0, 0
            lift = crouch = ear_flick = wag = 0
            eyes_closed = 0
            swing, droop, tail_drop = 0, 0, 0
            look_x = look_z = wink = 0
            jaw = pant = lick = heart = sniff = scratch = rub = 0
            reach, spread, wrist = [0, 0], [0, 0], [0, 0]
            left_ear = 0
            if action == "idle":
                look = pulse(u, 0.14, 0.30, 0.59)
                back = pulse(u, 0.53, 0.70, 0.91)
                roll = 0.128 * look - 0.093 * back
                gaze = -0.239 * look + 0.215 * back
                nod = 0.046 * sin(2 * t)
                wag = 0.103 * sin(4 * t)
                ear_flick = 0.12 * pulse(u, 0.28, 0.34, 0.42)
                eyes_closed = pulse(u, 0.035, 0.077, 0.105) + pulse(u, 0.67, 0.70, 0.73)
                swing = 0.086 * sin(2 * t)
            elif action == "working":
                nod = 0.175 + 0.042 * sin(t * 2)
                gaze = -0.17 * cos(t * 2)
                roll = -0.047 * sin(t)
                eyes_closed = pulse(u, 0.417, 0.46, 0.504)
                wag = 0.092 * sin(2 * t)
            elif action == "typing":
                # Alternate paws in short bursts. Pause to read the screen.
                present = hold(u, 0.01, 0.15, 0.86, 0.99)
                opened = hold(u, 0.07, 0.21, 0.81, 0.94)
                taps = hold(u, 0.14, 0.21, 0.41, 0.46) + hold(u, 0.55, 0.6, 0.78, 0.83)
                rhythm = sin(9 * t + 0.65 * sin(3 * t)) * taps
                pose(laptop, frame, angles=(0.26 * present, 0, -0.56 * present), scale=(max(0.001, present),) * 3)
                pose(lid, frame, angles=(-1.5 + 1.47 * opened, 0, 0))
                nod = 0.16 * present + 0.106 * taps + 0.024 * rhythm
                gaze = 0.18 * sin(2 * t) * present
                look_z = -0.43 * present + 0.28 * pulse(u, 0.41, 0.49, 0.61)
                eyes_closed = pulse(u, 0.44, 0.467, 0.5) + pulse(u, 0.8, 0.83, 0.87)
                roll = 0.065 * sin(t) * present
                swing = 0.08 * sin(2 * t) * present
                wag = 0.16 * sin(5 * t) * taps
                for i, side in enumerate((-1, 1)):
                    reach[i] = opened * (0.81 + 0.32 * side * rhythm)
                    spread[i] = (0.32 + 0.11 * sin(4 * t)) * present if side > 0 else 0
            elif action == "notes":
                # Trace each stroke from its first point, lift the pencil and
                # return to the left margin before moving down a line.
                present = hold(u, 0.01, 0.14, 0.88, 0.99)
                grip = hold(u, 0.06, 0.19, 0.83, 0.95)
                pose(pad, frame, scale=(max(0.001, present),) * 3)
                x, y = -16, 7
                pressure = 0
                for row, mark in enumerate(marks):
                    begin = 0.19 + row * 0.235
                    stroke = ease(u, begin, begin + 0.16)
                    rewind = ease(u, begin + 0.16, begin + 0.235) if row < 2 else 0
                    pose(mark, frame, scale=(max(0.001, stroke),) * 3)
                    x += (22 - row * 2) * (stroke - rewind)
                    y -= 6.5 * rewind
                    pressure += hold(u, begin - 0.03, begin, begin + 0.16, begin + 0.19)
                wobble = sin(18 * t) * pressure
                tip = pad.rotation_euler.to_matrix() @ Vector((x, y + wobble, 3.1))
                tip += Vector((4, -32, 11 + 5 * (1 - pressure)))
                pose(pencil, frame, tip, (0.35, 0.58 + 0.08 * wobble, 0), (max(0.001, grip),) * 3)
                nod = 0.27 * present + 0.04 * pressure
                gaze = (x + 7) * 0.021 * grip
                roll = -0.095 * grip
                look_z = -0.42 * present
                eyes_closed = pulse(u, 0.35, 0.385, 0.42) + pulse(u, 0.79, 0.82, 0.86)
                swing = 0.087 * sin(3 * t) * grip
                reach[1] = (1.16 + 0.045 * (tip.z - 10)) * grip
                spread[1] = (x + 2.4) * 0.058 * grip
                wag = 0.09 * sin(3 * t)
            elif action == "inspect":
                # Tip the handle to follow the eye as the lens crosses over.
                up = hold(u, 0.025, 0.235, 0.76, 0.975)
                sweep = hold(u, 0.34, 0.51, 0.61, 0.76)
                gaze = (0.11 - 0.20 * sweep) * up
                roll = (-0.08 + 0.16 * sweep) * up
                nod = 0.036 * sin(3 * t) * up
                x = 9.5 - 19 * sweep + 2.4 * sin(t * 3)
                pose(
                    glass, frame,
                    (x * up + 22 * (1 - up), -33, 17 + 42 * up + 1.6 * sin(t * 3) * up),
                    (0, -0.29 - 0.53 * sweep - 0.6 * (1 - up), 0),
                    (max(0.001, up),) * 3,
                )
                reach[1] = 1.69 * up
                spread[1] = 0.33 * up - 0.36 * sweep
                ear_flick = 0.16 * pulse(u, 0.55, 0.63, 0.77)
                eyes_closed = pulse(u, 0.11, 0.14, 0.18) + pulse(u, 0.78, 0.82, 0.86)
                swing = -0.13 * sin(2 * t) * up
            elif action == "stretch":
                bow = hold(u, 0.06, 0.39, 0.59, 0.94)
                droop = 0.72 * bow
                spread = [0.35 * bow] * 2
                nod = -0.19 * bow - 0.12 * pulse(u, 0.62, 0.78, 0.97)
                eyes_closed = hold(u, 0.19, 0.33, 0.58, 0.74)
                roll = 0.07 * sin(t) * bow
                ear_flick = 0.14 * pulse(u, 0.66, 0.78, 0.92)
                wag = 0.26 * sin(5 * t) * bow
                swing = 0.15 * sin(2 * t) * bow
            elif action == "wave":
                high = hold(u, 0.12, 0.33, 0.70, 0.89)
                hello = hold(u, 0.05, 0.27, 0.76, 0.97)
                reach[0] = 1.75 * high
                spread[0] = (0.78 + 0.23 * sin(3.5 * t)) * high
                wrist[0] = 0.19 * high
                roll = 0.15 * hello
                wag = 0.3 * sin(5 * t) * hello
                jaw, pant = 0.33 * hello, 0.56 * hello
                swing = 0.1 * sin(2 * t) * hello
                eyes_closed = pulse(u, 0.12, 0.17, 0.21) + pulse(u, 0.65, 0.69, 0.74)
            elif action == "shakeOff":
                shake = hold(u, 0.14, 0.27, 0.61, 0.84)
                loose = hold(u, 0.19, 0.32, 0.65, 0.93)
                roll = 0.23 * sin(4 * t) * shake
                gaze = 0.36 * sin(4 * t - 0.45) * shake
                nod = 0.11 * pulse(u, 0, 0.19, 0.42) - 0.08 * shake
                eyes_closed = hold(u, 0.11, 0.2, 0.65, 0.79)
                ear_flick = (0.24 + 0.16 * sin(8 * t)) * loose
                swing = 0.46 * sin(4 * t - 1.4) * loose
                wag = 0.21 * sin(4 * t) * loose
            elif action == "firefly":
                # Hover, touch the nose, then drift up the opposite side.
                flight = hold(u, 0.02, 0.12, 0.9, 0.99)
                land = hold(u, 0.32, 0.50, 0.61, 0.76)
                x = -39 + 39 * ease(u, 0.04, 0.48) + 39 * ease(u, 0.63, 0.96)
                z = 57 + 12 * sin(2 * t) + 4 * sin(5 * t)
                nod = (-0.052 * sin(2 * t) * (1 - land) + 0.072 * land) * flight
                gaze = 0.011 * x * flight
                roll = -0.12 * sin(t) * flight
                look_x = 0.013 * x * flight
                look_z = -0.47 * land
                sniff = 0.8 * pulse(u, 0.52, 0.56, 0.61)
                eyes_closed = pulse(u, 0.57, 0.616, 0.65)
                swing = 0.12 * sin(2 * t) * flight
                ear_flick = 0.16 * pulse(u, 0.56, 0.67, 0.82)
                z += (55.9 - 24 * nod + 0.46 * breath + sniff - z) * land
                pose(bug, frame, (x, -29, z), (0, 0.26 * sin(t * 3), 0), (max(0.001, flight),) * 3)
                for wing, side in zip(wings, (-1, 1)):
                    pose(wing, frame, angles=(0, side * 0.59 * sin(17 * t) * (1 - land), 0))
            elif action == "breathe":
                # An unhurried rest between the more energetic gestures.
                breath = 1.45 * sin(t)
                glance = hold(u, 0.49, 0.60, 0.72, 0.87)
                nod = 0.023 * breath + 0.028 * glance
                look_x = -0.43 * glance
                gaze = -0.067 * glance
                roll = 0.053 * glance
                eyes_closed = pulse(u, 0.16, 0.207, 0.28) + pulse(u, 0.7, 0.73, 0.775)
                left_ear = 0.24 * pulse(u, 0.44, 0.48, 0.58) + 0.14 * pulse(u, 0.55, 0.59, 0.68)
                swing = 0.044 * sin(2 * t)
            elif action == "alert":
                roll = 0.168 * cos(t)
                nod = -0.024 - 0.047 * cos(2 * t)
                ear_flick = 0.131 * (0.5 + 0.5 * cos(2 * t))
                wag = 0.24 * sin(4 * t)
                eyes_closed = pulse(u, 0.72, 0.78, 0.84)
                swing = 0.124 * sin(t)
            elif action == "nap":
                droop = 1
                eyes_closed = 1
                breath = 0.85 * inhale
                roll, nod = -0.058, 0.059 + 0.009 * inhale
                tail_drop, wag = -0.09, 0.033 * sin(t)
            elif action == "settle":
                # Lids grow heavy first, then the chest sinks onto the paws.
                droop = ease(u, 0.12, 0.95)
                eyes_closed = ease(u, 0.04, 0.46)
                roll = -0.058 * droop
                nod = 0.059 * droop + 0.085 * pulse(u, 0, 0.42, 0.95)
                tail_drop = -0.09 * ease(u, 0.03, 0.76)
                swing = 0.065 * sin(t) * sin(t / 2)
            elif action == "drowse":
                sleepy = ease(u, 0, 1)
                eyes_closed = ease(u, 0.09, 0.78)
                nod = 0.064 * sleepy + 0.028 * pulse(u, 0.2, 0.72, 1)
                crouch = 0.81 * sleepy
                breath *= 0.46
            elif action == "openBook":
                # Look down just ahead of the book, then find the first line.
                nod = 0.175 * ease(u, 0, 0.85)
                gaze = -0.17 * ease(u, 0.32, 1)
                eyes_closed = pulse(u, 0.11, 0.27, 0.43)
                wag = 0.085 * sin(t)
            elif action == "perk":
                roll = 0.168 * ease(u, 0.05, 1)
                nod = -0.071 * ease(u, 0, 0.84)
                ear_flick = 0.131 * ease(u, 0, 0.73)
                wag = 0.08 * sin(t)
                swing = -0.072 * sin(t / 2)
            elif action == "wake":
                jump = max(0, 1 - ((u - 0.4) / 0.206) ** 2)
                lift = 4.33 * jump
                crouch = 4.1 * pulse(u, 0, 0.145, 0.25) + 4.6 * pulse(u, 0.54, 0.65, 0.78)
                nod = 0.041 * crouch - 0.047 * jump
                roll = -0.103 * pulse(u, 0.68, 0.84, 1)
                ear_flick = 0.38 * pulse(u, 0.32, 0.54, 0.76)
                wag = 0.27 * sin(t * 4)
                swing = 0.19 * sin(t * 2) * sin(t / 2)
                eyes_closed = pulse(u, 0.06, 0.146, 0.24) + pulse(u, 0.55, 0.64, 0.72)

            elif action == "thinking":
                # Follow something overhead. The cap stays level for the bluebird.
                ponder = hold(u, 0.04, 0.24, 0.74, 0.96)
                nod = -0.036 * ponder
                look_z = 0.65 * ponder
                look_x = -0.49 * ponder + 0.80 * ease(u, 0.43, 0.54) * ponder
                ear_flick = 0.09 * pulse(u, 0.25, 0.33, 0.54)
                eyes_closed = pulse(u, 0.70, 0.74, 0.78)
                wag = 0.10 * sin(2 * t)
            elif action == "wink":
                wink = hold(u, 0.23, 0.37, 0.60, 0.74)
                roll = 0.052 * pulse(u, 0.12, 0.48, 0.89)
                nod = 0.033 * wink
                ear_flick = 0.14 * pulse(u, 0.19, 0.38, 0.59)
                swing = 0.066 * sin(2 * t) * sin(t / 2)
                wag = 0.14 * sin(3 * t)
            elif action == "tired":
                # Two heavy blinks, the second ending in a little nod.
                first = pulse(u, 0.02, 0.20, 0.36)
                second = hold(u, 0.33, 0.50, 0.64, 0.89)
                eyes_closed = 0.76 * first + second
                nod = 0.076 * first + 0.143 * pulse(u, 0.31, 0.67, 1)
                crouch = 1.93 * pulse(u, 0.31, 0.65, 1)
                roll = -0.029 * second
                ear_flick = -0.068 * second
                tail_drop = -0.09 * pulse(u, 0, 0.66, 1)
            elif action == "happy":
                joy = hold(u, 0.06, 0.31, 0.70, 0.96)
                jaw = 0.44 * joy
                pant = 0.46 * joy
                nod = -0.065 * joy
                eyes_closed = 0.16 * joy
                wag = 0.24 * sin(4 * t) * joy
                ear_flick = 0.064 * joy
            elif action == "love":
                heart = hold(u, 0.10, 0.30, 0.71, 0.92)
                joy = hold(u, 0.06, 0.26, 0.76, 0.97)
                jaw, pant = 0.44 * joy, 0.49 * joy
                roll = -0.126 * joy
                gaze = -0.067 * joy
                eyes_closed = hold(u, 0.32, 0.405, 0.60, 0.69)
                wag = 0.21 * sin(3 * t)
                swing = 0.15 * sin(t) * joy
            elif action == "tongue":
                out = hold(u, 0.14, 0.34, 0.71, 0.89)
                jaw, pant = 0.31 * out, 0.78 * out
                nod = 0.045 * out * sin(t * 3)
                roll = 0.047 * out
                eyes_closed = pulse(u, 0.52, 0.58, 0.65)
                wag = 0.165 * sin(4 * t)
            elif action == "groom":
                # Lick the two sides of the nose in succession. The tongue
                # pivots from its root and curls towards the nose on contact.
                left = hold(u, 0.09, 0.22, 0.26, 0.39)
                right = hold(u, 0.55, 0.70, 0.75, 0.90)
                lick = right - left
                jaw = 0.18 * (left + right)
                roll = 0.079 * lick
                gaze = -0.031 * lick
                nod = -0.052 * (left + right)
                eyes_closed = pulse(u, 0.18, 0.24, 0.31) + pulse(u, 0.64, 0.72, 0.78)
                wag = 0.067 * sin(t * 2)
            elif action == "yawn":
                open_wide = hold(u, 0.12, 0.43, 0.53, 0.72)
                jaw = open_wide
                pant = 0.59 * open_wide
                eyes_closed = hold(u, 0.10, 0.35, 0.80, 0.95)
                nod = -0.155 * open_wide + 0.064 * pulse(u, 0.55, 0.79, 1)
                ear_flick = -0.067 * open_wide
                crouch = 0.81 * pulse(u, 0.57, 0.79, 1)
                wag = 0.082 * sin(t * 1.5)
            elif action == "sniff":
                # Two small inhalations without lifting away from the visitor.
                sniff = pulse(u, 0.08, 0.245, 0.45) + pulse(u, 0.48, 0.65, 0.87)
                nod = -0.041 * sniff
                look_z = 0.25 * sniff
                ear_flick = 0.089 * sniff
                wag = 0.09 * sin(t * 2)
            elif action == "happyHop":
                # Each hop has a short crouch, parabolic flight and a softer
                # landing, with ears and tassel trailing the head.
                joy = hold(u, 0.04, 0.16, 0.79, 0.95)
                jaw, pant = 0.45 * joy, 0.52 * joy
                for centre, height in ((0.29, 3.84), (0.70, 4.12)):
                    local = u - centre
                    airborne = max(0, 1 - (local / 0.102) ** 2)
                    lift += height * airborne
                    crouch += 3.1 * pulse(local, -0.25, -0.155, -0.1)
                    crouch += 3.4 * pulse(local, 0.093, 0.146, 0.236)
                    ear_flick += 0.38 * pulse(local, -0.035, 0.083, 0.199)
                    swing += 0.15 * pulse(local, -0.094, 0.049, 0.18)
                    eyes_closed += pulse(local, 0.095, 0.144, 0.199)
                nod = 0.028 * crouch - 0.009 * lift
                wag = 0.19 * sin(5 * t)
            elif action == "scratch":
                # Turn into the paw as the ankle moves and the ear flicks.
                scratch = hold(u, 0.03, 0.24, 0.72, 0.95)
                rub = 0.5 * (1 - cos(6 * t))
                gaze = -0.12 * scratch
                roll = -0.104 * scratch - 0.068 * scratch * rub
                nod = (0.071 + 0.057 * rub) * scratch
                eyes_closed = hold(u, 0.17, 0.30, 0.70, 0.85)
                ear_flick = (0.066 + 0.187 * rub) * scratch
                crouch = (1.7 + 0.63 * rub) * scratch
                swing = 0.067 * scratch * sin(t * 6)
            elif action in ("sleep", "slumber"):
                eyes_closed, nod, crouch = 1, 0.064, 0.81
                breath = 1.08 * inhale if action == "slumber" else 0.46 * breath
            elif action in ("awaken", "rise"):
                # The two entrances start exactly in the upright sleep or
                # reclining nap pose. Both finish at the idle rest pose.
                sleepy = 1 - ease(u, 0.12, 0.73)
                droop = sleepy if action == "rise" else 0
                eyes_closed = 1 - ease(u, 0.15, 0.37) + pulse(u, 0.41, 0.50, 0.58)
                nod = 0.059 * droop + 0.064 * (sleepy - droop) - 0.098 * pulse(u, 0.28, 0.73, 1)
                roll = -0.058 * droop + 0.054 * pulse(u, 0.47, 0.74, 1)
                crouch = 0.81 * (sleepy - droop) - 0.88 * pulse(u, 0.45, 0.79, 1)
                ear_flick = 0.164 * pulse(u, 0.4, 0.75, 0.92)
                tail_drop = -0.09 * droop
                wag = 0.135 * sin(3 * t) * (1 - sleepy)
                swing = 0.098 * sin(2 * t) * (1 - sleepy)
            elif action == "angry":
                huff = pulse(u, 0.15, 0.33, 0.41) + pulse(u, 0.35, 0.47, 0.60)
                tense = hold(u, 0.07, 0.23, 0.57, 0.83)
                eyes_closed = 0.22 * tense + 0.91 * pulse(u, 0.69, 0.75, 0.81)
                ear_flick = 0.145 * tense
                sniff = 0.8 * huff
                nod = 0.022 * huff
                crouch = 0.43 * huff
                jaw = 0.23 * huff
                tail_drop = -0.12 * tense
            elif action == "sad":
                sigh = hold(u, 0.09, 0.38, 0.66, 0.96)
                ear_flick = -0.102 * sigh
                tail_drop = -0.114 * sigh
                look_z = -0.41 * sigh
                nod = 0.030 * sigh
                crouch = 0.44 * sigh
                eyes_closed = 0.18 * sigh + 0.80 * pulse(u, 0.64, 0.74, 0.84)
            elif action == "puzzled":
                query = pulse(u, 0.025, 0.26, 0.49) - pulse(u, 0.475, 0.66, 0.92)
                roll = -0.17 * query
                gaze = -0.12 * query
                ear_flick = 0.13 * abs(query)
                look_x = -0.39 * query
                look_z = 0.38 * abs(query)
                wink = pulse(u, 0.63, 0.76, 0.87)
                swing = 0.20 * query
                wag = 0.13 * sin(3 * t)

            animate_expression(
                expression, frame, look_x, look_z, jaw, pant, lick, heart, sniff, scratch, rub, u
            )
            # Head and chest settle down onto the front paws for a nap.
            pose_shadows(shadows, frame, lift, droop)
            pose(root, frame, (0, 0, lift), (0, 0, 0))
            pose(
                body,
                frame,
                (0, 0, 24 + 0.47 * breath - 5.7 * droop - crouch * 0.59),
                (0.17 * droop, 0.012 * breath, 0),
                (1 + 0.022 * inhale, 1 + 0.02 * inhale, 1 + 0.018 * breath - 0.19 * droop),
            )
            pose(
                head,
                frame,
                (0, -0.5 - 10 * droop, 51.2 + 0.46 * breath - 27.65 * droop - crouch),
                (nod, roll, gaze),
                (1 + 0.009 * inhale,) * 3,
            )
            pose(tail, frame, angles=(0, tail_drop + wag, 1.52 + 0.07 * sin(t * 3) - 0.27 * lift))
            pose(tassel, frame, angles=(-nod - 0.154, -roll + swing - 0.044, 0))
            for i, side in enumerate((-1, 1)):
                pose(
                    ears[i],
                    frame,
                    angles=(0.04 * breath, -side * (ear_flick + (left_ear if i == 0 else 0) + 0.08 * droop) - 0.25 * roll, 0),
                )
                pose(paws[i][1], frame, angles=(0.83 * droop + wrist[i], 0, 0))
                pose(
                    paws[i][0],
                    frame,
                    loc=(side * (9.8 + 0.78 * droop), -8.2 - 3 * droop, 23.6 - 9.14 * droop),
                    angles=(
                        -0.085 * lift / 10 - 0.84 * droop - reach[i],
                        -side * 0.021 * lift, side * spread[i],
                    ),
                )
                closure = max(eyes_closed, wink if i == 0 else 0)
                closed = closure > 0.83
                pose(
                    eyes[i],
                    frame,
                    scale=(EYE_SCALE, 1, EYE_SCALE * (1 - closure)) if not closed else (0.001,) * 3,
                )
                pose(lids[i], frame, scale=(1, 1, 1) if closed else (0.001,) * 3)

            if index == 0:
                showing = action in ("working", "openBook")
                show_prop(book, frame, showing)
            if action == "openBook" or index == 0:
                book_scale = ease(u, 0.06, 0.93) if action == "openBook" else 1
                pose(
                    book, frame,
                    angles=(radians(10 + 18 * book_scale), 0, 0),
                    scale=(max(0.001, book_scale),) * 3,
                )
            page = ease(u, 0.62, 0.96) if action == "working" else 0
            pose(turn, frame, angles=(0, -0.23 - (pi - 0.46) * page, 0))
        start += count
    scene.frame_start, scene.frame_end = 1, start - 1
    scene.frame_set(1)


def main():
    global fur, ear_fur, teal, ink, gold, rng, silk, honey, cream, cotton
    cli = argparse.ArgumentParser()
    cli.add_argument("output", type=Path)
    cli.add_argument("--test", type=int, nargs="+")
    cli.add_argument("--actions", nargs="+", choices=list(MOTIONS))
    opts = cli.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    out = opts.output.resolve()
    out.mkdir(exist_ok=True, parents=True)
    s = stage()
    fur = material("Cotton white", "FFFBF4", 0.75, velvet=0.2)
    ear_fur = material("Warm ivory", "EDE7E0", 0.72, velvet=0.24)
    teal = material("Teal", "00867D", 0.42)
    ink = material("Charcoal", "181623", 0.32)
    gold = material("Honey gold", "FFB632", 0.36, metal=0.39)
    rng = Random(471)
    cotton = coat_material("Cotton", "FAF7EE", "FFFFFE", 0.09)
    silk = coat_material("Ivory silk", "E7E1D9", "FFFEFC", 0.21)
    honey = coat_material("Honey shadows", "815B3B", "F2DABE", 0.38)
    cream = coat_material("Chin", "BDA588", "FFFDF6", 0.18)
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
        if opts.actions:
            for name in opts.actions:
                start = s.timeline_markers[name].frame
                s.frame_start, s.frame_end = start, start + MOTIONS[name] - 1
                bpy.ops.render.render(animation=True)
        else:
            bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    main()
