"""A windblown, bias-cut checker for the right edge of the Pit Pass."""

from math import cos, sin, tau

import bpy
import numpy as np
from mathutils import Vector


def _satin():
    mat = bpy.data.materials.new("Chequer • champagne & ink satin")
    mat.use_nodes = True
    nodes, link = mat.node_tree.nodes, mat.node_tree.links.new
    bsdf = nodes["Principled BSDF"]
    bsdf.location = 280, 80
    nodes["Material Output"].location = 600, 80

    def node(kind, x, y):
        n = nodes.new(kind)
        n.location = x, y
        return n

    # Dye and weave use the fabric coordinates so they follow every crease.
    uv = node("ShaderNodeTexCoord", -1340, 50).outputs["UV"]
    dye = node("ShaderNodeTexChecker", -820, 300)
    dye.label = "1 cell per panel"
    dye.inputs["Scale"].default_value = 1.0
    dye.inputs["Color2"].default_value = (0.0015, 0.0011, 0.0006, 1.0)
    dye.inputs["Color1"].default_value = (0.99, 0.736, 0.431, 1.0)
    link(uv, dye.inputs["Vector"])
    bsdf.inputs["Roughness"].default_value = 0.38
    shine = node("ShaderNodeMath", -442, 490)
    shine.label = "Satin finish on undyed panels"
    shine.operation = "MULTIPLY_ADD"
    shine.inputs[1].default_value = 0.45
    shine.inputs[2].default_value = 0.16
    link(dye.outputs["Fac"], shine.inputs[0])
    link(shine.outputs[0], bsdf.inputs["Specular IOR Level"])
    bsdf.inputs["Sheen Weight"].default_value = 0.085
    bsdf.inputs["Sheen Roughness"].default_value = 0.42
    bsdf.inputs["Sheen Tint"].default_value = (0.76, 0.583, 0.417, 1.0)
    bsdf.inputs["Anisotropic"].default_value = 0.49

    # Two crossed yarns, broken up with a little unevenness in the yarn.
    fuzz = node("ShaderNodeTexNoise", -810, -510)
    fuzz.inputs["Scale"].default_value = 99.0
    fuzz.inputs["Detail"].default_value = 1.0
    link(uv, fuzz.inputs["Vector"])
    weave = node("ShaderNodeMath", -485, -180)
    weave.operation = "MULTIPLY"
    for i, axis in enumerate(("X", "Y")):
        yarn = node("ShaderNodeTexWave", -810 if i == 0 else -1030, -40 - 115 * i)
        yarn.bands_direction = axis
        yarn.inputs["Scale"].default_value = (12.2, 15.1)[i]
        yarn.label = ("Warp", "Weft")[i]
        link(uv, yarn.inputs["Vector"])
        link(yarn.outputs["Fac"], weave.inputs[i])
    slub = node("ShaderNodeMath", -270, -210)
    slub.operation = "MULTIPLY_ADD"
    slub.inputs[1].default_value = 1.6
    link(fuzz.outputs["Fac"], slub.inputs[0])
    link(weave.outputs[0], slub.inputs[2])
    weave_dye = node("ShaderNodeMixRGB", -22, 260)
    weave_dye.blend_type = "MULTIPLY"
    weave_dye.inputs[0].default_value = 0.56
    link(dye.outputs["Color"], weave_dye.inputs[1])
    link(slub.outputs[0], weave_dye.inputs[2])
    link(weave_dye.outputs[0], bsdf.inputs["Base Color"])
    bump = node("ShaderNodeBump", -40, -140)
    bump.inputs["Strength"].default_value = 0.38
    bump.inputs["Distance"].default_value = 0.0047
    link(slub.outputs[0], bump.inputs["Height"])
    link(bump.outputs[0], bsdf.inputs["Normal"])
    return mat


