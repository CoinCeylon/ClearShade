"""
Builds and renders the ClearShade spiral: the soft 3D form on the home and sign-in pages.

Everything is modelled here from numbers: no downloaded model, no stock picture. The form is a
sunflower spiral (each blade is turned by the golden angle from the one before), which reads as
growth, and as many parties arranged round one centre.

Outputs, written to apps/web/public/art:

    spiral-hero.v1.webp   three-quarter view on a clear background, for the hero
    spiral-top.v1.webp    straight down, for the loading mark

Run it without the Blender window:

    blender --background --python apps/web/scene-src/build_spiral.py -- --render

or inside a running Blender (this is how it was made, through the Blender MCP):

    exec(compile(open(path).read(), path, "exec"), {"__file__": path, "EXTRA_ARGS": ["--render"]})
"""

import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "public", "art"))
ARGS = set(sys.argv[sys.argv.index("--") + 1 :]) if "--" in sys.argv else set()
ARGS |= set(globals().get("EXTRA_ARGS", ()))

BLADES = 170
GOLDEN_ANGLE = math.radians(137.50776)

# Leaf green at the heart of each blade, paling to white at its rim.
DEEP = 0x2F7D06
LEAF = 0x6BBB10
LIME = 0xB2E048
RIM = 0xF4F6F1


def linear(c):
    c /= 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def rgb(h):
    return (linear(h >> 16 & 255), linear(h >> 8 & 255), linear(h & 255), 1.0)


# ----------------------------------------------------------------------------------------------
# Scene: everything this script makes lives in one collection and is rebuilt each run
# ----------------------------------------------------------------------------------------------
scene = bpy.context.scene
if bpy.context.object and bpy.context.object.mode != "OBJECT":
    bpy.ops.object.mode_set(mode="OBJECT")
collection = bpy.data.collections.get("Spiral")
if collection is None:
    collection = bpy.data.collections.new("Spiral")
    scene.collection.children.link(collection)
for old in list(collection.objects):
    bpy.data.objects.remove(old, do_unlink=True)
# Anything else in the file (an earlier model, the default cube and lamp) stays out of the picture.
for other in scene.collection.children:
    if other is not collection:
        other.hide_render = True
        other.hide_viewport = True
for stray in list(scene.collection.objects):
    stray.hide_render = True
    stray.hide_set(True)


# ----------------------------------------------------------------------------------------------
# One blade: a broad, round-topped leaf. Local +Z is up, +X runs across it, +Y points to the centre.
# ----------------------------------------------------------------------------------------------
def blade_mesh():
    bm = bmesh.new()
    levels, around = 22, 24
    rings = []
    for i in range(levels + 1):
        t = i / levels  # 0 at the base, 1 at the rim
        # Narrow at the foot, widest two thirds up, then a wide round arc across the top.
        half_width = 0.5 * (0.5 + 0.5 * t**0.55) * (1 - t**5) ** 0.5 + 0.004
        half_thick = 0.05 * (1 - t**6) ** 0.5 + 0.005
        z = t
        ring = []
        for k in range(around):
            a = 2 * math.pi * k / around
            x = math.cos(a) * half_width
            y = math.sin(a) * half_thick
            # The leaf is cupped towards the centre, and its tip rolls back away from it.
            cup = 0.16 * (x / 0.5) ** 2
            roll = -0.2 * t**2.4
            ring.append(bm.verts.new((x, y + cup + roll, z)))
        rings.append(ring)
    for i in range(levels):
        for k in range(around):
            bm.faces.new([rings[i][k], rings[i][(k + 1) % around], rings[i + 1][(k + 1) % around], rings[i + 1][k]])
    bm.faces.new(rings[-1])
    bm.faces.new(list(reversed(rings[0])))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    for f in bm.faces:
        f.smooth = True
    mesh = bpy.data.meshes.new("SP_Blade")
    bm.to_mesh(mesh)
    bm.free()
    return mesh


def blade_material():
    mat = bpy.data.materials.get("SP_Leaf") or bpy.data.materials.new("SP_Leaf")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    nodes.clear()
    out = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    coords = nodes.new("ShaderNodeTexCoord")
    split = nodes.new("ShaderNodeSeparateXYZ")
    ramp = nodes.new("ShaderNodeValToRGB")
    # Height up the blade, from the bounding box: 0 at the base, 1 at the rim.
    links.new(coords.outputs["Generated"], split.inputs[0])
    links.new(split.outputs["Z"], ramp.inputs[0])
    stops = ramp.color_ramp.elements
    stops[0].position, stops[0].color = 0.0, rgb(DEEP)
    stops[1].position, stops[1].color = 1.0, rgb(RIM)
    for position, colour in ((0.45, LEAF), (0.76, LIME), (0.95, RIM)):
        stop = stops.new(position)
        stop.color = rgb(colour)
    links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.62
    # A soft, velvety surface: light catches the edges of each blade.
    if "Sheen Weight" in bsdf.inputs:
        bsdf.inputs["Sheen Weight"].default_value = 0.12
        bsdf.inputs["Sheen Roughness"].default_value = 0.45
    if "Subsurface Weight" in bsdf.inputs:
        bsdf.inputs["Subsurface Weight"].default_value = 0.12
        bsdf.inputs["Subsurface Radius"].default_value = (0.25, 0.5, 0.12)
        bsdf.inputs["Subsurface Scale"].default_value = 0.12
    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


