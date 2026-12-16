"""The smoked shield is swept as a separate optical surface over the shell."""

from math import asin, cos, pi, radians, sin, sqrt, tau

import bpy
from mathutils import Vector


def _material(name, color, metal, rough, coat=0, coat_rough=0.025):
    mat = bpy.data.materials.new("Visor / " + name)
    mat.use_nodes = True
    mat.diffuse_color = (*color, 1.0)
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    for key, value in {
        "Base Color": (*color, 1.0),
        "Metallic": metal,
        "Roughness": rough,
        "Coat Weight": coat,
        "Coat Roughness": coat_rough,
    }.items():
        bsdf.inputs[key].default_value = value
    return mat


def _mesh(scene, name, vertices, faces, material):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.materials.append(material)
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return obj


def _grid(scene, name, rows, material):
    count = len(rows[0])
    faces = [
        (i, i + count, i + count + 1, i + 1)
        for j in range(len(rows) - 1)
        for i in range(j * count, (j + 1) * count - 1)
    ]
    return _mesh(scene, name, [p for row in rows for p in row], faces, material)


def _section(y):
    # Independent elliptical sections give continuous curvature across the
    # reflective lens, including where the underlying shell changes profile.
    left = 752 - 0.044 * (y - 390) + 0.00079 * (y - 390) ** 2
    width = 277 + 0.098 * (y - 290)
    depth = 280 + 0.115 * (y - 290) - 0.00066 * (y - 290) ** 2
    return left + width, width, depth


def _surface(theta, y):
    cx, width, depth = _section(y)
    return Vector(((cx + width * sin(theta) - 775) / 100, -depth * cos(theta) / 100, (310 - y) / 100))


def _rim_y(theta, v):
    a = theta + pi / 2
    top = 221.5 - 67.5 * a + 19.5 * a * a + 2.05 * a**3
    base = 391.5 + 16 * a - 27 * a * a + 3.9 * a**3
    return top + (base - top) * v


def _end(v):
    # Quarter-ellipse turn into the base seal.
    return radians(20.8 + 1.2 * v - 13.5 * (1 - sqrt(1 - v**4)))


def _lens(u, v):
    theta = radians(-118) * (1 - u) + u * _end(v)
    return _surface(theta, _rim_y(theta, v))


def _normal(theta, y):
    du = _surface(theta + 0.0005, y) - _surface(theta - 0.0005, y)
    dv = _surface(theta, y - 0.1) - _surface(theta, y + 0.1)
    return du.cross(dv).normalized()


def _polar(theta, y, lift):
    return _surface(theta, y) + _normal(theta, y) * (lift * 0.01)


def _angle(x, y):
    cx, width, _ = _section(y)
    return asin((x - cx) / width)


def _uv(x, y, lift):
    return _polar(_angle(x, y), y, lift)


def _seal(scene, name, v, profile, material):
    start, end = radians(-118), _end(v)
    ts = [start + (end - start) * i / 192 for i in range(193)]
    end_span = 0.16 if v else 0.09
    ts += [end + end_span * i / 16 for i in range(1, 17)]

    def point(t, dy, h):
        u = max(0.0, (t - end) / end_span)
        ease = u * u * (3 - 2 * u)
        y = _rim_y(t, v) - (10 if v else 5) * u * u
        return _polar(t, y + dy * (1 - 0.72 * ease), h - 3.4 * ease)

    rows = [[point(t, dy, h) for t in ts] for dy, h in profile]
    return _grid(scene, "Visor / " + name, rows, material)


def _bezier(points, samples=10):
    curve = []
    for i in range(0, len(points) - 1, 3):
        a, b, c, d = (Vector(p) for p in points[i : i + 4])
        for j in range(samples):
            t = j / samples
            s = 1 - t
            curve.append(a * s**3 + b * (3 * s * s * t) + c * (3 * s * t * t) + d * t**3)
    return curve


def _plate(scene, name, outline, center, profile, material):
    # A series of inset contours following the compound curvature of the
    # shield. Input winds clockwise on the reference.
    contour = list(reversed(_bezier(outline)))
    contour.append(contour[0])
    center = Vector(center)
    rows = [[_uv(*center.lerp(p, scale), lift) for p in contour] for scale, lift in profile]
    return _grid(scene, "Visor / " + name, rows, material)


