"""Build a portable Pit Pass production scene. Run inside Blender 5.3."""

import argparse
import sys
from pathlib import Path

import bpy

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import details
import flag
import helmet
import paint
import studio
import tunnel
import visor


def packed_image(file, label, filename):
    image = bpy.data.images.load(str(file.resolve()))
    image.name = label
    image.pack()
    image.filepath_raw = "//" + filename
    image.packed_files[0].filepath = image.filepath_raw
    return image


def add_reference(camera, file, label, filename, alpha):
    image = packed_image(file, label, filename)
    guide = camera.data.background_images.new()
    guide.image = image
    guide.alpha = alpha
    guide.display_depth = "FRONT"
    guide.frame_method = "FIT"
    guide.show_background_image = False
    camera.data.show_background_images = True


def production_design(scene):
    """Group parts in the Outliner without altering their local coordinates."""
    parts = []
    for title, module in (("01 • Monocoque", helmet), ("02 • Optics", visor), ("03 • Finish", details)):
        before = set(scene.objects)
        module.build(scene)
        collection = bpy.data.collections.new(title)
        scene.collection.children.link(collection)
        for obj in [o for o in scene.objects if o not in before]:
            if obj.type != "LIGHT":
                parts.append(obj)
            if obj.name in scene.collection.objects:
                collection.objects.link(obj)
                scene.collection.objects.unlink(obj)
    studio.lights(scene, parts)
    studio.suspension(scene, parts)
    before = set(scene.objects)
    tunnel.build(scene)
    for obj in scene.objects:
        if obj not in before:
            obj.hide_set(True)


