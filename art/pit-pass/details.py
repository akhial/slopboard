"""Surface finishing for the Pit Pass helmet. All parts follow its station loft."""

from math import cos, pi, sin, tau

import bpy
import helmet
import numpy as np
from mathutils import Vector


def _mesh(scene, name, vertices, faces, mats, indices=None):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    for mat in mats:
        mesh.materials.append(mat)
    if indices is not None:
        mesh.polygons.foreach_set("material_index", indices)
    mesh.polygons.foreach_set("use_smooth", [True] * len(faces))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return mesh


def _finish(name, gray, metal, roughness, coat=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.diffuse_color = (gray, gray, gray, 1)
    shader = m.node_tree.nodes["Principled BSDF"]
    shader.inputs["Base Color"].default_value = m.diffuse_color
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Coat Weight"].default_value = coat
    shader.inputs["Coat Roughness"].default_value = 0.11
    return m


def _lacquer(name, rgb):
    m = helmet.paint().copy()
    m.name = name
    m.diffuse_color = (*rgb, 1)
    m.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = m.diffuse_color
    return m


def _carbon():
    """Pack a repeating two-over-two twill tile. Glossy epoxy covers the weave."""
    n = 256
    v, u = np.mgrid[0:n, 0:n] / (n / 4.0)
    warp = (np.floor(u) + np.floor(v)) % 4 < 2
    thread = np.where(warp, u, v)
    arc = np.sin(pi * (thread % 1))
    fibers = 0.78 + 0.22 * np.cos(12 * pi * thread)
    light = 0.002 + np.where(warp, 0.092, 0.006) * arc**2 * fibers
    rgba = np.stack([light, light * 0.96, light * 0.88, np.ones_like(light)], axis=-1)
    tile = bpy.data.images.new("Twill • 2×2 weave", width=n, height=n)
    tile.colorspace_settings.name = "Non-Color"
    tile.pixels.foreach_set(rgba.astype(np.float32).ravel())
    tile.pack()

    m = _finish("Trim • lacquered carbon", 0.02, 0.39, 0.3, 0.38)
    nt = m.node_tree
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = tile
    tex.location = (-570, 250)
    bump = nt.nodes.new("ShaderNodeBump")
    bump.location = (-240, -170)
    bump.inputs["Strength"].default_value = 0.6
    bump.inputs["Distance"].default_value = 0.026
    p = nt.nodes["Principled BSDF"]
    nt.links.new(tex.outputs["Color"], p.inputs["Base Color"])
    nt.links.new(tex.outputs["Color"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], p.inputs["Normal"])
    return m


def _collar(scene, rubber):
    # Positive drop descends from the chin. Wrap back under the helmet into
    # the dark neck pad, with a separate polished edge at the mould split.
    profile = [
        (-0.018, 0.012, 0),
        (-0.009, -0.004, 0),
        (0.003, -0.014, 1),
        (0.019, -0.01, 1),
        (0.028, 0.002, 0),
        (0.036, 0.009, 2),
        (0.048, 0.012, 2),
        (0.287, 0.074, 2),
        (0.307, 0.082, 0),
        (0.324, 0.09, 0),
        (0.338, 0.104, 0),
        (0.344, 0.125, 0),
        (0.344, 0.16, 0),
        (0.33, 0.191, 0),
        (0.326, 0.21, 0),
        (0.347, 0.25, 0),
        (0.369, 0.32, 0),
        (0.392, 0.4, 0),
        (0.388, 0.59, 0),
        (0.331, 0.7, 0),
        (0.19, 0.76, 0),
    ]
    count = helmet.SEGMENTS
    base = [helmet.ring(tau * i / count - pi, helmet.BASE) for i in range(count)]
    points, faces, indices, uv = [], [], [], []
    u = 0
    for i, pos in enumerate(base):
        nxt = base[(i + 1) % count]
        tangent = nxt - base[i - 1]
        inside = Vector((-tangent.y, tangent.x, 0)).normalized()
        du = (nxt - pos).length
        for j, (drop, inset, slot) in enumerate(profile):
            points.append(pos + inside * inset - Vector((0, 0, drop)))
            if j + 1 == len(profile):
                continue
            a = i * len(profile) + j
            b = ((i + 1) % count) * len(profile) + j
            faces.append((a, a + 1, b + 1, b))
            indices.append(slot)
            end = profile[j + 1][0]
            uv.extend(((u, drop), (u, end), (u + du, end), (u + du, drop)))
        u += du
    faces.append(tuple(range(len(points) - 1, -1, -len(profile))))
    indices.append(0)
    edge = _finish("Trim • gunmetal edge", 0.22, 0.90, 0.15)
    mesh = _mesh(scene, "Lower rim • twill & neck roll", points, faces, [rubber, edge, _carbon()], indices)
    layer = mesh.uv_layers.new(name="Twill")
    for loop, (u, v) in zip(layer.data, uv):
        loop.uv = (u / 0.158, v / 0.202)


# Centreline coordinates and fillet widths traced from the camera reference.
# Each band continues around the unseen side to prevent flicker in silhouette.
_BANDS = (
    (
        (918, 189, 15),
        (940, 167, 14),
        (970, 139, 12),
        (1000, 117, 10.6),
        (1040, 96, 9.4),
        (1080, 82, 8),
        (1120, 73, 7),
        (1160, 70, 6.7),
        (1190, 73, 6),
        (1210, 77.1, 5.8),
        (1224, 81.5, 5.4),
    ),
    (
        (944, 190, 15),
        (970, 162, 14),
        (1000, 138, 12),
        (1040, 115, 11),
        (1080, 98, 9.6),
        (1120, 88, 8.7),
        (1160, 83, 7.3),
        (1190, 84, 6.8),
        (1210, 87, 6.2),
        (1230, 92, 5.8),
        (1238, 95, 5.3),
    ),
    (
        (910, 501, 0.1),
        (945, 482, 3.6),
        (1000, 457, 6.7),
        (1060, 434, 8.8),
        (1120, 416, 9.2),
        (1180, 396, 9.6),
        (1220, 380, 10.4),
        (1260, 358, 10.7),
        (1280, 344, 10),
        (1292, 333, 9.6),
        (1301, 323, 9.4),
    ),
    (
        (884, 520, 0.1),
        (923, 503, 5),
        (986, 477, 7.9),
        (1050, 454, 9),
        (1120, 433, 9.6),
        (1180, 415, 9.8),
        (1220, 399, 10.4),
        (1260, 377, 10.5),
        (1280, 363, 10.4),
        (1292, 351, 10),
        (1300, 342, 9.6),
    ),
)


def _stripes(scene):
    ink = _lacquer("Livery • obsidian under clearcoat", (0.009, 0.008, 0.008))
    for index, line in enumerate(_BANDS):
        # A smooth cubic in shell coordinates follows the compound curvature.
        keys = [Vector((*helmet.params(x, y), width)) for x, y, width in line]
        last = keys[-1]
        slope = (last - keys[-2]) / (last.x - keys[-2].x)
        keys.append(last + (2.88 - last.x) * slope)
        verts, faces = [], []
        for i in range(len(keys) - 1):
            a, b = keys[i : i + 2]
            m = b - keys[max(0, i - 1)]
            n = keys[min(len(keys) - 1, i + 2)] - a
            m *= (b.x - a.x) / m.x
            n *= (b.x - a.x) / n.x
            for j in range(20 + (i == len(keys) - 2)):
                t = j / 20
                ang, lev, w = a.lerp(b, t * t * (3 - 2 * t)) + t * (1 - t) * ((1 - t) * m - t * n)
                for k in range(5):
                    verts.append(helmet.ring(ang, lev + (k / 4 - 0.5) * w, 0.004))
                    if len(verts) > 5 and k:
                        q = len(verts) - 1
                        faces.append((q - 6, q - 5, q, q - 1))
        _mesh(scene, f"Livery • pinstripe {index + 1}", verts, faces, [ink])


# Lip height, then four corners clockwise in shell angle and station.
_INLETS = (
    ("Crown R", 0.065, ((0.09, 46), (0.41, 39), (0.39, 78), (0.20, 82))),
    ("Crown L", 0.0364, ((-0.35, 68), (-0.16, 64), (-0.09, 96), (-0.28, 106))),
    ("Chin R1", 0.07, ((0.243, 448), (0.59, 444), (0.50, 465), (0.20, 469))),
    ("Chin R2", 0.07, ((0.187, 487), (0.48, 480), (0.41, 499), (0.14, 504))),
    ("Chin L1", 0.0392, ((-0.34, 441), (-0.15, 450), (-0.14, 469), (-0.32, 461))),
    ("Chin L2", 0.0392, ((-0.34, 482), (-0.15, 491), (-0.15, 507), (-0.30, 498))),
)


def _vent(scene, title, rise, coords, cavity, wire, reveal):
    crown = title.startswith("Crown")
    a, b, c, d = map(Vector, coords)

    def port(u, v, lift):
        ang, level = a.lerp(b, u).lerp(d.lerp(c, u), v)
        return helmet.ring(ang, level, lift)

    rx, ry = (0.11, 0.085) if crown else (0.12, 0.32)
    contour = []
    for i, (x, y) in enumerate(((1 - rx, ry), (1 - rx, 1 - ry), (rx, 1 - ry), (rx, ry))):
        for j in range(9):
            angle = (i - 1 + j / 8) * pi / 2
            contour.append((x + cos(angle) * rx, y + sin(angle) * ry))
        u, v = contour[-1]
        dx, dy = ((0, 1 - 2 * ry), (2 * rx - 1, 0), (0, 2 * ry - 1), (1 - 2 * rx, 0))[i]
        contour.extend((u + dx * j / 16, v + dy * j / 16) for j in range(1, 16))

    # Profile starts at the deep grille, crests at a rounded painted return,
    # then feathers back into the shell. The crown scoops have longer tails.
    profile = [(s, 0.005, 0) for s in (0.1, 0.3, 0.5, 0.7, 0.9, 1)]
    profile += [
        (1.005, 0.013, 0),
        (1.018, rise * 0.40, 2),
        (1.21, rise * 0.88, 2),
        (1.28, rise, 1),
        (1.35, rise * 0.95, 1),
        (1.5, rise * 0.48, 1),
        (1.72, rise * 0.09, 1),
        (1.96, -0.002, 1),
    ]
    verts, faces, slots = [], [], []
    count = len(contour)
    for i, (size, lift, slot) in enumerate(profile):
        extra = (size - 1) * (0.51 if crown else 0.81)
        for j, (u, v) in enumerate(contour):
            if extra > 0:
                u += (u - 0.5) * extra * (0.68 if crown else 0.55)
                v += ((v - 0.5) + (0.46 * v if crown else 0)) * extra
            else:
                u, v = 0.5 + (u - 0.5) * size, 0.5 + (v - 0.5) * size
            verts.append(port(u, v, lift))
            if i:
                p = i * count + j
                q = i * count + (j + 1) % count
                faces.append((p - count, q - count, q, p))
                slots.append(slot)
    faces.append(tuple(reversed(range(count))))
    slots.append(0)
    _mesh(scene, f"Duct • {title}", verts, faces, [cavity, helmet.paint(), reveal], slots)

    _screen(scene, title, wire, port, rx, ry)


def _screen(scene, title, wire, port, rx, ry):
    """Two diagonal runs of wire, clipped to the filleted opening."""
    pitch = 0.049
    curve = bpy.data.curves.new(f"Mesh • {title}", "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth = 0.004
    curve.bevel_resolution = 0
    curve.materials.append(wire)
    width = (port(0, 0.5, 0) - port(1, 0.5, 0)).length
    height = (port(0.5, 0, 0) - port(0.5, 1, 0)).length
    for side in (0, 1):
        for row in range(1, int((width + height) / pitch) + 1):
            pts = []
            for step in range(33):
                v = step / 32
                u = (row * pitch - v * height) / width
                if side:
                    u = 1 - u
                dx = max(0, abs(u - 0.5) - 0.5 + rx) / rx
                dy = max(0, abs(v - 0.5) - 0.5 + ry) / ry
                if dx**2 + dy**2 <= 1:
                    pts.append((*port(u, v, 0.01 + side * 0.007), 1))
            if len(pts) > 1:
                sp = curve.splines.new("POLY")
                sp.points.add(len(pts) - 1)
                sp.points.foreach_set("co", [n for p in pts for n in p])
    scene.collection.objects.link(bpy.data.objects.new(f"Screen • {title}", curve))


def build(scene):
    rubber = _finish("Trim • neck gasket", 0.006, 0.03, 0.61)
    cavity = _finish("Duct • inset", 0.002, 0.04, 0.73)
    wire = _finish("Duct • anodized wire", 0.09, 0.68, 0.34)
    reveal = _lacquer("Duct • amber return", (0.365, 0.106, 0.002))
    _collar(scene, rubber)
    _stripes(scene)
    for title, rise, coords in _INLETS:
        _vent(scene, title, rise, coords, cavity, wire, reveal)