def _hardware(scene, trim, edge, seal):
    # A flexible face seal under a satin-finish blade. The barrel and cap
    # at the pivot tuck the upper trim under the cheek of the shield.
    _seal(
        scene,
        "Brow / gasket",
        0,
        [(-4.6, -19), (-4.6, -4), (-4.3, -1.5), (-3.5, 0.1), (-1.5, 0.5), (3, 0.2), (4.0, -1)],
        seal,
    )
    _seal(
        scene,
        "Brow / blade",
        0,
        [(-3.4, -1), (-3.3, 0.2), (-2.6, 1.15), (-1.8, 1.5), (2.1, 1.65), (3.6, 1.25), (4.1, 0.7), (4.3, -0.9)],
        trim,
    )
    _seal(scene, "Brow / reveal", 0, [(2.65, 1.64), (3.3, 1.58), (3.85, 1.24)], edge)
    _seal(
        scene,
        "Base / gasket",
        1,
        [(-4.2, -1), (-3.8, 0.4), (4.0, 0.1), (5.8, -0.2), (7.0, -1.6), (7.0, -18)],
        seal,
    )
    _seal(
        scene,
        "Base / blade",
        1,
        [(-4.8, -0.5), (-4.5, 0.8), (-3.5, 1.5), (-2, 1.75), (2.8, 1.75), (3.8, 1.4), (4.6, 0.4), (4.8, -0.8)],
        trim,
    )
    _seal(scene, "Base / reveal", 1, [(-4.8, 0.1), (-4.6, 1.1), (-3.4, 1.7), (-3.0, 1.77)], edge)

    outline = [
        (1010, 175),
        (1070, 174),
        (1120, 177),
        (1150, 176),
        (1171, 176),
        (1182, 172),
        (1195, 173),
        (1218, 174),
        (1230, 201),
        (1220, 225),
        (1216, 235),
        (1193, 268),
        (1173, 298),
        (1160, 319),
        (1155, 324),
        (1137, 334),
        (1091, 361),
        (1085, 366),
        (1049, 370),
        (1017, 372),
        (1000, 371),
        (1000, 361),
        (1000, 309),
        (1005, 232),
        (1010, 175),
    ]
    _plate(
        scene,
        "Pivot / moulded carrier",
        outline,
        (1114, 255),
        [
            (0.001, -0.7),
            (0.2, -0.7),
            (0.4, -0.7),
            (0.6, -0.7),
            (0.8, -0.7),
            (0.92, -0.7),
            (0.96, -0.8),
            (0.978, -1.1),
            (0.991, -1.8),
            (0.999, -3.4),
            (1.0, -17),
        ],
        trim,
    )


def _lathe(scene, name, origin, normal, radius, profile, materials, segments=72):
    """Turn a local Z profile; the material index belongs to the incoming span."""
    vertices, faces, slots = [], [], []
    for j, (r, height, mat) in enumerate(profile):
        for i in range(segments):
            a = i * tau / segments
            vertices.append((r * cos(a) * radius, r * sin(a) * radius, height * radius))
            if j:
                p = j * segments + i
                q = j * segments + (i + 1) % segments
                faces.append((p - segments, p, q, q - segments))
                slots.append(mat)
    obj = _mesh(scene, "Visor / " + name, vertices, faces, materials[0])
    for mat in materials[1:]:
        obj.data.materials.append(mat)
    obj.data.polygons.foreach_set("material_index", slots)
    obj.location = origin
    obj.rotation_euler = normal.to_track_quat("Z", "Y").to_euler()
    return obj


