"""The lacquered shell and shared CAD surface for the Pit Pass helmet.

Coordinates of the stations are in hundredths of a Blender unit, registered to
the reference camera. Public surface helpers return world-space Vectors.
"""

import math
from bisect import bisect_right
from functools import lru_cache
from math import cos, pi, sin, sqrt

import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree

# level of the nose, left and right radii limits, fore/aft radius.
# Levels are interpolated in sqrt(h) at the dome, preserving a smooth apex.
_STATIONS = (
    (16, 1050, 1050, 0),
    (22, 991, 1109, 55),
    (35, 949, 1151, 96),
    (65, 892, 1205, 147),
    (105, 847, 1248, 185),
    (150, 814, 1274, 209),
    (187, 798, 1286, 224),
    (221, 787, 1296, 236),
    (265, 778, 1305, 246),
    (315, 770, 1310, 251),
    (365, 762, 1309, 251),
    (390, 758, 1307.5, 249.5),
    (401, 756, 1307, 249),
    (408, 749, 1306, 250.4),
    (414, 747, 1305.5, 251.5),
    (430, 748, 1303, 253),
    (451, 752, 1301, 251),
    (481, 760, 1295, 245),
    (515, 771, 1285, 238),
    (530, 773, 1277, 236),
    (544, 772, 1273, 238),
    (553, 774, 1271, 238),
)
YAW = 1.04
CROWN = 16.0
BASE = 553.0
SEGMENTS = 360  # Also sets the topology of the adjoining carbon rim.


def _smooth(x):
    x = min(1, max(0, x))
    return x * x * (3 - 2 * x)


def _cubic(data):
    """Precompute piecewise Hermite polynomials through the loft stations."""
    xs = [sqrt(s[0] - CROWN) for s in data]
    slopes = []
    for n in range(len(data)):
        i, j = max(0, n - 1), min(len(data) - 1, n + 1)
        slopes.append([(v - u) / (xs[j] - xs[i]) for u, v in zip(data[i][1:], data[j][1:])])
    polys = []
    for n in range(len(xs) - 1):
        h = xs[n + 1] - xs[n]
        cols = []
        for a, b, m, k in zip(data[n][1:], data[n + 1][1:], slopes[n], slopes[n + 1]):
            cols.append((a, m, (3 * (b - a) / h - 2 * m - k) / h, (2 * (a - b) / h + m + k) / (h * h)))
        polys.append(cols)
    return xs, polys


_KNOTS, _COEFS = _cubic(_STATIONS)


@lru_cache(maxsize=4096)
def _station(level):
    h = sqrt(max(0, level - CROWN))
    i = min(len(_COEFS) - 1, bisect_right(_KNOTS, h) - 1)
    t = h - _KNOTS[i]
    left, right, ry = (a + t * (b + t * (c + t * d)) for a, b, c, d in _COEFS[i])
    return (
        (left + right) * 0.5,
        (right - left) * 0.5,
        ry * 1.08,
        _smooth((level - 45) / 220),
        _smooth((level - 290) / 260),
    )


def _surface(angle, level):
    """Projected station x,y and depth. The chin drops and tapers forward."""
    cx, rx, ry, pitch, chin = _station(level)
    q = angle - YAW
    s, c = sin(q), cos(q)
    x, d = cx + rx * s, -ry * c
    dx = rx * (s + sin(YAW))
    dd = ry * (cos(YAW) - c)
    y = level - (0.101 * pitch + 0.117 * chin) * dx + (0.042 * pitch - 0.083 * chin) * dd
    y -= chin * 17 * math.exp(-((s + 1) * 10.5))
    # Blend towards a low nose and swept neck cut at the bottom of the shell.
    lip = _smooth((level - 410) / (BASE - 410))
    cut = 491.5 - 46.5 * s + (17 + 20 * s * s) * c * c * (1 - 0.69 * _smooth(-c))
    cut -= 33 * s * c * (1 - 0.58 * _smooth(s))
    y += lip * (cut + level - BASE - y)

    # The chin bar has a crisp mould line below the gasket, a central
    # reinforcing spine between the four ducts, and a rolled return.
    relief = 0
    az = abs(math.remainder(angle, math.tau))
    if level > 350:
        edge = level - (427 - 5 * _smooth(az / 0.78) - 34 * _smooth((az - 1) / 0.73))
        strength = _smooth((1.75 - az) / 0.36) * (0.26 + 0.74 * _smooth((1 + s) * 4.5))
        relief -= strength * 4.1 * math.exp(-(((edge + 9) / 8) ** 2))
        relief += strength * 3.1 * _smooth((edge + 5) / 6) * _smooth((30 - edge) / 29)
        spine = _smooth((level - 390) / 34) * _smooth((BASE - level) / 17)
        relief += 5.4 * math.exp(-((az / 0.094) ** 4)) * spine
        belt = BASE - level
        if level > 430:
            relief -= 2.0 * math.exp(-(((belt - 24) / 20) ** 2))
            relief += 0.7 * _smooth((21 - belt) / 14) * _smooth(belt / 7)
    # Swept aerodynamic channel running down from the temporal bulge.
    if level > 95:
        flank = az - 2.12 - 0.10 * _smooth((level - 210) / 290)
        relief -= (
            1.85 * math.exp(-((flank / 0.071) ** 2)) * _smooth((level - 95) / 170) * _smooth((BASE - level) / 17)
        )
    return x + s * relief, y, d - c * relief