mesh = blade_mesh()
mesh.materials.append(blade_material())
for n in range(BLADES):
    t = (n + 0.5) / BLADES
    angle = n * GOLDEN_ANGLE
    radius = 0.16 + 3.3 * t**0.62
    size = 0.3 + 2.0 * t**0.9
    blade = bpy.data.objects.new("Blade.%03d" % n, mesh)
    # A subdivision surface keeps the rim smooth in close-up.
    blade.modifiers.new("Smooth", "SUBSURF").levels = 1
    blade.modifiers["Smooth"].render_levels = 2
    # Each leaf faces the centre, turned a little along the spiral, and lies further back the
    # further out it stands: upright at the heart, almost flat at the edge.
    facing = Matrix.Rotation(angle + math.radians(90 - 34), 4, "Z")
    lie_back = Matrix.Rotation(math.radians(-8 + 30 * t + 28 * t**4), 4, "X")
    place = Matrix.Translation((math.cos(angle) * radius, math.sin(angle) * radius, 0.12 * t))
    blade.matrix_world = place @ facing @ lie_back @ Matrix.Diagonal((size, size, size * 1.55, 1))
    collection.objects.link(blade)

# Studio light: a large soft key from the upper left, a weaker fill, and an even white surround.
def area(name, location, energy, size, colour=(1, 1, 1)):
    data = bpy.data.lights.get("SP_" + name) or bpy.data.lights.new("SP_" + name, "AREA")
    data.energy, data.size, data.color = energy, size, colour
    lamp = bpy.data.objects.new(name, data)
    lamp.location = location
    direction = Vector((0, 0, 0.6)) - Vector(location)
    lamp.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    collection.objects.link(lamp)


area("Key", (-6.5, -5.5, 9.5), 430, 8)
area("Fill", (8, -3, 4.5), 90, 8, (0.93, 0.96, 1.0))
area("Rim", (1, 9, 6), 160, 6)

world = bpy.data.worlds.get("SP_World") or bpy.data.worlds.new("SP_World")
world.use_nodes = True
background = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
background.inputs["Color"].default_value = (1, 1, 1, 1)
background.inputs["Strength"].default_value = 0.42
scene.world = world


def camera(name, location, target, lens):
    data = bpy.data.cameras.get("SP_" + name) or bpy.data.cameras.new("SP_" + name)
    data.lens = lens
    cam = bpy.data.objects.new(name, data)
    cam.location = location
    cam.rotation_euler = (Vector(target) - Vector(location)).to_track_quat("-Z", "Y").to_euler()
    collection.objects.link(cam)
    return cam


hero_camera = camera("HeroCamera", (0, -19.5, 13.2), (0, 0.1, 0.5), 52)
top_camera = camera("TopCamera", (0, 0, 22), (0, 0, 0), 56)
scene.camera = hero_camera

scene.render.engine = "CYCLES"
scene.cycles.samples = 96
# Use the graphics card where there is one; the picture is the same, only sooner.
try:
    cycles = bpy.context.preferences.addons["cycles"].preferences
    cycles.compute_device_type = "METAL" if sys.platform == "darwin" else "NONE"
    cycles.get_devices()
    for device in cycles.devices:
        device.use = True
    if cycles.compute_device_type != "NONE":
        scene.cycles.device = "GPU"
except Exception as problem:  # no usable card: the processor renders it
    print("spiral: rendering on the processor (%s)" % problem)
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.view_settings.view_transform = "Standard"
scene.view_settings.look = "None"
# The lights are kept gentle for soft shading; the exposure brings the pale rims up to white.
scene.view_settings.exposure = 0.45
scene.render.image_settings.file_format = "WEBP"
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.quality = 90
scene.render.resolution_percentage = 100

print("spiral: %d blades" % BLADES)


def render(cam, name, width, height):
    scene.camera = cam
    scene.render.resolution_x, scene.render.resolution_y = width, height
    os.makedirs(OUT, exist_ok=True)
    scene.render.filepath = os.path.join(OUT, name)
    bpy.ops.render.render(write_still=True)
    print("rendered", scene.render.filepath)


if "--preview" in ARGS:
    # A quick, small look at the hero view while the numbers above are being tuned.
    for engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = engine
            break
        except TypeError:
            continue
    scene.render.resolution_percentage = 50
    render(hero_camera, "../../scene-src/preview.webp", 2000, 1160)
    scene.render.resolution_percentage = 100
    scene.render.engine = "CYCLES"

if "--render" in ARGS:
    render(hero_camera, "spiral-hero.v1.webp", 2000, 1160)
    render(top_camera, "spiral-top.v1.webp", 900, 900)
    scene.camera = hero_camera