def _fasteners(scene, edge, seal):
    import helmet

    steel = _material("Turned titanium", (0.56, 0.49, 0.39), 1.0, 0.35)
    shader = steel.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Anisotropic"].default_value = 0.994
    tangent = steel.node_tree.nodes.new("ShaderNodeTangent")
    tangent.direction_type = "RADIAL"
    tangent.axis = "Z"
    tangent.location = (-265, -540)
    steel.node_tree.links.new(tangent.outputs[0], shader.inputs["Tangent"])
    # The cutter leaves very fine concentric grooves in the turned faces.
    tree = steel.node_tree
    grooves = tree.nodes.new("ShaderNodeTexWave")
    grooves.location = (-620, -100)
    grooves.wave_type = "RINGS"
    grooves.rings_direction = "Z"
    grooves.inputs["Scale"].default_value = 13.0
    coords = tree.nodes.new("ShaderNodeTexCoord")
    coords.location = (-1110, -100)
    center = tree.nodes.new("ShaderNodeVectorMath")
    center.location = (-865, -100)
    center.operation = "SUBTRACT"
    center.inputs[1].default_value = (0.5, 0.5, 0.5)
    tree.links.new(coords.outputs["Generated"], center.inputs[0])
    tree.links.new(center.outputs[0], grooves.inputs["Vector"])
    polish = tree.nodes.new("ShaderNodeMapRange")
    polish.location = (-340, -115)
    polish.inputs["To Min"].default_value = 0.32
    polish.inputs["To Max"].default_value = 0.38
    tree.links.new(grooves.outputs["Fac"], polish.inputs[0])
    tree.links.new(polish.outputs[0], shader.inputs["Roughness"])
    bright = _material("Diamond-cut rim", (0.55, 0.455, 0.335), 0.98, 0.19)
    # Axle shaft, drive recess, turned face, bevelled shoulder and gasket.
    profile = [
        (0.001, 0.14, 0),
        (0.107, 0.14, 0),
        (0.115, 0.19, 1),
        (0.146, 0.244, 2),
        (0.18, 0.256, 2),
        (0.215, 0.268, 3),
        (0.225, 0.237, 2),
        (0.24, 0.126, 1),
        (0.245, 0.1, 0),
        (0.261, 0.1, 0),
        (0.263, 0.208, 1),
        (0.28, 0.236, 2),
        (0.303, 0.241, 2),
        (0.307, 0.236, 3),
    ]
    for i in range(24):
        r = 0.31 + 0.59 * i / 23
        profile.append((r, 0.237 - 0.056 * (r - 0.31) + (-1) ** i * 0.00115, 3))
    profile.extend(
        [
            (0.91, 0.201, 3),
            (0.926, 0.205, 2),
            (0.944, 0.2, 2),
            (0.976, 0.184, 2),
            (0.994, 0.155, 2),
            (1.0, 0.106, 1),
            (0.978, 0.082, 1),
            (0.968, 0.057, 0),
            (1.05, 0.056, 0),
            (1.101, 0.036, 1),
            (1.12, -0.035, 1),
            (1.12, -0.31, 0),
        ]
    )
    positions = (
        ("Pivot axle", 1191.8, 208, 27.8),
        ("Shield lock", 1135, 216.5, 11.1),
        ("Tear-off anchor", 1149.7, 293, 11.5),
        ("Detent", 1126, 375, 10.8),
    )
    for name, x, y, r in positions:
        if name == "Detent":
            p, n = helmet.point(x, y), helmet.normal(x, y)
            _lathe(
                scene,
                "Detent / seat",
                p,
                n,
                0.166,
                [
                    (0.49, -0.2, 0),
                    (0.62, -0.06, 0),
                    (0.65, 0.032, 0),
                    (0.70, 0.064, 0),
                    (0.77, 0.066, 0),
                    (0.84, 0.038, 0),
                    (0.92, -0.005, 0),
                    (0.98, -0.04, 0),
                    (1.0, -0.14, 0),
                ],
                [helmet.paint()],
            )
            p += n * 0.014
        else:
            n = _normal(_angle(x, y), y)
            p = _uv(x, y, 0.9)
        # The smaller fixing heads have a steeper countersink than the broad axle.
        turning = profile if r > 20 else [(a, b + 0.137 * max(0, 0.91 - a), m) for a, b, m in profile]
        _lathe(scene, name, p, n, r * 0.01, turning, [seal, edge, bright, steel])


