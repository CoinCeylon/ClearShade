"""
Builds and renders ClearShade's cargo art: a container ship, and the one container whose story
the product tells (issued with its bill, locked as a pledge, lifted off at delivery).

Everything is modelled here from numbers: no downloaded model, no stock picture.

Outputs, written to apps/web/public/art:

    ship-hero.v1.webp     the ship on a disc of water, for the home page
    cargo-stack.v1.webp   three containers on a quay disc, for tiles and page heads
    cargo-issue.v1.webp   a container with its bill of lading
    cargo-lock.v1.webp    the same container under a padlock
    cargo-lift.v1.webp    the same container on a crane's cables, leaving the quay
    cargo-hook.v1.webp    the hanging container alone, for the loading mark

Run it without the Blender window:

    blender --background --python apps/web/scene-src/build_cargo.py -- --render

Add `--only ship,stack` to render some of them, and `--preview` for a quick half-size look written
to scene-src/preview-<name>.webp. Change a number, run again, and bump the version in the file
names so browsers fetch the new pictures.
"""

import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "public", "art"))
ARGV = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
ARGV += list(globals().get("EXTRA_ARGS", ()))
ONLY = set(ARGV[ARGV.index("--only") + 1].split(",")) if "--only" in ARGV else None

# The site's colours (packages/ui/src/tokens.css).
WHITE = 0xF3F5F1
DEEP = 0x2F7D06
LEAF = 0x68B40E
LIME = 0xA6D838
INDIGO = 0x4A3AFF
CORAL = 0xF0492E
INK = 0x16181F
STEEL = 0xC9CED6
WATER = 0xBFE3EE


def linear(c):
    c /= 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def rgb(h):
    return (linear(h >> 16 & 255), linear(h >> 8 & 255), linear(h & 255), 1.0)


def smoothstep(x):
    x = min(1.0, max(0.0, x))
    return x * x * (3 - 2 * x)


# ----------------------------------------------------------------------------------------------
# Scene: start from nothing, so the picture depends only on this file
# ----------------------------------------------------------------------------------------------
scene = bpy.context.scene
if bpy.context.object and bpy.context.object.mode != "OBJECT":
    bpy.ops.object.mode_set(mode="OBJECT")
for old in list(bpy.data.objects):
    bpy.data.objects.remove(old, do_unlink=True)
for old in list(bpy.data.collections):
    bpy.data.collections.remove(old)


def new_collection(name):
    made = bpy.data.collections.new(name)
    scene.collection.children.link(made)
    return made


