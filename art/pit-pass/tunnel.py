"""Moving tunnel, seen only by specular bounces in Cycles."""

import bpy
from mathutils import Vector

# Use the reflected azimuth near (785, 390) on the shield, pitched down
# seven degrees to keep the gantries climbing all the way to the hinge.
FORWARD = Vector((-0.832, 0.555, -0.12)).normalized()
RIGHT = Vector((0, 0, 1)).cross(FORWARD).normalized()
UP = FORWARD.cross(RIGHT)
ORIGIN = Vector((2.55, -1.8, 0.1))
BAY = 18.0
PASSES = 21


def _material(name, radiance, cutoff=None):
    mat = bpy.data.materials.new("Tunnel / " + name)
    mat.use_nodes = True
    mat.cycles.emission_sampling = "NONE"
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    nodes.clear()
    out = nodes.new("ShaderNodeOutputMaterial")
    lamp = nodes.new("ShaderNodeEmission")
    lamp.inputs["Color"].default_value = (*radiance, 1.0)
    lamp.location.x = -220
    links.new(lamp.outputs[0], out.inputs["Surface"])
    if cutoff:
        # Asymmetric optics throw light back toward oncoming traffic.
        ray = nodes.new("ShaderNodeNewGeometry")
        ray.location.x = -900
        incidence = nodes.new("ShaderNodeVectorMath")
        incidence.location.x = -670
        incidence.operation = "DOT_PRODUCT"
        links.new(ray.outputs["Incoming"], incidence.inputs[0])
        incidence.inputs[1].default_value = -FORWARD
        beam = nodes.new("ShaderNodeMapRange")
        beam.location.x = -440
        beam.interpolation_type = "SMOOTHSTEP"
        beam.inputs["From Min"].default_value, beam.inputs["From Max"].default_value = cutoff
        beam.inputs["To Min"].default_value = 0.004
        links.new(incidence.outputs["Value"], beam.inputs["Value"])
        links.new(beam.outputs[0], lamp.inputs["Strength"])
    return mat