def _bevel(scene):
    # The exposed edge of the optical coating turns down into the cheek.
    gold = _material("Iridium lens rim", (0.42, 0.22, 0.06), 0.86, 0.27)
    rows = []
    for i in range(81):
        v = sin(pi * i / 160)
        p = _lens(1, v)
        n = _normal(_end(v), 310 - 100 * p.z)
        tangent = _lens(1, min(1, v + 0.001)) - _lens(1, max(0, v - 0.001))
        across = n.cross(tangent).normalized()
        w = 0.001 + 0.038 * v**5
        profile = [
            (-0.65, -0.2),
            (-0.53, 0.02),
            (-0.41, 0.11),
            (-0.21, 0.18),
            (0.16, 0.17),
            (0.35, 0.11),
            (0.47, 0.02),
            (0.57, -0.3),
            (0.57, -0.8),
        ]
        rows.append([p + w * (across * a + n * h) for a, h in profile])
    _grid(scene, "Visor / Lens bevel", rows, gold)


def _latch(scene, trim):
    # Upper flange, press face, thumb lip and rolled edges.
    stations = [
        (387.0, 788.0, 808.0, -5),
        (387.0, 788.0, 808.0, 6),
        (387.5, 787.0, 808.0, 8),
        (389.0, 786.0, 807.0, 9),
        (393.0, 785.0, 805.0, 11),
        (395.0, 784.0, 803.0, 11),
        (396.0, 784.0, 802.0, 9.5),
        (398.0, 783.0, 801.0, 9.2),
        (407.0, 782.0, 799.0, 12.5),
        (415.0, 781.5, 797.0, 17.8),
        (417.0, 782.0, 796.0, 18.5),
        (418.0, 783.0, 795.0, 17.6),
        (418.0, 784.0, 795.0, 12),
        (415.0, 786.0, 796.0, 0),
    ]
    profile = [
        (0, -17),
        (0, -3),
        (0.03, -1),
        (0.07, -0.2),
        (0.12, 0),
        (0.35, 0),
        (0.68, 0),
        (0.9, 0),
        (0.96, -0.5),
        (0.99, -2),
        (1, -4),
        (1, -26),
    ]
    rows = []
    for y, left, right, height in stations:
        row = []
        for u, d in profile:
            x = left + (right - left) * u
            surface = _uv(x, y - 1.4 * u, 0)
            surface.y -= (height + d) * 0.01
            row.append(surface)
        rows.append(row)
    _grid(scene, "Visor / Thumb catch", rows, trim)


def _cards(scene):
    # The metal hardware catches two long studio cards. Link locally so the
    # entire optical sweep remains available for the tunnel environment.
    group = bpy.data.collections.new("Visor / Fastener glints")
    for obj in scene.objects:
        if (
            obj.type == "MESH"
            and obj.name.startswith("Visor / ")
            and "seat" not in obj.name
            and "carrier" not in obj.name
        ):
            group.objects.link(obj)
    for name, offset, w, h, power in (
        ("Axle / fill", (5.15, -5.6, 2.88), 1.25, 0.35, 136),
        ("Axle / edge", (6.35, -3.84, -1.01), 1.23, 0.3, 57),
    ):
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size, light.size_y = w, h
        light.energy = power
        light.color = (1.0, 0.948, 0.84)
        obj = bpy.data.objects.new(name, light)
        obj.visible_diffuse = False
        scene.collection.objects.link(obj)
        obj.location = Vector((3.8, -2.5, 0.55)) + Vector(offset)
        obj.rotation_euler = (-Vector(offset)).to_track_quat("-Z", "Y").to_euler()
        obj.light_linking.receiver_collection = group


def build(scene):
    mirror = _material("Smoked optical mirror", (0.22, 0.20, 0.18), 1.0, 0.032, 0.35)
    rows = [[_lens(i / 256, sin(pi * j / 160)) for i in range(257)] for j in range(81)]
    obj = _grid(scene, "Visor • shield", rows, mirror)
    trim = _material("Graphite anodizing", (0.019, 0.017, 0.016), 0.61, 0.31, 0.19)
    edge = _material("Warm polished bevel", (0.18, 0.15, 0.115), 0.92, 0.22)
    seal = _material("Elastomer", (0.006, 0.005, 0.004), 0.05, 0.55)
    _hardware(scene, trim, edge, seal)
    _fasteners(scene, edge, seal)
    _bevel(scene)
    _latch(scene, trim)
    _cards(scene)
    return obj