# ----------------------------------------------------------------------------------------------
# Materials
# ----------------------------------------------------------------------------------------------
def paint(name, colour, roughness=0.5, metallic=0.0, coat=0.25):
    """Painted steel: a little gloss, like a new container or a toy."""
    mat = bpy.data.materials.new("CG_" + name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = rgb(colour)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat
        bsdf.inputs["Coat Roughness"].default_value = 0.25
    return mat


def hull_paint():
    """White topsides over a green bottom, with a lime line where the two meet."""
    mat = bpy.data.materials.new("CG_Hull")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    coords = nodes.new("ShaderNodeTexCoord")
    split = nodes.new("ShaderNodeSeparateXYZ")
    height = nodes.new("ShaderNodeMapRange")
    ramp = nodes.new("ShaderNodeValToRGB")
    links.new(coords.outputs["Object"], split.inputs[0])
    links.new(split.outputs["Z"], height.inputs["Value"])
    height.inputs["From Min"].default_value = -1.0
    height.inputs["From Max"].default_value = 3.0
    links.new(height.outputs["Result"], ramp.inputs[0])
    ramp.color_ramp.interpolation = "CONSTANT"
    stops = ramp.color_ramp.elements
    stops[0].position, stops[0].color = 0.0, rgb(DEEP)
    stops[1].position, stops[1].color = (0.30 + 1) / 4, rgb(LIME)
    stops.new((0.37 + 1) / 4).color = rgb(WHITE)
    links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.45
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = 0.3
        bsdf.inputs["Coat Roughness"].default_value = 0.2
    return mat


def water_surface():
    """Still, pale water: glossy, with rings so faint they only show in the reflections."""
    mat = bpy.data.materials.new("CG_Water")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = rgb(WATER)
    bsdf.inputs["Roughness"].default_value = 0.16
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = 0.5
        bsdf.inputs["Coat Roughness"].default_value = 0.08
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 1.6
    noise.inputs["Detail"].default_value = 1.5
    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.06
    links.new(noise.outputs["Fac"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


MAT = {
    "white": paint("White", WHITE),
    "deep": paint("Deep", DEEP),
    "leaf": paint("Leaf", LEAF),
    "lime": paint("Lime", LIME),
    "indigo": paint("Indigo", INDIGO),
    "coral": paint("Coral", CORAL),
    "ink": paint("Ink", INK, roughness=0.35),
    "glass": paint("Glass", 0x1B2733, roughness=0.08, coat=0.6),
    "steel": paint("Steel", STEEL, roughness=0.28, metallic=0.9, coat=0.0),
    "deck": paint("Deck", 0xDDE2E4, roughness=0.7, coat=0.0),
    "paper": paint("Paper", 0xFBFBF8, roughness=0.75, coat=0.0),
    "print": paint("Print", 0x8D94A3, roughness=0.8, coat=0.0),
    "quay": paint("Quay", 0xFFFFFF, roughness=0.55, coat=0.1),
    "hull": hull_paint(),
    "water": water_surface(),
}


# ----------------------------------------------------------------------------------------------
# Mesh helpers: every part is boxes, cylinders and tubes, rounded afterwards by a bevel
# ----------------------------------------------------------------------------------------------
def add_box(bm, x0, x1, y0, y1, z0, z1, mat=0):
    matrix = Matrix.Translation(((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)) @ Matrix.Diagonal(
        (x1 - x0, y1 - y0, z1 - z0, 1)
    )
    made = bmesh.ops.create_cube(bm, size=1.0, matrix=matrix)
    for face in {f for v in made["verts"] for f in v.link_faces}:
        face.material_index = mat


def add_cylinder(bm, p0, p1, radius, mat=0, segments=24):
    p0, p1 = Vector(p0), Vector(p1)
    axis = p1 - p0
    matrix = Matrix.Translation((p0 + p1) / 2) @ axis.to_track_quat("Z", "Y").to_matrix().to_4x4()
    made = bmesh.ops.create_cone(
        bm, cap_ends=True, segments=segments, radius1=radius, radius2=radius, depth=axis.length, matrix=matrix
    )
    for face in {f for v in made["verts"] for f in v.link_faces}:
        face.material_index = mat


def add_tube(bm, points, radius, mat=0, segments=16):
    """A round bar bent along a path that lies in the XZ plane."""
    points = [Vector(p) for p in points]
    rings = []
    for i, point in enumerate(points):
        ahead = points[min(i + 1, len(points) - 1)] - points[max(i - 1, 0)]
        ahead.normalize()
        side = Vector((0, 1, 0))
        up = ahead.cross(side)
        ring = []
        for k in range(segments):
            a = 2 * math.pi * k / segments
            ring.append(bm.verts.new(point + radius * (math.cos(a) * side + math.sin(a) * up)))
        rings.append(ring)
    for a, b in zip(rings, rings[1:]):
        for k in range(segments):
            face = bm.faces.new([a[k], a[(k + 1) % segments], b[(k + 1) % segments], b[k]])
            face.material_index = mat
    bm.faces.new(rings[0]).material_index = mat
    bm.faces.new(list(reversed(rings[-1]))).material_index = mat


def to_object(name, bm, collection, materials, bevel=0.014, parent=None, sharp=40):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    for material in materials:
        mesh.materials.append(material)
    made = bpy.data.objects.new(name, mesh)
    collection.objects.link(made)
    if parent is not None:
        made.parent = parent
    if bevel:
        # Rounded edges catch the light; without them a box reads as a drawing, not an object.
        rounding = made.modifiers.new("Round", "BEVEL")
        rounding.width, rounding.segments = bevel, 3
        rounding.limit_method, rounding.angle_limit = "ANGLE", math.radians(sharp)
    # Keeps the flat faces flat while the rounded edges shade smoothly.
    normals = made.modifiers.new("Normals", "WEIGHTED_NORMAL")
    normals.keep_sharp = True
    normals.weight = 80
    return made


def instance(name, mesh_object, collection, material, matrix, parent=None):
    made = bpy.data.objects.new(name, mesh_object.data)
    for modifier in mesh_object.modifiers:
        copy = made.modifiers.new(modifier.name, modifier.type)
        for prop in modifier.bl_rna.properties:
            if not prop.is_readonly and prop.identifier not in {"name", "type"}:
                setattr(copy, prop.identifier, getattr(modifier, prop.identifier))
    collection.objects.link(made)
    made.material_slots[0].link = "OBJECT"
    made.material_slots[0].material = material
    if parent is not None:
        made.parent = parent
    made.matrix_local = matrix
    return made


# ----------------------------------------------------------------------------------------------
# One container: 2.3 long (X), 1 wide (Y), 1.04 high (Z), standing on z = 0. The doors are at +X.
# ----------------------------------------------------------------------------------------------
CL, CW, CH = 2.3, 1.0, 1.04
FRAME = 0.07


def container_mesh(collection):
    bm = bmesh.new()
    hl, hw = CL / 2, CW / 2
    skin = 0.032  # the walls sit this far inside the frame
    add_box(bm, -hl + skin, hl - skin, -hw + skin, hw - skin, skin, CH - skin)
    # The frame: four posts, and four rails along each of the other two directions.
    for sx in (-1, 1):
        for sy in (-1, 1):
            add_box(bm, sx * hl - (FRAME if sx > 0 else 0), sx * hl + (FRAME if sx < 0 else 0),
                    sy * hw - (FRAME if sy > 0 else 0), sy * hw + (FRAME if sy < 0 else 0), 0, CH)  # fmt: skip
    for sy in (-1, 1):
        for z0 in (0, CH - FRAME):
            add_box(bm, -hl, hl, sy * hw - (FRAME if sy > 0 else 0), sy * hw + (FRAME if sy < 0 else 0), z0, z0 + FRAME)  # fmt: skip
    for sx in (-1, 1):
        for z0 in (0, CH - FRAME):
            add_box(bm, sx * hl - (FRAME if sx > 0 else 0), sx * hl + (FRAME if sx < 0 else 0), -hw, hw, z0, z0 + FRAME)  # fmt: skip
    # Corner castings, a little proud of the frame.
    c = 0.1
    for sx in (-1, 1):
        for sy in (-1, 1):
            for z0 in (-0.004, CH - c + 0.004):
                add_box(bm, sx * (hl + 0.004) - (c if sx > 0 else 0), sx * (hl + 0.004) + (c if sx < 0 else 0),
                        sy * (hw + 0.004) - (c if sy > 0 else 0), sy * (hw + 0.004) + (c if sy < 0 else 0), z0, z0 + c)  # fmt: skip
    # Corrugation: upright ribs on the long sides and the closed end, low ribs across the roof.
    ribs = 15
    pitch = (CL - 2 * FRAME - 0.06) / ribs
    for i in range(ribs):
        x = -hl + FRAME + 0.03 + pitch * (i + 0.5)
        for sy in (-1, 1):
            y0, y1 = sorted((sy * (hw - skin - 0.004), sy * (hw - 0.008)))
            add_box(bm, x - pitch * 0.29, x + pitch * 0.29, y0, y1, FRAME + 0.012, CH - FRAME - 0.012)
        add_box(bm, x - pitch * 0.29, x + pitch * 0.29, -hw + FRAME + 0.012, hw - FRAME - 0.012,
                CH - skin - 0.004, CH - 0.012)  # fmt: skip
    for i in range(6):
        y = -hw + FRAME + 0.02 + (CW - 2 * FRAME - 0.04) / 6 * (i + 0.5)
        add_box(bm, -hl + 0.008, -hl + skin + 0.004, y - 0.04, y + 0.04, FRAME + 0.012, CH - FRAME - 0.012)
    # Doors: two leaves, four locking bars with their handles.
    for sy in (-1, 1):
        y0, y1 = sorted((sy * 0.008, sy * (hw - FRAME - 0.008)))
        add_box(bm, hl - skin - 0.004, hl - 0.014, y0, y1, FRAME + 0.01, CH - FRAME - 0.01)
        for at in (0.13, 0.32):
            y = sy * at
            add_cylinder(bm, (hl - 0.004, y, FRAME * 0.5), (hl - 0.004, y, CH - FRAME * 0.5), 0.013, segments=12)
            add_box(bm, hl - 0.012, hl + 0.014, y - 0.05, y + 0.05, 0.36, 0.385)
            for z in (0.2, CH - 0.2):
                add_box(bm, hl - 0.014, hl + 0.012, y - 0.03, y + 0.03, z - 0.02, z + 0.02)
    made = to_object("Container", bm, collection, [MAT["leaf"]], bevel=0.011)
    return made


# ----------------------------------------------------------------------------------------------
# The ship: 18 long, bow at +X. Chunky on purpose: it has to read at the size of a thumbnail.
# ----------------------------------------------------------------------------------------------
HALF = 9.0
BEAM = 1.98  # half the width at the deck
DECK = 0.95
KEEL = -0.6


def build_hull(collection, parent):
    stations = 72
    levels = [0, 0.06, 0.14, 0.26, 0.42, 0.6, 0.78, 0.92, 1.0]

    def plan(s):
        """Half-width along the ship, as a share of the beam: square stern, long pointed bow."""
        if s < 0.1:
            return 0.82 + 0.18 * math.sin(math.pi / 2 * s / 0.1)
        if s > 0.64:
            return max(0.0, 1 - ((s - 0.64) / 0.36) ** 2.3) ** 0.62 + 0.004
        return 1.0

    def section(t, s):
        """Width up the side: full and boxy amidships, a flared V at the bow."""
        amidships = 0.6 + 0.4 * (1 - (1 - t) ** 2.4)
        bow = 0.1 + 0.9 * t**0.85
        return amidships + (bow - amidships) * smoothstep((s - 0.5) / 0.5)

    def deck_z(s):
        return DECK + 0.5 * smoothstep((s - 0.7) / 0.3)

    def point(s, t, side):
        stern = -HALF + 0.45 * (1 - t) ** 2
        stem = HALF - 1.7 * (1 - t) ** 1.4
        return (stern + (stem - stern) * s, side * BEAM * plan(s) * section(t, s), KEEL + (deck_z(s) - KEEL) * t)

    bm = bmesh.new()
    grid = {1: [], -1: []}
    rail = {1: [], -1: []}
    for i in range(stations + 1):
        s = 0.5 - 0.5 * math.cos(math.pi * i / stations)
        for side in (1, -1):
            grid[side].append([bm.verts.new(point(s, t, side)) for t in levels])
            x, y, z = point(s, 1.0, side)
            # A low bulwark all round, rising to shelter the bow.
            rail[side].append(bm.verts.new((x, y * 1.01, z + 0.1 + 0.3 * smoothstep((s - 0.66) / 0.2))))
    top = len(levels) - 1
    port, starboard = grid[1], grid[-1]
    for i in range(stations):
        for side in (1, -1):
            for j in range(top):
                bm.faces.new([grid[side][i][j], grid[side][i + 1][j], grid[side][i + 1][j + 1], grid[side][i][j + 1]])
            bm.faces.new([grid[side][i][top], grid[side][i + 1][top], rail[side][i + 1], rail[side][i]])
        bm.faces.new([port[i][0], port[i + 1][0], starboard[i + 1][0], starboard[i][0]])
        deck = bm.faces.new([port[i][top], port[i + 1][top], starboard[i + 1][top], starboard[i][top]])
        deck.material_index = 1
    for end in (0, stations):
        for j in range(top):
            bm.faces.new([port[end][j], port[end][j + 1], starboard[end][j + 1], starboard[end][j]])
        bm.faces.new([port[end][top], rail[1][end], rail[-1][end], starboard[end][top]])

    hull = to_object("Hull", bm, collection, [MAT["hull"], MAT["deck"]], bevel=0, parent=parent)
    hull.data.set_sharp_from_angle(angle=math.radians(50))
    hull.modifiers.remove(hull.modifiers["Normals"])
    # Gives the bulwark a thickness and a rounded top.
    wall = hull.modifiers.new("Wall", "SOLIDIFY")
    wall.thickness, wall.offset = 0.07, -1
    return hull


def build_house(collection, parent):
    """The accommodation block at the stern: white, a dark band of bridge windows, a green funnel."""
    bm = bmesh.new()
    x0, x1 = -HALF + 1.05, -HALF + 2.65
    add_box(bm, x0, x1, -1.5, 1.5, DECK, DECK + 2.75)
    add_box(bm, x0 + 0.1, x1 + 0.12, -1.9, 1.9, DECK + 2.75, DECK + 3.3)  # the bridge, with its wings
    add_box(bm, x0 + 0.35, x1 - 0.25, -0.95, 0.95, DECK + 3.3, DECK + 3.5)
    # Decks between the storeys, as thin shelves that catch a line of shadow.
    for k in range(1, 4):
        z = DECK + 2.75 * k / 4
        add_box(bm, x0 - 0.04, x1 + 0.06, -1.56, 1.56, z - 0.03, z + 0.03)
    # Windows.
    add_box(bm, x1 + 0.1, x1 + 0.135, -1.78, 1.78, DECK + 2.93, DECK + 3.16, mat=1)
    for side in (-1, 1):
        y0, y1 = sorted((side * 1.885, side * 1.915))
        add_box(bm, x0 + 0.5, x1 + 0.05, y0, y1, DECK + 2.93, DECK + 3.16, mat=1)
    for k in range(4):
        z = DECK + 2.75 * (k + 0.5) / 4
        for i in range(7):
            y = -1.26 + 0.42 * i
            add_box(bm, x1 - 0.01, x1 + 0.02, y - 0.1, y + 0.1, z - 0.11, z + 0.09, mat=1)
    # Funnel, mast and a radar bar.
    add_box(bm, x0 + 0.15, x0 + 0.85, -0.42, 0.42, DECK + 3.3, DECK + 4.25, mat=2)
    add_box(bm, x0 + 0.13, x0 + 0.87, -0.44, 0.44, DECK + 3.92, DECK + 4.06, mat=3)
    add_cylinder(bm, (x1 - 0.55, 0, DECK + 3.5), (x1 - 0.55, 0, DECK + 4.35), 0.035, segments=12)
    add_box(bm, x1 - 0.6, x1 - 0.5, -0.32, 0.32, DECK + 4.08, DECK + 4.13)
    # A short mast on the bow.
    bow = HALF - 1.15
    add_cylinder(bm, (bow, 0, DECK + 0.5), (bow, 0, DECK + 1.5), 0.04, segments=12)
    add_box(bm, bow - 0.05, bow + 0.05, -0.22, 0.22, DECK + 1.28, DECK + 1.33)
    return to_object(
        "House", bm, collection, [MAT["white"], MAT["glass"], MAT["leaf"], MAT["lime"]], bevel=0.035, parent=parent
    )


def build_ship(collection):
    root = bpy.data.objects.new("Ship", None)
    collection.objects.link(root)
    build_hull(collection, root)
    build_house(collection, root)

    template = container_mesh(collection)
    template.parent = root
    template.hide_render = True
    template.hide_viewport = True

    # Five bays run forward from the house, three rows across. Each list is one stack, bottom
    # box first; the first stack of each bay is the one nearest the viewer. Mostly white and green,
    # a little indigo, and one coral box: the one whose story the site tells.
    bays = [
        (["deep", "lime", "white"], ["white", "leaf", "indigo"], ["leaf", "deep"]),
        (["leaf", "white"], ["deep", "white", "lime"], ["white", "leaf", "deep"]),
        (["white", "leaf", "coral"], ["lime", "deep", "white"], ["deep", "white"]),
        (["lime", "deep"], ["white", "indigo"], ["leaf", "lime", "white"]),
        (["white"], ["deep", "leaf"], ["lime"]),
    ]
    rows = (-1.06, 0.0, 1.06)
    count = 0
    for bay, stacks in enumerate(bays):
        x = -HALF + 4.1 + bay * (CL + 0.14)
        for row, stack in zip(rows, stacks):
            for tier, colour in enumerate(stack):
                # Alternate boxes face the other way, so some doors show and some closed ends.
                turn = Matrix.Rotation(math.pi if (bay + tier) % 2 else 0, 4, "Z")
                place = Matrix.Translation((x, row, DECK + 0.02 + tier * (CH + 0.012)))
                instance("Box.%02d" % count, template, collection, MAT[colour], place @ turn, parent=root)
                count += 1

    # The sea: one round, still disc.
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=160, radius1=11.6, radius2=11.6, depth=0.5,
                          matrix=Matrix.Translation((0, 0, -0.25)))  # fmt: skip
    to_object("Sea", bm, collection, [MAT["water"]], bevel=0.16, sharp=60)

    # Bow towards the viewer's right.
    root.rotation_euler = (0, 0, math.radians(-24))
    return count


# ----------------------------------------------------------------------------------------------
# The small scenes: a quay disc, and one container or three
# ----------------------------------------------------------------------------------------------
def quay(collection, radius=2.35):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=128, radius1=radius, radius2=radius, depth=0.22,
                          matrix=Matrix.Translation((0, 0, -0.11)))  # fmt: skip
    return to_object("Quay", bm, collection, [MAT["quay"]], bevel=0.07, sharp=60)


def one_container(collection, colour="leaf", matrix=None):
    template = container_mesh(collection)
    template.material_slots[0].link = "OBJECT"
    template.material_slots[0].material = MAT[colour]
    template.matrix_world = matrix or Matrix.Rotation(math.radians(8), 4, "Z")
    return template


def build_stack(collection):
    quay(collection, 2.5)
    turn = Matrix.Rotation(math.radians(8), 4, "Z")
    one_container(collection, "deep", turn @ Matrix.Translation((-0.35, -0.53, 0)))
    one_container(collection, "white", turn @ Matrix.Translation((0.55, 0.53, 0)))
    one_container(collection, "lime", turn @ Matrix.Translation((0.05, 0.0, CH + 0.012)))


def build_issue(collection):
    """The container and its bill of lading: a sheet of paper with a seal, leaning on the box."""
    quay(collection)
    one_container(collection, "leaf", Matrix.Rotation(math.radians(8), 4, "Z") @ Matrix.Translation((-0.15, 0.25, 0)))
    bm = bmesh.new()
    w, h = 0.92, 1.24
    add_box(bm, -w / 2, w / 2, -0.014, 0.014, 0, h)
    add_box(bm, -w / 2 + 0.1, 0.12, -0.02, -0.012, h - 0.24, h - 0.16, mat=1)
    for k in range(5):
        z = h - 0.38 - 0.105 * k
        add_box(bm, -w / 2 + 0.1, w / 2 - (0.1 if k % 2 == 0 else 0.26), -0.019, -0.012, z, z + 0.035, mat=2)
    add_cylinder(bm, (w / 2 - 0.2, -0.012, 0.2), (w / 2 - 0.2, -0.034, 0.2), 0.115, mat=3, segments=40)
    add_cylinder(bm, (w / 2 - 0.2, -0.03, 0.2), (w / 2 - 0.2, -0.042, 0.2), 0.07, mat=3, segments=40)
    bill = to_object("Bill", bm, collection, [MAT["paper"], MAT["ink"], MAT["print"], MAT["coral"]], bevel=0.008)
    # Stood in front of the long side, leaning back on it.
    bill.matrix_world = (
        Matrix.Translation((0.66, -0.8, 0.0))
        @ Matrix.Rotation(math.radians(20), 4, "Z")
        @ Matrix.Rotation(math.radians(-14), 4, "X")
    )


def build_lock(collection):
    """The container under a padlock far too big for it: pledged, and plainly so."""
    quay(collection)
    box = one_container(collection, "leaf")
    bm = bmesh.new()
    add_box(bm, -0.3, 0.3, -0.13, 0.13, -0.25, 0.22)
    add_cylinder(bm, (0, -0.125, 0.02), (0, -0.142, 0.02), 0.06, mat=1, segments=32)
    add_box(bm, -0.022, 0.022, -0.142, -0.125, -0.12, 0.02, mat=1)
    lock = to_object("Padlock", bm, collection, [MAT["ink"], MAT["lime"]], bevel=0.05)
    bm = bmesh.new()
    arc = [(-0.17, 0, 0.16)] + [
        (-0.17 * math.cos(math.pi * k / 18), 0, 0.42 + 0.17 * math.sin(math.pi * k / 18)) for k in range(19)
    ]
    arc.append((0.17, 0, 0.16))
    add_tube(bm, arc, 0.048, segments=20)
    shackle = to_object("Shackle", bm, collection, [MAT["steel"]], bevel=0)
    # Hung on the doors, facing out of them.
    hang = box.matrix_world @ Matrix.Translation((CL / 2 + 0.16, 0, 0.42)) @ Matrix.Rotation(math.radians(90), 4, "Z")
    lock.matrix_world = hang
    shackle.matrix_world = hang


def build_lift(collection, on_quay=True):
    """The container leaving the quay under a crane's spreader: delivered."""
    if on_quay:
        quay(collection)
    # Over the quay it hangs a little askew, as a load does when it has just left the ground.
    lifted = (
        Matrix.Translation((0, 0, 0.95))
        @ Matrix.Rotation(math.radians(8), 4, "Z")
        @ Matrix.Rotation(math.radians(-3.5 if on_quay else 0), 4, "Y")
    )
    one_container(collection, "leaf", lifted)
    bm = bmesh.new()
    hl, hw = CL / 2 - 0.02, CW / 2 - 0.02
    top = CH + 0.05
    # The spreader: a frame that grips the four top corners.
    for sy in (-1, 1):
        add_box(bm, -hl, hl, sy * hw - 0.05, sy * hw + 0.05, top, top + 0.09)
    for sx in (-1, 0, 1):
        add_box(bm, sx * (hl - 0.05) - 0.05, sx * (hl - 0.05) + 0.05, -hw, hw, top, top + 0.09)
    add_box(bm, -0.34, 0.34, -0.2, 0.2, top + 0.09, top + 0.24, mat=1)
    # Four cables up to a point far above the picture.
    for sx in (-1, 1):
        for sy in (-1, 1):
            add_cylinder(bm, (sx * 0.28, sy * 0.15, top + 0.2), (sx * 0.1, sy * 0.06, top + 6.5), 0.017, mat=2, segments=10)
    spreader = to_object("Spreader", bm, collection, [MAT["ink"], MAT["lime"], MAT["ink"]], bevel=0.016)
    spreader.matrix_world = lifted


SETS = {
    "ship": dict(build=build_ship, file="ship-hero.v1.webp", size=(2000, 1160),
                 camera=((0.3, -51.0, 19.5), (0.3, 0.0, 0.25), 76)),  # fmt: skip
    "stack": dict(build=build_stack, file="cargo-stack.v1.webp", size=(900, 900),
                  camera=((8.0, -9.4, 7.0), (0.12, 0.0, 0.74), 92)),  # fmt: skip
    "issue": dict(build=build_issue, file="cargo-issue.v1.webp", size=(900, 900),
                  camera=((8.0, -9.4, 6.6), (0.05, -0.1, 0.4), 112)),  # fmt: skip
    "lock": dict(build=build_lock, file="cargo-lock.v1.webp", size=(900, 900),
                 camera=((8.0, -9.4, 6.6), (0.1, 0.0, 0.4), 112)),  # fmt: skip
    "lift": dict(build=build_lift, file="cargo-lift.v1.webp", size=(900, 900),
                 camera=((8.0, -9.4, 5.2), (0.0, 0.0, 1.42), 76)),  # fmt: skip
    # The hanging container alone, cables straight up the middle: it swings as the loading mark.
    "hook": dict(build=lambda collection: build_lift(collection, on_quay=False), file="cargo-hook.v1.webp",
                 size=(720, 900), camera=((8.0, -9.4, 5.2), (0.0, 0.0, 2.35), 84)),  # fmt: skip
}

# ----------------------------------------------------------------------------------------------
# Light and camera: a soft studio, the same for every picture
# ----------------------------------------------------------------------------------------------
studio = new_collection("Studio")


def area(name, location, energy, size, colour=(1, 1, 1)):
    data = bpy.data.lights.new("CG_" + name, "AREA")
    data.energy, data.size, data.color = energy, size, colour
    lamp = bpy.data.objects.new(name, data)
    lamp.location = location
    lamp.rotation_euler = (Vector((0, 0, 0.8)) - Vector(location)).to_track_quat("-Z", "Y").to_euler()
    studio.objects.link(lamp)


area("Key", (-9, -10, 14), 2600, 12)
area("Fill", (13, -7, 6), 520, 12, (0.93, 0.96, 1.0))
area("Rim", (2, 14, 9), 900, 9)

world = bpy.data.worlds.new("CG_World")
world.use_nodes = True
background = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
background.inputs["Color"].default_value = (1, 1, 1, 1)
background.inputs["Strength"].default_value = 0.5
scene.world = world

camera_data = bpy.data.cameras.new("CG_Camera")
camera = bpy.data.objects.new("Camera", camera_data)
studio.objects.link(camera)
scene.camera = camera

scene.render.engine = "CYCLES"
scene.cycles.samples = 128
try:
    cycles = bpy.context.preferences.addons["cycles"].preferences
    cycles.compute_device_type = "METAL" if sys.platform == "darwin" else "NONE"
    cycles.get_devices()
    for device in cycles.devices:
        device.use = True
    if cycles.compute_device_type != "NONE":
        scene.cycles.device = "GPU"
except Exception as problem:  # no usable card: the processor renders it
    print("cargo: rendering on the processor (%s)" % problem)
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.view_settings.view_transform = "Standard"
scene.view_settings.look = "None"
scene.view_settings.exposure = 0.2
scene.render.image_settings.file_format = "WEBP"
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.quality = 90

collections = {}
for name, spec in SETS.items():
    if ONLY and name not in ONLY:
        continue
    collections[name] = new_collection(name.capitalize())
    spec["build"](collections[name])
print("cargo: built", ", ".join(collections))


def render(name, path, scale):
    spec = SETS[name]
    for other, collection in collections.items():
        collection.hide_render = other != name
    location, target, lens = spec["camera"]
    camera.location = location
    camera.rotation_euler = (Vector(target) - Vector(location)).to_track_quat("-Z", "Y").to_euler()
    camera_data.lens = lens
    scene.render.resolution_x, scene.render.resolution_y = spec["size"]
    scene.render.resolution_percentage = scale
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    print("rendered", path)


if "--preview" in ARGV:
    scene.cycles.samples = 40
    for name in collections:
        render(name, os.path.join(HERE, "preview-%s.webp" % name), 50)

if "--render" in ARGV:
    os.makedirs(OUT, exist_ok=True)
    for name in collections:
        render(name, os.path.join(OUT, SETS[name]["file"]), 100)