def composite(hero, cloth, ink):
    """Retain the pigment's sRGB values while tone mapping the bright fabric."""
    hero.view_settings.view_transform = "Standard"
    hero.view_settings.look = "None"
    tree = bpy.data.node_groups.new("Pit Pass • final print", "CompositorNodeTree")
    tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
    effect = hero.compositor_effects.new("Finish")
    effect.node_group = tree

    def node(kind, label, x, y):
        n = tree.nodes.new(kind)
        n.label = label
        n.location = x, y
        n.width = 190
        return n

    def render(scene, x, y):
        n = node("CompositorNodeRLayers", scene.name, x, y)
        n.scene = scene
        return n.outputs["Image"]

    def over(back, front, label, x, y):
        n = node("CompositorNodeAlphaOver", label, x, y)
        tree.links.new(back, n.inputs["Background"])
        tree.links.new(front, n.inputs["Foreground"])
        return n.outputs["Image"]

    raw = render(cloth, -1050, 140)
    view = node("CompositorNodeConvertToDisplay", "Satin • shoulder rolloff", -800, 140)
    view.view_settings.view_transform = "AgX"
    view.view_settings.look = "AgX - Medium High Contrast"
    tree.links.new(raw, view.inputs[0])
    space = node("CompositorNodeConvertColorSpace", "Return to linear", -540, 140)
    space.from_color_space = "sRGB"
    space.to_color_space = "Linear Rec.709"
    tree.links.new(view.outputs[0], space.inputs[0])
    plate = over(render(ink, -540, 450), space.outputs[0], "Flag over pigment", -270, 340)

    beauty = render(hero, -1340, -360)
    # Offset the actual moving alpha, so the lower rim falls into the folds.
    shade = node("CompositorNodeSetAlpha", "Occlusion", -1090, -160)
    shade.inputs["Image"].default_value = (0.004, 0.001, 0.0, 0.63)
    tree.links.new(beauty.node.outputs["Alpha"], shade.inputs["Alpha"])
    drift = node("CompositorNodeTranslate", "Downwind", -810, -160)
    scale = hero.render.resolution_x / studio.WIDTH
    drift.inputs["X"].default_value = 15 * scale
    drift.inputs["Y"].default_value = -19 * scale
    tree.links.new(shade.outputs[0], drift.inputs[0])
    soft = node("CompositorNodeBlur", "Penumbra", -545, -160)
    soft.inputs["Size"].default_value = (47 * scale, 44 * scale)
    tree.links.new(drift.outputs[0], soft.inputs[0])
    plate = over(plate, soft.outputs[0], "Contact shadow", 0, 300)

    glints = node("CompositorNodeGlare", "Small amber halo", -800, -550)
    for key, value in {
        "Type": "Fog Glow",
        "Quality": "High",
        "Threshold": 1.2,
        "Size": 0.26,
        "Strength": 0.066,
        "Tint": (1, 0.74, 0.36, 1),
        "Clamp": True,
        "Maximum": 7.0,
    }.items():
        glints.inputs[key].default_value = value
    tree.links.new(beauty, glints.inputs[0])
    grade = node("CompositorNodeCurveRGB", "Print • deep blacks", -520, -560)
    curve = grade.mapping.curves[3]
    for x, y in ((0.035, 0.022), (0.2, 0.175), (0.47, 0.5), (0.9, 0.94)):
        curve.points.new(x, y)
    grade.mapping.update()
    tree.links.new(glints.outputs[0], grade.inputs["Image"])
    final = over(plate, grade.outputs[0], "Clear coat over satin", 270, 180)
    out = node("NodeGroupOutput", "Pit Pass", 540, 170)
    tree.links.new(final, out.inputs[0])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--width", type=int, default=studio.WIDTH)
    parser.add_argument("--samples", type=int, default=32)
    parser.add_argument("--screenshot", type=Path)
    parser.add_argument("--preview", type=Path)
    parser.add_argument("--save", type=Path)
    parser.add_argument("--metal", action="store_true")
    parser.add_argument("--frames", type=Path)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    hero = bpy.context.scene
    hero.name = "01  /  Pit Pass"
    cloth = bpy.data.scenes.new("02  /  Chequer")
    ink = bpy.data.scenes.new("03  /  Grease Pencil")
    camera = studio.configure(hero, args.width, args.samples)
    studio.configure(cloth, args.width, min(18, args.samples), flag=True)
    studio.configure(ink, args.width, paint=True)

    add_reference(camera, HERE / "reference.webp", "Original • registration", "reference.webp", 0.48)
    if args.screenshot:
        add_reference(camera, args.screenshot, "Original • Pit Pass card", "card.png", 1.0)
    production_design(hero)
    flag.build(cloth)
    paint.build(ink)
    composite(hero, cloth, ink)

    if args.metal:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = "METAL"
        prefs.refresh_devices()
        for device in prefs.devices:
            device.use = device.type == "METAL"
        if prefs.has_active_device():
            hero.cycles.device = cloth.cycles.device = "GPU"
    for scene in (hero, cloth, ink):
        scene.frame_set(1)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type == "VIEW_3D":
                view = area.spaces.active
                view.region_3d.view_perspective = "CAMERA"
                view.region_3d.view_camera_zoom = 16
                view.overlay.show_overlays = False
                view.shading.color_type = "MATERIAL"
    if args.save:
        readme = bpy.data.texts.new("00  •  Pit Pass")
        readme.write("""SLOPBOARD    /    PIT PASS
Cycles     •     1550 × 620     •     25 fps     •     frames 1–100

Render scene 01 to see the final, composited banner. It combines three live scenes.
The app draws the Slopboard wordmark and Pit Pass lettering over the left side.

01    Helmet, fittings, gaskets, studio lights, and animated tunnel
      The tunnel is hidden in the viewport so you can work on the helmet.
      Toggle its eye in the Outliner to inspect the track.
      Enable the camera's background images to compare against the reference.
02    Chequered satin with eight animated wind shape keys
03    Grease Pencil with 20 drawings held on fives and three pigment layers

All image data are packed. No Python setup is required for playback or rendering.
""")
        for file in sorted(HERE.glob("*.py")):
            source = bpy.data.texts.new(file.name)
            source.write(file.read_text())
        for area in bpy.data.screens["Scripting"].areas:
            if area.type == "TEXT_EDITOR":
                area.spaces.active.text = readme
                readme.cursor_set(0, character=0)
        if args.preview:
            proof = packed_image(args.preview, "Pit Pass • print proof", "proof.png")
            for area in bpy.data.screens["Rendering"].areas:
                if area.type == "IMAGE_EDITOR":
                    area.spaces.active.image = proof
        args.save.parent.mkdir(exist_ok=True, parents=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(args.save.resolve()), compress=True)
    if args.frames:
        args.frames.mkdir(exist_ok=True, parents=True)
        hero.render.filepath = str(args.frames.resolve() / "pass-")
        bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    main()
