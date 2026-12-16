"""The Pit Pass speed lines, drawn on fives in Blender Grease Pencil."""

from functools import cache
from math import pi, sin
from random import Random

import bpy
import numpy as np


@cache
def _ink(hex_color):
    def linear(value):
        c = value / 255
        return c / 12.92 if c < 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return tuple(map(linear, bytes.fromhex(hex_color))) + (1.0,)


def _paper(scene):
    """Fine, unlit tooth under the drawing. Keep the left side clear for type."""
    mesh = bpy.data.meshes.new("Paper")
    mesh.from_pydata([(-9, 10, -4), (9, 10, -4), (9, 10, 4), (-9, 10, 4)], [], [(0, 1, 2, 3)])
    scene.collection.objects.link(bpy.data.objects.new("Carbon black • tooth", mesh))
    paper = bpy.data.materials.new("Black stock")
    mesh.materials.append(paper)
    paper.use_nodes = True
    nodes, links = paper.node_tree.nodes, paper.node_tree.links
    nodes.clear()
    noise = nodes.new("ShaderNodeTexNoise")
    noise.location = (-600, 0)
    noise.inputs["Scale"].default_value = 320
    noise.inputs["Detail"].default_value = 4
    ramp = nodes.new("ShaderNodeValToRGB")
    ramp.location = (-340, 0)
    ramp.color_ramp.elements[0].color = _ink("080807")
    ramp.color_ramp.elements[1].color = _ink("121110")
    links.new(noise.outputs["Fac"], ramp.inputs[0])
    emission = nodes.new("ShaderNodeEmission")
    emission.location = (0, 0)
    links.new(ramp.outputs[0], emission.inputs["Color"])
    out = nodes.new("ShaderNodeOutputMaterial")
    out.location = (240, 0)
    links.new(emission.outputs[0], out.inputs[0])


def _tip(name, seed, dry):
    """Pack a reusable alpha mask for the rake of bristles."""
    h, w = 384, 1536
    rng = np.random.default_rng(seed)

    def noise(ny, nx):
        # The tip tiles lengthwise. Separate fibres drag at different rates.
        cells = rng.standard_normal((ny + 1, nx))
        x, y = np.arange(w) * nx / w, np.arange(h)[:, None] * ny / h
        ix, iy = x.astype(int), y.astype(int)
        a = cells[:, ix] + (cells[:, (ix + 1) % nx] - cells[:, ix]) * (x - ix)
        return a[iy, np.arange(w)] * (1 - y + iy) + a[iy + 1, np.arange(w)] * (y - iy)

    edge = np.abs(np.linspace(-1, 1, h)[:, None])
    grain = noise(36, 3) * 0.065 + noise(190, 9) * 0.078 + noise(304, 101) * 0.05
    grain += noise(97, 63) * 0.044 + noise(h, w) * 0.08
    load = 0.655 - edge + grain * (1.97 if dry else 1.34)
    if dry:
        load -= 0.23
    # The unpainted tooth of the paper breaks up even the opaque center.
    load -= np.maximum(0, noise(232, 224) - 1.11) ** 1.1 * 0.93
    pixels = np.ones((h, w, 4), np.float32)
    pixels[:, :, 3] = np.clip(load * 14, 0, 1) * np.clip(10 * (1 - edge), 0, 1)
    texture = bpy.data.images.new(name, w, h, alpha=True)
    texture.pixels.foreach_set(pixels.ravel())
    texture.update()
    texture.pack()
    return texture


def _brush(gp, name, tip=None, size=0):
    mat = bpy.data.materials.new(name)
    bpy.data.materials.create_gpencil_data(mat)
    style = mat.grease_pencil
    style.color = _ink("fd800e")
    if tip:
        style.stroke_style = "TEXTURE"
        style.stroke_image = tip
        style.mix_stroke_factor = 1
        style.pixel_size = size
    gp.materials.append(mat)