def _xyz(angle, level):
    x, y, d = _surface(angle, level)
    return Vector(((x - 775) * 0.01, d * 0.01, (310 - y) * 0.01))


def ring_normal(angle, level):
    """Outward shell normal at unwrapped angle & level."""
    if level <= CROWN + 0.001:
        return Vector((0, 0, 1))
    du = _xyz(angle + 0.0001, level) - _xyz(angle - 0.0001, level)
    dv = _xyz(angle, level - 0.003) - _xyz(angle, level + 0.003)
    return du.cross(dv).normalized()


def ring(angle, level, offset=0.0):
    """World position for radians about chin centre, nose level and normal lift."""
    pos = _xyz(angle, level)
    if offset:
        pos += ring_normal(angle, level) * offset
    return pos


@lru_cache(maxsize=1)
def _index():
    """Seed the numerical inverse with points on the visible half of the shell."""
    candidates = []
    for j in range(160):
        h = CROWN + (BASE - CROWN) * ((j + 1) / 160) ** 1.5
        for i in range(160):
            a = YAW + pi * (i / 159 - 0.5)
            x, y, _ = _surface(a, h)
            candidates.append(((x, y, 0), (a, h)))
    tree = KDTree(len(candidates))
    for i, (co, _) in enumerate(candidates):
        tree.insert(co, i)
    tree.balance()
    return tree, candidates


@lru_cache(maxsize=65536)
def params(x, y):
    """Recover the two surface parameters for a visible reference pixel."""
    tree, candidates = _index()
    a, h = candidates[tree.find((x, y, 0))[1]][1]
    # Newton iterations refine the location. Keep the closest point when a
    # pinstripe terminates just beyond the projected silhouette.
    best = (float("inf"), a, h)
    for _ in range(10):
        u, v, _ = _surface(a, h)
        dx, dy = x - u, y - v
        err = dx * dx + dy * dy
        if err < best[0]:
            best = (err, a, h)
        if err < 1e-10:
            break
        x1, y1, _ = _surface(a + 0.00001, h)
        x2, y2, _ = _surface(a, h + 0.001)
        det = (x1 - u) * (y2 - v) - (y1 - v) * (x2 - u)
        if abs(det) < 1e-14:
            break
        da = 0.00001 * (dx * (y2 - v) - dy * (x2 - u)) / det
        dh = 0.001 * (dy * (x1 - u) - dx * (y1 - v)) / det
        a = min(YAW + pi * 0.5, max(YAW - pi * 0.5, a + max(-0.15, min(0.15, da))))
        h = min(BASE, max(CROWN + 0.00001, h + max(-10, min(10, dh))))
    return best[1:]


def normal(x, y):
    return ring_normal(*params(x, y))


def point(x, y, offset=0.0):
    return ring(*params(x, y), offset)


def paint():
    name = "01  /  Signal yellow · two-stage urethane"
    mat = bpy.data.materials.get(name)
    if mat:
        return mat
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.diffuse_color = (1.0, 0.435, 0.001, 1)
    shader = mat.node_tree.nodes["Principled BSDF"]
    shader.inputs["Base Color"].default_value = mat.diffuse_color
    shader.inputs["Metallic"].default_value = 0.10
    shader.inputs["Roughness"].default_value = 0.196
    shader.inputs["Coat Weight"].default_value = 0.82
    shader.inputs["Coat Roughness"].default_value = 0.039
    shader.inputs["Coat IOR"].default_value = 1.49
    return mat


def build(scene):
    # Increase vertical resolution near the crown, visor seal and rolled edge.
    levels = [CROWN + (BASE - CROWN) * (i / 188) ** 1.55 for i in range(1, 189)]
    levels = sorted(set(levels + [*range(390, 436, 2), *range(518, 553, 2)]))
    verts = [_xyz(0, CROWN)]
    faces = []
    for j, level in enumerate(levels):
        start = len(verts)
        for i in range(SEGMENTS):
            verts.append(_xyz(2 * pi * i / SEGMENTS, level))
            a = start + i
            b = start + (i + 1) % SEGMENTS
            if not j:
                faces.append((0, a, b))
            else:
                faces.append((a - SEGMENTS, a, b, b - SEGMENTS))
    mesh = bpy.data.meshes.new("Pit Pass · compound shell loft")
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    mesh.polygons.foreach_set("use_smooth", [True] * len(faces))
    mesh.materials.append(paint())
    obj = bpy.data.objects.new("01  /  Monocoque · yellow", mesh)
    scene.collection.objects.link(obj)
    return obj