def _sail(scene):
    # Lens falloff is baked into this flag's cut. The luff is behind the helmet,
    # with ample overscan for even the most violent part of the gust.
    cols, rows = 137, 173
    u, v = np.meshgrid(np.linspace(-2.21, 6.0, cols), np.linspace(0, 9.25, rows))
    u, v = u.ravel(), v.ravel()
    u -= 0.22 * np.clip((-u - 1.2), 0, 1) * np.clip((3 - v) / 3, 0, 1)
    x = 6.74 + (1.01 + v * 0.013) * u - 0.238 * v - 0.0312 * v**2
    down = -3.16 - (0.486 - 0.018 * v) * u + 0.86 * v + 0.0085 * v**2
    depth = 5.1 + 0.20 * u - 0.081 * v - 0.09 * np.sin(1.24 * v + u)
    rest = np.column_stack((x, depth, -down))
    idx = np.arange(cols * rows).reshape(rows, cols)[:-1, :-1].ravel()
    faces = np.column_stack((idx, idx + cols, idx + cols + 1, idx + 1))
    mesh = bpy.data.meshes.new("Chequer • tension grid")
    mesh.from_pydata(rest.tolist(), [], faces.tolist())
    mesh.update()
    uv = mesh.uv_layers.new(name="Panels")
    coords = np.column_stack((u, v))[faces.ravel()].astype(np.float32)
    uv.data.foreach_set("uv", coords.ravel())
    mesh.polygons.foreach_set("use_smooth", np.ones(len(faces), dtype=bool))
    mesh.materials.append(_satin())
    flag = bpy.data.objects.new("Chequer • slipstream", mesh)
    scene.collection.objects.link(flag)
    flag.shape_key_add(name="Unloaded")

    # Each wave has two quadrature shape keys. Their sum is a travelling fold,
    # with an elliptical path in 3D so the checks compress as they turn away.
    # Integer harmonics close the loop exactly; the rig needs no frame script.
    tension = 0.46 + 0.54 * np.clip((u + 2.21) * 0.65, 0, 1)
    sweep = x - 6.0
    billow = 2.38 * sweep + 1.76 * down + 0.91 * np.sin(v * 1.12 - 0.25 * u)
    flute = 4.57 * sweep + 4.81 * down + 1.04 * np.sin(v * 1.75 + 0.22 * u)
    recoil = 1.52 * sweep - 1.26 * down + 0.56 * np.cos(2.1 * u + v)
    flutter = 7.51 * sweep + 6.31 * down + np.sin(u * 2.0 - v * 2.36)
    waves = [
        # name, phase, cycles, depth, lateral and vertical travel, envelope
        ("Gust", billow, 7, 0.375, 0.125, 0.177, tension),
        ("Diagonal folds", flute, 11, 0.112, 0.042, 0.042, tension * (0.8 + 0.27 * np.cos(v * 1.9))),
        ("Crosswind", recoil, 4, 0.278, -0.099, 0.092, tension),
        ("Flutter", flutter, 16, 0.043, 0.020, 0.016, tension * (0.65 + 0.33 * np.sin(u * 1.4 + v))),
    ]
    for name, phase, cycles, lift, dx, dz, envelope in waves:
        for trig, offset, axis in ((cos, 0, "I"), (sin, -tau / 4, "Q")):
            key = flag.shape_key_add(name=f"{name} · {axis}", from_mix=False)
            key.slider_min = -1
            lateral = np.sin(phase + offset) * envelope
            axial = np.cos(phase + offset) * envelope
            delta = np.column_stack((dx * lateral, -lift * axial, -dz * lateral))
            key.data.foreach_set("co", (rest + delta).astype(np.float32).ravel())
            # Guard frames cover the shutter on either side of the cut.
            for frame in range(-2, 103):
                key.value = trig(tau * cycles * ((frame + 63) % 100) / 100)
                key.keyframe_insert("value", frame=frame + 1)
            key.value = trig(tau * cycles * ((scene.frame_current + 62) % 100) / 100)
    return flag


def _softbox(scene, name, center, power, diameter, color):
    data = bpy.data.lights.new(name, "AREA")
    data.shape = "DISK"
    data.size = diameter
    data.color = color
    data.energy = power
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    obj.location = center
    obj.rotation_euler = (Vector((6.0, 5, 0)) - obj.location).to_track_quat("-Z", "Y").to_euler()


def build(scene):
    flag = _sail(scene)
    _softbox(scene, "Chequer • rake", (2.4, 1.2, 5.7), 715, 3.2, (1, 0.86, 0.71))
    _softbox(scene, "Chequer • sparkle", (7.8, 5.0, 5.9), 875, 1.1, (1, 0.92, 0.77))
    _softbox(scene, "Chequer • glint", (9.0, 5.4, -1.0), 590, 1.7, (1, 0.88, 0.72))
    _softbox(scene, "Chequer • edge", (8.5, 0.7, -1.6), 145, 3.7, (1, 0.9, 0.75))
    return flag