class _Cel:
    """Collect pressure and pigment per point, then write the drawing in one batch."""

    def __init__(self):
        self.sizes, self.brushes = [], []
        self.positions, self.radius, self.opacity, self.colors = [], [], [], []

    def line(self, brush, points):
        self.sizes.append(len(points))
        self.brushes.append(brush)
        for x, y, r, color, alpha in points:
            self.positions.extend(((x - 775) * 0.01, 9.0, (310 - y) * 0.01))
            self.radius.append(r * 0.01)
            self.colors.extend(color)
            self.opacity.append(alpha)

    def write(self, layer, frame):
        drawing = layer.frames.new(frame).drawing
        drawing.add_strokes(self.sizes)

        def field(name, data_type, attr, data, domain="POINT"):
            prop = drawing.attributes.get(name) or drawing.attributes.new(name, data_type, domain)
            prop.data.foreach_set(attr, np.asarray(data, dtype=np.int32 if data_type == "INT" else np.float32))

        field("position", "FLOAT_VECTOR", "vector", self.positions)
        field("radius", "FLOAT", "value", self.radius)
        field("opacity", "FLOAT", "value", self.opacity)
        field("vertex_color", "FLOAT_COLOR", "color", self.colors)
        field("material_index", "INT", "value", self.brushes, "CURVE")
        drawing.tag_positions_changed()


def _sweep(cel, rng, a, b, radius, bow, colors, strength=1, dry=False):
    """One load across the card. The heel drags, then a few loose hairs catch."""
    x, y = a
    dx, dy = b[0] - x, b[1] - y
    length = (dx * dx + dy * dy) ** 0.5
    ux, uy = dx / length, dy / length
    c1, c2, c3 = map(_ink, colors.split())

    def path(t, lateral):
        z = bow * 4 * t * (1 - t) + lateral
        return x + t * dx - z * uy, y + t * dy + z * ux

    def gradient(t):
        t = min(1, max(0, t))
        low, high, fac = (c1, c2, t * 2) if t < 0.5 else (c2, c3, t * 2 - 1)
        return tuple(lo + fac * (hi - lo) for lo, hi in zip(low, high))

    # The point and flared belly of the brush have different pressure curves.
    lead = min(0.5, 3.7 * radius / length)

    def pressure(t):
        return max(0.01, min(1, t / lead, (1 - t) / 0.2)) ** 0.83

    marks = []
    for i in range(33):
        t = i / 32
        r = radius * pressure(t) * rng.uniform(0.975, 1.025)
        marks.append((*path(t, rng.uniform(-0.48, 0.48)), r, gradient(t), strength))
    cel.line(2 if dry else 1, marks)

    for _ in range(round(radius * 1.04)):
        t0 = rng.uniform(-0.08, 0.85)
        span = min(1 - t0, rng.uniform(30, 230) / length)
        side = rng.choice((-1, 1)) * rng.uniform(0.4, 0.95) * radius
        tilt = rng.uniform(-0.1, 0.1) * length * span
        r = rng.uniform(0.4, 1.4) ** 2
        alpha = rng.uniform(0.22, 0.95) * strength
        marks = []
        for i in range(8):
            u = i / 7
            t = t0 + u * span
            v = side * max(0.2, pressure(t)) + tilt * (u - 0.5) + rng.uniform(-0.9, 0.9)
            marks.append((*path(t, v), r * sin(pi * u) * rng.uniform(0.1, 1.4), gradient(t), alpha))
        cel.line(0, marks)


def _scrape(cel, rng, a, b, width, amount, inks):
    """Pull some of the wet pigment back off in clumps at the end of a stroke."""
    x, y = a
    dx, dy = b[0] - x, b[1] - y
    colors = list(map(_ink, inks.split()))
    for _ in range(amount):
        off = rng.uniform(-width, width)
        t = rng.uniform(-0.06, 0.88)
        length = rng.uniform(0.08, 0.47) * (1 - t)
        slope = rng.uniform(-0.075, 0.075)
        r = rng.uniform(0.45, 2.55) * min(1, (1 - t) * 1.57)
        color = rng.choice(colors)
        for hair in range(rng.randint(2, 4)):
            drag = rng.uniform(0.7, 1.31)
            radius = r if not hair else r * rng.uniform(0.12, 0.43)
            v = off + (rng.uniform(-3, 3) if hair else 0)
            line = []
            for j in range(9):
                u = j / 8
                d = t + length * u * drag
                px, py = x + dx * d, y + dy * d + v + slope * dx * (d - t)
                size = radius * (1.0 - u) ** 0.52 * rng.uniform(0.32, 1.07)
                line.append((px, py + rng.uniform(-0.6, 0.6), size, color, rng.uniform(0.44, 1)))
            cel.line(0, line)