def build(scene):
    materials = []

    def finish(*args):
        materials.append(_material(*args))
        return len(materials) - 1

    iron = finish("Cast iron", (0.016, 0.013, 0.011))
    graphite = finish("Graphite", (0.052, 0.038, 0.029))
    alloy = finish("Brushed aluminum", (0.125, 0.094, 0.079))
    wash = finish("Sodium wash", (0.36, 0.124, 0.024))
    glass = finish("Glazing", (0.275, 0.247, 0.23), (0.4, -0.34))
    sodium = finish("Sodium", (12.0, 3.9, 0.38), (-0.62, 0.05))
    arc = finish("Arc", (37.0, 21.0, 7.0), (-0.05, 0.42))
    halo = finish("Reflector", (2.0, 0.98, 0.32), (-0.05, 0.42))
    gold = finish("Amber louvre", (0.9, 0.37, 0.09), (-0.56, 0.23))
    verts, faces, slots = [], [], []

    def strip(s, length, a, b, material, rake=0):
        """Extrude one edge of the tunnel's cross section along the track."""
        i = len(verts)
        start = s * FORWARD
        end = (s + rake) * FORWARD
        p = start + a[0] * RIGHT + a[1] * UP
        q = end + b[0] * RIGHT + b[1] * UP
        verts.extend((p, q, q + length * FORWARD, p + length * FORWARD))
        faces.append((i, i + 1, i + 2, i + 3))
        slots.append(material)

    for bay in range(-30, PASSES + 31):
        s = bay * BAY
        # Dark ceiling, vaulted shoulder and side wall.
        strip(s, BAY, (-24, 20), (20, 20), iron)
        strip(s, BAY, (20, 20), (24, 13), graphite)
        strip(s, BAY, (24, 13), (24, -8), iron)
        strip(s, BAY, (-24, 20), (-24, -8), graphite)

        # Raked ceiling fixtures. The lip stops direct glare from the rear.
        strip(s - 8, 11.8, (18.9, 17.1), (21.6, 15.55), graphite, -2.8)
        strip(s - 7.7, 10.9, (19.08, 16.54), (20.94, 15.47), halo, -2.6)
        strip(s - 7.6, 10.6, (19.14, 16.44), (20.8, 15.46), arc, -2.4)
        strip(s, BAY, (22, 13.65), (22, 13.72), alloy)

        # Long guide rails on the far side trace the leading edge of the lens.
        strip(s, BAY, (-6.6, 18), (-4.3, 18), halo)
        strip(s - 6.1, 15.7, (-6.4, 17.9), (-4.7, 17.9), arc)
        strip(s, BAY, (-23.7, 5), (-23.7, 18.5), wash)
        strip(s - 5, 14, (-23.35, 8.4), (-23.35, 15.1), gold)
        strip(s - 6, 11.5, (-23.1, 11.6), (-23.1, 13), sodium)

        # Glazed gallery. Shadowed returns and rails break up the reflections.
        strip(s, BAY, (23.8, 7.7), (23.8, 13), glass)
        strip(s, BAY, (23.45, 10.72), (23.45, 10.84), iron)
        strip(s, BAY, (23.45, 7.5), (23.45, 7.64), alloy)
        strip(s, BAY, (23.1, 7.2), (23.1, 7.8), iron)
        strip(s, BAY, (23.68, 1.1), (23.68, 6.75), graphite)
        strip(s + 1.2, 9.5, (23.5, 1.8), (23.5, 6.1), alloy)
        strip(s + 2.6, 6.3, (23.35, 0.3), (23.35, 3.9), wash)
        strip(s, BAY, (23.25, 2.2), (23.25, 2.49), graphite)
        strip(s + 1.1, 11.6, (23.2, 4.03), (23.2, 5.5), gold)
        strip(s + 1.4, 10.7, (23.13, 4.43), (23.13, 5.19), sodium)
        strip(s + 14.3, 2.5, (23.1, 4.81), (23.1, 5.17), gold)
        strip(s + 0.2, 16.5, (23.1, 1.4), (23.1, 1.5), gold)
        strip(s, BAY, (22.9, 3.74), (22.9, 4.03), iron)
        strip(s, BAY, (22.85, 5.75), (22.85, 5.84), wash)

        # Avoid regular four-post spacing which would strobe backwards at
        # 25 fps. Wide pillars alternate with staggered secondary mullions.
        for shift, width in ((0, 0.96), (4.6, 0.26), (8, 0.45), (13.4, 0.65)):
            strip(s + shift, width, (22.4, -8), (22.4, 14.7), iron)
            strip(s + shift, 0.08, (22.3, -8), (22.3, 14.7), alloy)
        strip(s - 1, 0.38, (20.7, -6), (20.7, 14.3), iron)
        strip(s + 9, 0.11, (20.7, 3), (20.7, 14.3), graphite)

    mesh = bpy.data.meshes.new("Tunnel • suspended light gantries")
    mesh.from_pydata(verts, [], faces)
    for mat in materials:
        mesh.materials.append(mat)
    mesh.polygons.foreach_set("material_index", slots)
    mesh.update()
    obj = bpy.data.objects.new("Tunnel • 21 bays in four seconds", mesh)
    scene.collection.objects.link(obj)
    obj.visible_camera = obj.visible_shadow = obj.visible_diffuse = False
    obj.visible_volume_scatter = obj.visible_transmission = False
    obj.display_type = "WIRE"

    # Linear extrapolation keeps the shutter samples on either side of the
    # loop boundary travelling at exactly the same velocity.
    for frame, offset in ((1, 0), (101, -PASSES * BAY)):
        obj.location = ORIGIN + offset * FORWARD
        obj.keyframe_insert("location", frame=frame)
    anim = obj.animation_data
    track = anim.action.layers[0].strips[0]
    for fc in track.channelbag(anim.action_slot).fcurves:
        fc.extrapolation = "LINEAR"
        for key in fc.keyframe_points:
            key.interpolation = "LINEAR"
    return obj
