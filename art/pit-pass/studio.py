"""Pit Pass camera, tabletop lighting and suspension animation."""

import math

import bpy
from mathutils import Matrix, Vector

CENTER = Vector((2.55, 0, 0))
FRAMES = 100
FPS = 25
WIDTH = 1550
HEIGHT = 620


def camera(scene):
    lens = bpy.data.cameras.new("Registration • 100 px per unit")
    lens.type = "ORTHO"
    lens.ortho_scale = 15.5
    lens.passepartout_alpha = 1.0
    lens.clip_end = 250
    cam = bpy.data.objects.new("Pit Pass • 5:2", lens)
    cam.location = (0, -24, 0)
    cam.rotation_euler = (math.pi / 2, 0, 0)
    scene.collection.objects.link(cam)
    scene.camera = cam
    return cam


def configure(scene, width=WIDTH, samples=16, paint=False, flag=False):
    scene.frame_start, scene.frame_end = 1, FRAMES
    scene.frame_set(1)
    render = scene.render
    render.engine = "CYCLES"
    render.compositor_device = "CPU"
    render.fps = FPS
    render.resolution_x, render.resolution_y = width, round(width * HEIGHT / WIDTH)
    render.resolution_percentage = 100
    render.film_transparent = not paint
    render.use_persistent_data = True
    render.use_motion_blur = not paint
    render.motion_blur_shutter = 0.3
    render.image_settings.file_format = "PNG"
    render.image_settings.color_mode = "RGB" if paint else "RGBA"
    render.image_settings.compression = 15
    render.filepath = "//frames/"
    c = scene.cycles
    c.samples = 1 if paint else samples
    c.use_adaptive_sampling = not paint
    c.adaptive_threshold = 0.025
    c.adaptive_min_samples = 6
    c.max_bounces, c.diffuse_bounces, c.glossy_bounces = 6, 3, 4
    c.transmission_bounces, c.transparent_max_bounces = 4, 6
    c.caustics_reflective = c.caustics_refractive = False
    c.sample_clamp_indirect = 15
    c.blur_glossy = 0.25
    c.use_denoising = not paint
    c.denoiser = "OPENIMAGEDENOISE"
    c.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    c.preview_samples = 24
    c.use_preview_denoising = True
    c.filter_width = 1.28
    scene.view_settings.view_transform = "Standard" if paint else "AgX"
    scene.view_settings.look = "None" if paint else "AgX - Medium High Contrast"
    scene.view_settings.exposure = 0
    world = bpy.data.worlds.new("Paddock • fill")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (1.0, 0.95, 0.88, 1)
    bg.inputs["Strength"].default_value = 0.1 if flag else 0.065
    scene.world = world
    return camera(scene)


def lights(scene, subjects=None):
    """Two large keys shape the lacquer. Long narrow strips draw glints on the curves."""
    group = bpy.data.collections.new("Studio • gold lacquer")
    scene.collection.children.link(group)
    receivers = None
    if subjects:
        receivers = bpy.data.collections.new("Rig • studio receivers")
        for ob in subjects:
            if ob.type in {"MESH", "CURVE", "SURFACE"} and not ob.name.startswith("Visor • shield"):
                receivers.objects.link(ob)

    def panel(name, offset, w, h, watts, tint, roll=0, gloss=1, diffuse=1):
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size, light.size_y = w, h
        light.energy, light.color = watts, tint
        light.specular_factor = gloss
        light.diffuse_factor = diffuse
        obj = bpy.data.objects.new(name, light)
        obj.visible_glossy = gloss > 0
        obj.visible_diffuse = diffuse > 0
        group.objects.link(obj)
        obj.location = CENTER + Vector(offset)
        aim = (-Vector(offset)).to_track_quat("-Z", "Y").to_matrix()
        obj.rotation_euler = (aim @ Matrix.Rotation(math.radians(roll), 3, "Z")).to_euler()
        if receivers:
            obj.light_linking.receiver_collection = receivers
        return obj

    white = (1.0, 0.95, 0.84)
    gold = (1.0, 0.75, 0.42)
    panel("Key • overhead book light", (-4, -4.2, 10), 5.85, 5.3, 860, white, gloss=0)
    panel("Fill • camera", (4, -10, 1), 9, 8, 835, (1.0, 0.91, 0.83), gloss=0)
    panel("Kicker • left", (-8, 3, 2), 1.3, 8, 800, gold, -12, gloss=0)
    panel("Return • nose", (-8, -6, 0), 6, 6, 284, white, gloss=0)
    panel("Bounce • asphalt", (-2.5, -2, -7), 8, 4, 115, (1.0, 0.76, 0.35), gloss=0)
    panel("Edge • near", (-7, 4.5, 2.3), 0.135, 8, 129, white, -14, diffuse=0.18)
    panel("Edge • rear", (7, 6.5, 2.7), 0.125, 10, 188, white, 6, diffuse=0.25)
    panel("Crown • sail", (0.8, 6, 8), 7.3, 0.155, 155, white, -10, diffuse=0.28)
    panel("Brow • flash", (0.05, -5.3, 7.7), 2.5, 0.27, 36, gold, 25, diffuse=0.15)
    panel("Jaw • strip", (5, -3, -4), 3.0, 0.14, 18, gold, 9, diffuse=0.1)


def suspension(scene, subjects):
    """Small rigid motions around the helmet's centre, all on integer harmonics."""
    root = bpy.data.objects.new("Chassis • suspension", None)
    scene.collection.objects.link(root)
    root.empty_display_type = "CIRCLE"
    root.empty_display_size = 0.7
    root.location = CENTER
    for subject in subjects:
        if subject.parent is None:
            subject.parent = root
            subject.matrix_parent_inverse = Matrix.Translation(-CENTER)
    for frame in range(-1, FRAMES + 4):
        a = math.tau * (frame - 1) / FRAMES
        s = math.sin
        root.location = CENTER + Vector(
            (
                0.026 * s(2 * a) + 0.012 * s(7 * a) + 0.003 * s(23 * a),
                0.015 * s(a),
                0.033 * s(3 * a) + 0.009 * s(13 * a) + 0.005 * s(22 * a),
            )
        )
        root.rotation_euler = (
            0.007 * s(3 * a) + 0.002 * s(15 * a),
            0.009 * s(2 * a) + 0.004 * s(5 * a) + 0.0015 * s(17 * a),
            0.009 * s(a) + 0.004 * s(4 * a),
        )
        root.keyframe_insert(data_path="location", frame=frame)
        root.keyframe_insert(data_path="rotation_euler", frame=frame)
    scene.frame_set(1)
    return root