def _flicks(cel, rng, start, end, scatter, amount, inks):
    """Dry pigment breaks into little chips with the direction of travel."""
    x, y = start
    dx, dy = end[0] - x, end[1] - y
    colors = list(map(_ink, inks.split()))
    for _ in range(amount):
        t = rng.random()
        px, py = x + dx * t, y + dy * t + rng.gauss(0, scatter)
        r = 0.4 + rng.random() ** 6 * 0.72
        if rng.random() < 0.028:
            r *= rng.uniform(2, 5)
        extent = r * rng.uniform(1, 6)
        alpha = rng.uniform(0.32, 0.97)
        color = rng.choice(colors)
        slope = dy / dx + rng.uniform(-0.24, 0.23)
        cel.line(
            0,
            [
                (px - extent, py - extent * slope, r * 0.1, color, alpha),
                (px, py, r, color, alpha),
                (px + extent * 0.6, py + extent * slope * 0.6, r * 0.22, color, alpha),
            ],
        )


def _pose(layers, i):
    rng = Random(264 + i * 37)
    frame = i * 5 + 1
    base, flames, spatter = (_Cel() for _ in layers)

    # Keep the diagonal composition while changing the rake and the dry ends.
    def shift(n):
        return rng.uniform(-n, n) if i else 0

    upper, main, tail = shift(44), shift(32), shift(31)
    _sweep(base, rng, (606, 321 + upper), (1255, -210), 131, 1, "180d09 650f09 380605")
    _sweep(base, rng, (315, 722), (1610, -140), 181, -20, "130c09 840f06 8b1004")
    _sweep(base, rng, (503, 795), (1770, 8), 249, -18, "390807 570904 bd2909")
    _sweep(base, rng, (233, 717 + main), (1590, -56), 95, -7, "240805 970d04 f0420a")
    _sweep(base, rng, (553, 386 + upper), (1122, -74), 58, -3, "150908 9b0904 e23209", dry=True)
    _sweep(base, rng, (431, 746), (1544, 86 + tail), 78, -9, "520903 ce1d05 f94702")
    _sweep(base, rng, (585, 731), (1502, 169 + tail), 87, -1, "300404 470503 460601", dry=True)
    base.write(layers[0], frame)

    _sweep(flames, rng, (580 + shift(48), 304 + upper), (1126, -100), 47, -11, "ff8500 d23400 950f01", dry=True)
    _sweep(flames, rng, (664 + shift(37), 240 + upper), (1110, -93), 24, -3, "ff7e03 e63603 a80b00", 0.8)
    _sweep(flames, rng, (756, 86 + upper), (1095 + shift(72), -149), 10, -3, "ec8402 fe6b0a ef3f04", dry=True)
    _sweep(flames, rng, (318 + shift(33), 732 + tail), (1527, 24), 39, -16, "c62901 ff5705 ff9c02")
    _sweep(flames, rng, (417 + shift(35), 657 + tail), (905, 351), 36, -7, "812004 f95506 ff9a02", dry=True)
    _sweep(flames, rng, (484 + shift(45), 692 + tail), (1538, 98), 51, -6, "620400 c90800 d02d02")
    _sweep(flames, rng, (504, 689 + tail), (960, 455), 30, -5, "300a08 400402 9a0a02", dry=True)
    _sweep(flames, rng, (759, 740 + tail), (1520, 166), 39, -2, "590805 f65e06 e43101")
    _sweep(flames, rng, (344 + shift(38), 607 + main), (1551, -40), 49, -39, "ef8203 ffaf04 ff9902")
    _sweep(flames, rng, (378 + shift(42), 574 + main), (920, 226), 38, -6, "fba605 ffbe08 ff9802", 0.76, dry=True)
    _sweep(flames, rng, (451 + shift(30), 454 + main), (777, 252 + main), 7.5, 2, "f88006 ffa903 b62900", dry=True)
    _sweep(
        flames,
        rng,
        (225 + shift(38), 637 + main),
        (594, 405 + main),
        10,
        -5,
        "a54703 ffa403 f88006",
        0.68,
        dry=True,
    )
    _scrape(flames, rng, (540, 324 + upper), (849, 125 + upper), 20, 22, "0e0b09 1d0c08 350b06")
    _scrape(flames, rng, (302, 609 + main), (615, 423 + main), 26, 34, "0d0d0d 0e0906 1d0c06")
    _scrape(flames, rng, (308, 620 + main), (552, 486 + main), 19, 24, "100b0a 2b0d04 430b04")
    _scrape(flames, rng, (351, 696 + tail), (586, 546 + tail), 14, 23, "280808 3c0e02 720a04")
    _scrape(flames, rng, (454, 614 + tail), (838, 428 + tail), 18, 16, "9f0b02 de2004 f74502")
    _scrape(flames, rng, (460, 594 + tail), (916, 329 + tail), 9, 16, "ff7b00 ff6700 fea107")
    _scrape(flames, rng, (218, 639 + main), (473, 474 + main), 9, 22, "0e0b09 0e0c08 190c01")
    _scrape(flames, rng, (422, 472 + main), (617, 342 + main), 8, 12, "0e0b09 200c08 130c08")
    flames.write(layers[1], frame)

    _flicks(spatter, rng, (506, 308 + upper), (981, -54), 26, 445, "bb3903 fd8203 fc9d01 511405")
    _flicks(spatter, rng, (192, 620 + main), (747, 288), 27, 443, "ff9703 feae08 f76802 6a1402")
    _flicks(spatter, rng, (360, 623 + main), (981, 228), 36, 362, "490904 160b05 511102 8c1a04")
    _flicks(spatter, rng, (356, 745 + tail), (874, 393), 53, 218, "ff5500 f85b03 560400 240603")
    _flicks(spatter, rng, (573, 350 + upper), (916, 119), 22, 264, "a41105 b70b02 ec3300 1b0a02")
    # Consecutive cuts carry chips rearward, then the next burst replaces them.
    beat = i % 5
    _flicks(
        spatter,
        rng,
        (487 + 62 * beat, 392 - 46 * beat),
        (624 + 62 * beat, 291 - 46 * beat),
        19,
        36,
        "ff9104 ffb60a",
    )
    _flicks(
        spatter,
        rng,
        (283 + 46 * beat, 577 - 33 * beat),
        (409 + 46 * beat, 492 - 33 * beat),
        13,
        31,
        "ff8303 ffac08",
    )
    # A couple of hot, solid glints break clear of the spray.
    for x, y in (
        (302 + 34 * beat, 565 - 25 * beat),
        (514 + 60 * beat, 370 - 43 * beat),
        (660 + 39 * beat, 170 - 27 * beat),
    ):
        x, y = x + shift(12), y + shift(16)
        amber = _ink("ffa50b")
        cel_size = rng.uniform(2, 3.5)
        spatter.line(
            0, [(x - 6, y + 4, 0.15, amber, 0.91), (x, y, cel_size, amber, 1), (x + 4, y - 4, 0.46, amber, 1)]
        )
    spatter.write(layers[2], frame)


def build(scene):
    # Keep flecks crisp and the five-frame holds free of motion blur.
    settings = scene.grease_pencil_settings
    settings.aa_samples = 1
    settings.antialias_threshold_render = 0
    settings.motion_blur_steps = 0
    _paper(scene)
    gp = bpy.data.grease_pencils.new("Redline • cels")
    scene.collection.objects.link(bpy.data.objects.new("Redline • Grease Pencil", gp))
    _brush(gp, "Nib")
    _brush(gp, "Loaded flat", _tip("Flat • bristles", 22, False), 2890)
    _brush(gp, "Dry rake", _tip("Rake • bristles", 57, True), 1730)
    layers = [gp.layers.new(name, set_active=True) for name in ("Oxblood", "Vermilion & chrome yellow", "Flecks")]
    for layer in layers:
        layer.use_lights = False
    for i in range(20):
        _pose(layers, i)
    for layer in layers:
        layer.frames.copy(1, 101, instance_drawing=True)
