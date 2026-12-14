"""Low-poly GLB models for the Telangana irrigation diorama.

Run:  blender -b -P blender/diorama_assets.py            (all models)
      blender -b -P blender/diorama_assets.py -- tree_round barrage_bay   (a subset)

Output: web/models/<name>.glb  (glTF binary, +Y up, metres, flat colour materials).

Geometry is authored directly in glTF space: X along the river row, Y up, Z across the
river (upstream = -Z, downstream = +Z). Builder._v converts to Blender's Z-up on creation
(blender = (x, -z, y), a proper rotation), and the exporter's +Y up conversion undoes it.

Each model builds in a fresh empty scene in this one process.
"""
import math
import os
import random
import sys

import bmesh
import bpy
from mathutils import Vector

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web", "models")

# ---------------------------------------------------------------- dimensions (metres)
# barrage bay: module spans x 0..BAY_PITCH, half pier at each end so modules tile seamlessly
BAY_PITCH = 18.0
PIER_HALF = 1.5            # half pier thickness; a full pier is 3 m
PIER_Z0, PIER_Z1 = -10.0, 20.0
PIER_TOP = 23.0            # underside of road deck
DECK_TOP = 25.0
DECK_Z0, DECK_Z1 = 6.0, 14.0
GATE_CENTRE_Z, GATE_CENTRE_Y = 6.0, 10.0   # trunnion axis
GATE_R_OUT, GATE_R_IN = 14.0, 13.4
GATE_TOP_Y = 16.0
HOIST_DECK_Y0, HOIST_DECK_Y1 = 31.0, 32.0
HOIST_Z0, HOIST_Z1 = -9.0, -1.0
APRON_Z0, APRON_Z1 = -12.0, 40.0

END_LEN = 30.0             # barrage_end spans x 0..END_LEN

HALL_X, HALL_Z, HALL_WALL_H, HALL_ROOF_RISE = 120.0, 40.0, 24.0, 5.0
PIPE_X = [-37.5, -22.5, -7.5, 7.5, 22.5, 37.5]
PIPE_R, PIPE_SIDES = 1.5, 10
PIPE_PATH = [(0, 9.0, 18.0), (0, 9.0, 28.0), (0, 11.0, 34.0), (0, 26.0, 66.0), (0, 27.0, 72.0)]  # (x, y, z) offsets of x added per pipe
CISTERN_Z0, CISTERN_Z1, CISTERN_X, CISTERN_H = 70.0, 95.0, 44.0, 28.0

PALETTES = {
    "barrage_bay": {"concrete": "c9c5bc", "gate": "3f6f8f", "deck": "9a958b", "hoist": "e7e1d6",
                    "apron": "b5b0a6", "railing": "555555"},
    "barrage_end": {"concrete": "c9c5bc", "deck": "9a958b", "earth": "a8916b"},
    "pumphouse": {"wall": "e7e1d6", "roof": "c2410c", "pipe": "d4895a", "concrete": "c9c5bc", "water": "5aa6e0"},
    "tree_round": {"trunk": "6b4f3a", "leaf": "4f7a3a"},
    "tree_tall": {"trunk": "6b4f3a", "leaf": "3f6b35"},
    "dam_spillway_bay": {"concrete": "c9c5bc", "gate": "3f6f8f", "deck": "9a958b", "hoist": "e7e1d6", "apron": "b5b0a6"},
    "dam_gravity_block": {"masonry": "b9b1a3", "deck": "9a958b", "parapet": "e7e1d6"},
}
BUDGETS = {"barrage_bay": 350, "barrage_end": 200, "pumphouse": 3000, "tree_round": 40, "tree_tall": 40,
           "dam_spillway_bay": 400, "dam_gravity_block": 120}


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(h):
    rgb = [int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    return tuple(srgb_to_linear(c) for c in rgb) + (1.0,)


# ---------------------------------------------------------------- mesh builder
class Builder:
    def __init__(self, name):
        self.name = name
        self.palette = PALETTES[name]
        self.mats = list(self.palette)
        self.bm = bmesh.new()

    def _v(self, p):
        x, y, z = p
        return self.bm.verts.new((x, -z, y))

    def _finish(self, faces, mat, recalc=False, ref=None):
        idx = self.mats.index(mat)
        for f in faces:
            f.material_index = idx
        if recalc:
            bmesh.ops.recalc_face_normals(self.bm, faces=faces)
        elif ref is not None:
            # flip any face whose normal points toward the interior reference point (glTF coords)
            r = Vector((ref[0], -ref[2], ref[1]))
            for f in faces:
                f.normal_update()
                if f.normal.dot(f.calc_center_median() - r) < 0:
                    f.normal_flip()

    def box(self, x0, x1, y0, y1, z0, z1, mat, skip=()):
        """Axis-aligned box; skip is a set of face names ('-x','+x','-y','+y','-z','+z') to omit."""
        vs = {(i, j, k): self._v((x1 if i else x0, y1 if j else y0, z1 if k else z0))
              for i in (0, 1) for j in (0, 1) for k in (0, 1)}
        quads = {
            "+x": [(1, 0, 0), (1, 1, 0), (1, 1, 1), (1, 0, 1)],
            "-x": [(0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0)],
            "+y": [(0, 1, 0), (0, 1, 1), (1, 1, 1), (1, 1, 0)],
            "-y": [(0, 0, 0), (1, 0, 0), (1, 0, 1), (0, 0, 1)],
            "+z": [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)],
            "-z": [(0, 0, 0), (0, 1, 0), (1, 1, 0), (1, 0, 0)],
        }
        faces = [self.bm.faces.new([vs[k] for k in q]) for n, q in quads.items() if n not in skip]
        self._finish(faces, mat)

    def prism(self, profile, x0, x1, mat, caps=True):
        """Closed solid: a (z, y) profile polygon extruded along X from x0 to x1.
        caps=False drops the two end faces (for faces that sit on tiling planes)."""
        a = [self._v((x0, y, z)) for z, y in profile]
        b = [self._v((x1, y, z)) for z, y in profile]
        n = len(profile)
        faces = [self.bm.faces.new(a), self.bm.faces.new(b)]
        faces += [self.bm.faces.new((a[i], a[(i + 1) % n], b[(i + 1) % n], b[i])) for i in range(n)]
        self._finish(faces, mat, recalc=True)
        if not caps:
            bmesh.ops.delete(self.bm, geom=faces[:2], context="FACES_ONLY")

    def loft(self, rings, mat):
        """Closed solid through rings (lists of equal length of (x, y, z)), end rings capped."""
        vr = [[self._v(p) for p in ring] for ring in rings]
        n = len(vr[0])
        faces = [self.bm.faces.new(vr[0]), self.bm.faces.new(vr[-1])]
        for r in range(len(vr) - 1):
            for i in range(n):
                j = (i + 1) % n
                faces.append(self.bm.faces.new((vr[r][i], vr[r][j], vr[r + 1][j], vr[r + 1][i])))
        self._finish(faces, mat, recalc=True)

    def quad_up(self, x0, x1, z0, z1, y, mat):
        vs = [self._v(p) for p in ((x0, y, z0), (x0, y, z1), (x1, y, z1), (x1, y, z0))]
        self._finish([self.bm.faces.new(vs)], mat, ref=((x0 + x1) / 2, y - 1, (z0 + z1) / 2))

    def tube(self, path, radius, sides, mat, caps=False):
        """Mitred sweep of a regular polygon along a path lying in a plane containing the X axis."""
        pts = [Vector(p) for p in path]
        dirs = [(pts[i + 1] - pts[i]).normalized() for i in range(len(pts) - 1)]
        u = Vector((1, 0, 0))
        rings = []
        for i, c in enumerate(pts):
            if i == 0:
                t, scale = dirs[0], 1.0
            elif i == len(pts) - 1:
                t, scale = dirs[-1], 1.0
            else:
                t = (dirs[i - 1] + dirs[i]).normalized()
                scale = 1.0 / max(t.dot(dirs[i]), 0.2)
            w = t.cross(u).normalized() * scale
            rings.append([self._v(c + radius * (math.cos(a) * u + math.sin(a) * w))
                          for a in (2 * math.pi * k / sides for k in range(sides))])
        for r in range(len(rings) - 1):
            ctr = (pts[r] + pts[r + 1]) / 2
            faces = [self.bm.faces.new((rings[r][i], rings[r][(i + 1) % sides],
                                        rings[r + 1][(i + 1) % sides], rings[r + 1][i])) for i in range(sides)]
            self._finish(faces, mat, ref=tuple(ctr))
        if caps:
            mid = sum(pts, Vector()) / len(pts)
            faces = [self.bm.faces.new(rings[0]), self.bm.faces.new(rings[-1])]
            self._finish(faces, mat, ref=tuple(mid))

    def to_object(self):
        loose = [v for v in self.bm.verts if not v.link_faces]
        bmesh.ops.delete(self.bm, geom=loose, context="VERTS")
        me = bpy.data.meshes.new(self.name)
        self.bm.to_mesh(me)
        self.bm.free()
        for m in self.mats:
            me.materials.append(make_material(m, self.palette[m]))
        for p in me.polygons:
            p.use_smooth = False
        obj = bpy.data.objects.new(self.name, me)
        bpy.context.scene.collection.objects.link(obj)
        return obj


def make_material(name, hex_colour):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = hex_to_linear_rgba(hex_colour)
    bsdf.inputs["Roughness"].default_value = 0.9
    bsdf.inputs["Metallic"].default_value = 0.0
    mat.diffuse_color = hex_to_linear_rgba(hex_colour)
    return mat


# ---------------------------------------------------------------- 1. barrage bay
def build_barrage_bay(b):
    X1 = BAY_PITCH
    ph = PIER_HALF
    open_x = {"-x", "+x"}  # faces on the tiling planes are never visible, so never built

    # piers: half pier at the start and at the end of the module (a full 3 m pier once tiled)
    pier = [(PIER_Z0, 0), (PIER_Z1, 0), (PIER_Z1, 20), (17, PIER_TOP), (-7, PIER_TOP), (PIER_Z0, 19)]
    b.prism(pier, 0, ph, "concrete")
    b.prism(pier, X1 - ph, X1, "concrete")

    # radial gate, closed: convex skin faces upstream, centre of the arc is the trunnion axis
    zc, yc = GATE_CENTRE_Z, GATE_CENTRE_Y
    phi0 = math.asin((0 - yc) / GATE_R_OUT)
    phi1 = math.asin((GATE_TOP_Y - yc) / GATE_R_OUT)
    steps = 5
    phis = [phi0 + (phi1 - phi0) * i / steps for i in range(steps + 1)]
    outer = [(zc - GATE_R_OUT * math.cos(p), yc + GATE_R_OUT * math.sin(p)) for p in phis]
    inner = [(zc - GATE_R_IN * math.cos(p), yc + GATE_R_IN * math.sin(p)) for p in phis]
    b.prism(outer + inner[::-1], ph, X1 - ph, "gate")
    # trunnion arms: thin V frame each side, flat against the pier faces
    for (xa, xb) in ((ph, ph + 0.6), (X1 - ph - 0.6, X1 - ph)):
        for p in (inner[0], inner[-1]):
            d = Vector((p[0] - zc, p[1] - yc)).normalized()
            n = Vector((-d.y, d.x)) * 0.4
            quad = [(zc + n.x, yc + n.y), (p[0] + n.x, p[1] + n.y), (p[0] - n.x, p[1] - n.y), (zc - n.x, yc - n.y)]
            b.prism(quad, xa, xb, "gate")
    # two horizontal girders behind the skin plate
    for deg in (-22, 6):
        a = math.radians(deg)
        gz, gy = zc - (GATE_R_IN - 0.5) * math.cos(a), yc + (GATE_R_IN - 0.5) * math.sin(a)
        b.box(ph + 0.6, X1 - ph - 0.6, gy - 0.3, gy + 0.3, gz - 0.3, gz + 0.3, "gate", skip={"-x", "+x"})

    # road bridge deck, full pitch, seamless
    b.box(0, X1, PIER_TOP, DECK_TOP, DECK_Z0, DECK_Z1, "deck", skip=open_x | {"-y"})
    for z in (DECK_Z0, DECK_Z1 - 0.2):
        b.box(0, X1, DECK_TOP, DECK_TOP + 1.1, z, z + 0.2, "railing", skip=open_x | {"-y"})

    # hoist gantry: a column on each half pier, a slab above, a hoist housing on the slab
    for (xa, xb, tile_face) in ((0, ph, "-x"), (X1 - ph, X1, "+x")):
        b.box(xa, xb, PIER_TOP, HOIST_DECK_Y0, -6.5, -1.5, "concrete", skip={tile_face, "-y", "+y"})
    b.box(0, X1, HOIST_DECK_Y0, HOIST_DECK_Y1, HOIST_Z0, HOIST_Z1, "concrete", skip=open_x)
    b.box(3, 15, HOIST_DECK_Y1, 36, -8, -2, "hoist", skip={"-y"})
    b.prism([(-8.4, 36), (-1.6, 36), (-5, 37.6)], 2.6, 15.4, "hoist")
    rope_z = zc - GATE_R_OUT * math.cos(phi1)
    for x in (5, 13):
        b.box(x - 0.1, x + 0.1, GATE_TOP_Y, HOIST_DECK_Y0, rope_z - 0.1, rope_z + 0.1, "railing", skip={"-y", "+y"})

    # stilling-basin apron with an end sill
    b.box(0, X1, -1, 0, APRON_Z0, APRON_Z1, "apron", skip=open_x | {"-y"})
    b.box(0, X1, 0, 1.8, APRON_Z1 - 3, APRON_Z1, "apron", skip=open_x | {"-y"})


# ---------------------------------------------------------------- 2. barrage end block
def build_barrage_end(b):
    # abutment wall: same profile as a pier but 4 m thick, row side at x=0
    pier = [(PIER_Z0, 0), (PIER_Z1, 0), (PIER_Z1, 20), (17, PIER_TOP), (-7, PIER_TOP), (PIER_Z0, 19)]
    b.prism(pier, 0, 4, "concrete")
    b.box(0, 8, PIER_TOP, DECK_TOP, DECK_Z0, DECK_Z1, "deck", skip={"-x", "-y"})
    # earthen bund behind the wall: flat to x=8, then sloping down into the bank, widening as it goes
    zb0, zb1, yb = -22.0, 32.0, -2.0
    sections = [(4, 24, -10, 20), (8, 24, -10, 20), (18, 12, -14, 24), (END_LEN, 2, -18, 28)]
    rings = [[(x, yb, zb0), (x, yb, zb1), (x, y, zt1), (x, y, zt0)] for x, y, zt0, zt1 in sections]
    b.loft(rings, "earth")


# ---------------------------------------------------------------- 3. pump house
def y_arc(z, half=HALL_Z / 2):
    """Underside of the arched roof: wall height at the eaves, +HALL_ROOF_RISE at the ridge."""
    return HALL_WALL_H + HALL_ROOF_RISE * (1 - (z / half) ** 2)


def build_pumphouse(b):
    hx, hz = HALL_X / 2, HALL_Z / 2
    # hall body with arched top, roof shell with overhang, ridge monitor and cap
    n = 8
    arc = [(-hz + 2 * hz * i / n, y_arc(-hz + 2 * hz * i / n) - 0.03) for i in range(n + 1)]
    b.prism([(-hz, 0), (hz, 0)] + arc[::-1], -hx, hx, "wall")
    m, over = 10, 1.6
    zs = [-(hz + over) + 2 * (hz + over) * i / m for i in range(m + 1)]
    inner = [(z, y_arc(z)) for z in zs]
    outer = [(z, y_arc(z) + 0.7) for z in zs]
    b.prism(outer + inner[::-1], -hx - over, hx + over, "roof")
    ridge_y = y_arc(0) + 0.7
    b.box(-hx + 8, hx - 8, ridge_y - 0.2, ridge_y + 2.3, -3, 3, "wall", skip={"-y"})
    b.prism([(-3.6, ridge_y + 2.3), (3.6, ridge_y + 2.3), (0, ridge_y + 3.9)], -hx + 7, hx - 7, "roof")
    # plinth and pilasters on both long walls
    b.box(-hx - 1, hx + 1, 0, 2.5, -hz - 1, hz + 1, "concrete", skip={"-y"})
    for i in range(13):
        x = -54 + 9 * i
        for sgn in (-1, 1):
            z0, z1 = (hz, hz + 0.8) if sgn > 0 else (-hz - 0.8, -hz)
            b.box(x - 1, x + 1, 2.5, HALL_WALL_H, z0, z1, "concrete", skip={"-y", "-z" if sgn > 0 else "+z"})

    # forebay on the -Z side: lined canal, water surface, intake piers, trash-rack walkway
    fz0, fz1, fx = -60.0, -hz, 52.0
    for sx in (-1, 1):
        x0, x1 = (fx, fx + 1.5) if sx > 0 else (-fx - 1.5, -fx)
        b.box(x0, x1, -3.0, 1.2, fz0, fz1, "concrete", skip={"-y", "-z"})
    b.quad_up(-fx, fx, fz0, fz1, 0.35, "water")
    for i in range(7):
        x = -45 + 15 * i
        b.box(x - 1, x + 1, -3, 3.5, fz1 - 14, fz1, "concrete", skip={"-y", "+z"})
    b.box(-fx, fx, 3.5, 4.3, fz1 - 14, fz1 - 12, "concrete", skip={"-y"})

    # delivery cistern / surge pool on the +Z side
    cz0, cz1, cx, ch = CISTERN_Z0, CISTERN_Z1, CISTERN_X, CISTERN_H
    b.box(-cx, cx, 0, ch, cz0, cz1, "concrete", skip={"-y"})
    rim, rh = 1.5, 2.5
    b.box(-cx, cx, ch, ch + rh, cz0, cz0 + rim, "concrete", skip={"-y"})
    b.box(-cx, cx, ch, ch + rh, cz1 - rim, cz1, "concrete", skip={"-y"})
    b.box(-cx, -cx + rim, ch, ch + rh, cz0 + rim, cz1 - rim, "concrete", skip={"-y"})
    b.box(cx - rim, cx, ch, ch + rh, cz0 + rim, cz1 - rim, "concrete", skip={"-y"})
    b.quad_up(-cx + rim, cx - rim, cz0 + rim, cz1 - rim, ch + 1.2, "water")

    # six delivery pipes: out of the rear wall, over saddles, into the cistern
    def pipe_y(z):
        for (_, y0, z0), (_, y1, z1) in zip(PIPE_PATH, PIPE_PATH[1:]):
            if z0 <= z <= z1:
                return y0 + (y1 - y0) * (z - z0) / (z1 - z0)
        raise ValueError(z)

    for px in PIPE_X:
        b.tube([(px, y, z) for _, y, z in PIPE_PATH], PIPE_R, PIPE_SIDES, "pipe")
        for z in (43.0, 57.0):  # flange collars
            y = pipe_y(z)
            t = Vector((0, PIPE_PATH[3][1] - PIPE_PATH[2][1], PIPE_PATH[3][2] - PIPE_PATH[2][2])).normalized()
            c = Vector((px, y, z))
            b.tube([tuple(c - t * 0.3), tuple(c + t * 0.3)], PIPE_R + 0.3, PIPE_SIDES, "concrete", caps=True)
        for z in (31.0, 44.0, 57.0):  # saddle piers
            b.box(px - 1.8, px + 1.8, 0, pipe_y(z) - 1.3, z - 1.2, z + 1.2, "concrete", skip={"-y"})


# ---------------------------------------------------------------- 4. trees
def crown_ellipsoid(b, cx, cy, cz, rxz, ry, seg, ring_lats, mat, seed):
    rnd = random.Random(seed)
    bm = b.bm
    top = bm.verts.new((cx, -cz, cy + ry))
    bot = bm.verts.new((cx, -cz, cy - ry))
    rings = []
    for lat in ring_lats:
        r = rxz * math.cos(lat)
        y = cy + ry * math.sin(lat)
        ring = []
        for k in range(seg):
            a = 2 * math.pi * k / seg + 0.3 * lat
            rr = r * (1 + rnd.uniform(-0.07, 0.07))
            ring.append(bm.verts.new((cx + rr * math.cos(a), -(cz + rr * math.sin(a)), y)))
        rings.append(ring)
    faces = []
    for k in range(seg):
        j = (k + 1) % seg
        faces.append(bm.faces.new((top, rings[0][j], rings[0][k])))
        for r in range(len(rings) - 1):
            faces.append(bm.faces.new((rings[r][k], rings[r][j], rings[r + 1][j], rings[r + 1][k])))
        faces.append(bm.faces.new((bot, rings[-1][k], rings[-1][j])))
    b._finish(faces, mat, recalc=True)


def trunk(b, h, r0, r1, sides):
    """Open tapered trunk (no caps: base sits on the ground, top is inside the crown)."""
    b.tube([(0, 0, 0), (0, h, 0)], r0, sides, "trunk")
    # taper: pull the top ring in
    for v in b.bm.verts:
        if v.co.z > h - 1e-6:
            v.co.x *= r1 / r0
            v.co.y *= r1 / r0


def build_tree_round(b):
    trunk(b, 0.55, 0.05, 0.035, 4)
    crown_ellipsoid(b, 0, 0.68, 0, 0.40, 0.32, 5, (math.radians(45), 0, -math.radians(45)), "leaf", 7)


def build_tree_tall(b):
    trunk(b, 0.30, 0.04, 0.03, 4)
    seg = 5
    bm = b.bm
    rnd = random.Random(11)
    levels = [(0.20, 0.10), (0.42, 0.21), (0.72, 0.14)]
    rings = []
    for y, r in levels:
        rings.append([bm.verts.new((r * (1 + rnd.uniform(-0.06, 0.06)) * math.cos(2 * math.pi * k / seg + 0.4 * y),
                                    -(r * math.sin(2 * math.pi * k / seg + 0.4 * y)), y)) for k in range(seg)])
    apex = bm.verts.new((0, 0, 1.0))
    base = bm.verts.new((0, 0, levels[0][0] - 0.0))
    faces = []
    for k in range(seg):
        j = (k + 1) % seg
        faces.append(bm.faces.new((base, rings[0][k], rings[0][j])))
        for r in range(2):
            faces.append(bm.faces.new((rings[r][k], rings[r][j], rings[r + 1][j], rings[r + 1][k])))
        faces.append(bm.faces.new((rings[2][k], rings[2][j], apex)))
    b._finish(faces, "leaf", recalc=True)



# ---------------------------------------------------------------- 6. dam spillway bay
OGEE_CREST_Z, OGEE_CREST_Y = 3.0, 36.0
SPILL_PIER_TOP = 50.0
SPILL_GATE_C = (15.0, 44.0)   # trunnion (z, y)
SPILL_GATE_R = (16.0, 15.4)   # outer, inner radius


def ogee_profile():
    """(z, y) of the dam body: vertical upstream face, ogee crest (y = x^1.85 / 14.2 below the crest),
    0.75H:1V glacis, bucket and lip, closed along the foundation."""
    pts = [(0, 0), (0, 35.2), (1.0, 36.0), (OGEE_CREST_Z, OGEE_CREST_Y)]
    for x in (1, 2.5, 4.5, 7, 10, 13, 15.2):
        pts.append((OGEE_CREST_Z + x, OGEE_CREST_Y - x ** 1.85 / 14.2))
    # glacis: slope 1.333 down from the tangent point, then bucket and lip
    pts += [(32.6, 6.0), (35.0, 3.9), (37.5, 2.4), (40.0, 1.7), (42.5, 2.1), (44.5, 3.3), (46.0, 4.8), (46.0, 0)]
    return pts


def build_dam_spillway_bay(b):
    X1, ph = BAY_PITCH, PIER_HALF
    open_x = {"-x", "+x"}
    b.prism(ogee_profile(), 0, X1, "concrete")
    pier = [(0, 30), (-5, 38), (-5, SPILL_PIER_TOP), (16, SPILL_PIER_TOP), (16, 27)]
    b.prism(pier, 0, ph, "concrete")
    b.prism(pier, X1 - ph, X1, "concrete")

    zc, yc = SPILL_GATE_C
    ro, ri = SPILL_GATE_R
    phi0 = math.asin((OGEE_CREST_Y - yc) / ro)
    phi1 = math.asin((48.0 - yc) / ro)
    steps = 5
    phis = [phi0 + (phi1 - phi0) * i / steps for i in range(steps + 1)]
    outer = [(zc - ro * math.cos(p), yc + ro * math.sin(p)) for p in phis]
    inner = [(zc - ri * math.cos(p), yc + ri * math.sin(p)) for p in phis]
    b.prism(outer + inner[::-1], ph, X1 - ph, "gate", caps=False)
    for (xa, xb) in ((ph, ph + 0.7), (X1 - ph - 0.7, X1 - ph)):
        for p in (inner[0], inner[-1]):
            d = Vector((p[0] - zc, p[1] - yc)).normalized()
            n = Vector((-d.y, d.x)) * 0.5
            b.prism([(zc + n.x, yc + n.y), (p[0] + n.x, p[1] + n.y), (p[0] - n.x, p[1] - n.y), (zc - n.x, yc - n.y)],
                    xa, xb, "gate")
    for deg in (-18, 6):
        a = math.radians(deg)
        gz, gy = zc - (ri - 0.5) * math.cos(a), yc + (ri - 0.5) * math.sin(a)
        b.box(ph + 0.7, X1 - ph - 0.7, gy - 0.4, gy + 0.4, gz - 0.4, gz + 0.4, "gate", skip=open_x)

    b.box(0, X1, SPILL_PIER_TOP, 52.0, 4.0, 12.0, "deck", skip=open_x | {"-y"})
    for (xa, xb, tile_face) in ((0, ph, "-x"), (X1 - ph, X1, "+x")):
        b.box(xa, xb, 52.0, 56.0, -4.0, 0.0, "concrete", skip={tile_face, "-y", "+y"})
    b.box(0, X1, 56.0, 57.0, -5.0, 2.0, "concrete", skip=open_x)
    b.box(3, 15, 57.0, 61.0, -4.0, 1.0, "hoist", skip={"-y"})
    b.prism([(-4.4, 61.0), (1.4, 61.0), (-1.5, 62.6)], 2.6, 15.4, "hoist")
    rope_z = zc - ro * math.cos(phi1)
    for x in (5, 13):
        b.box(x - 0.12, x + 0.12, 48.0, 56.0, rope_z - 0.12, rope_z + 0.12, "gate", skip={"-y", "+y"})
    b.box(0, X1, -1, 0, 46.0, 62.0, "apron", skip=open_x | {"-y"})


# ---------------------------------------------------------------- 7. dam gravity block
GRAV_PITCH, GRAV_TOP, GRAV_SLOPE, GRAV_ROAD = 20.0, 52.0, 0.75, 10.0


def build_dam_gravity_block(b):
    X1 = GRAV_PITCH
    open_x = {"-x", "+x"}
    deck_y0 = GRAV_TOP - 2.0
    shoulder_y = GRAV_TOP - GRAV_ROAD / GRAV_SLOPE      # where the 0.75:1 face meets the road edge
    toe_z = GRAV_SLOPE * GRAV_TOP
    b.prism([(0, 0), (toe_z, 0), (GRAV_ROAD, shoulder_y), (GRAV_ROAD, deck_y0), (0, deck_y0)], 0, X1, "masonry")
    for y in (8.0, 16.0, 24.0, 32.0):                   # coursing ledges on the downstream face
        fz = GRAV_SLOPE * (GRAV_TOP - y)
        b.box(0, X1, y, y + 0.4, fz - 0.2, fz + 0.35, "masonry", skip=open_x | {"-y", "-z"})
    b.box(0, X1, deck_y0, GRAV_TOP, 0, GRAV_ROAD, "deck", skip=open_x | {"-y"})
    for z0 in (0.0, GRAV_ROAD - 0.5):
        b.box(0, X1, GRAV_TOP, GRAV_TOP + 1.2, z0, z0 + 0.5, "parapet", skip=open_x | {"-y"})


MODELS = {
    "barrage_bay": build_barrage_bay,
    "barrage_end": build_barrage_end,
    "pumphouse": build_pumphouse,
    "tree_round": build_tree_round,
    "tree_tall": build_tree_tall,
    "dam_spillway_bay": build_dam_spillway_bay,
    "dam_gravity_block": build_dam_gravity_block,
}


# ---------------------------------------------------------------- export
def export_model(name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    b = Builder(name)
    MODELS[name](b)
    obj = b.to_object()
    me = obj.data
    me.calc_loop_triangles()
    tris = len(me.loop_triangles)
    xs = [v.co for v in me.vertices]
    # report bounds in glTF axes (x, z_blender, -y_blender)
    lo = [min(c.x for c in xs), min(c.z for c in xs), min(-c.y for c in xs)]
    hi = [max(c.x for c in xs), max(c.z for c in xs), max(-c.y for c in xs)]
    assert tris <= BUDGETS[name], f"{name}: {tris} tris over budget {BUDGETS[name]}"
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, name + ".glb")
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", export_yup=True, export_apply=True,
                              export_materials="EXPORT", use_selection=True, export_cameras=False,
                              export_lights=False)
    print(f"BUILT {name}: tris={tris} budget={BUDGETS[name]} materials={b.mats} "
          f"bounds_min={[round(v, 3) for v in lo]} bounds_max={[round(v, 3) for v in hi]} -> {path}")


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    for name in (argv or list(MODELS)):
        export_model(name)


main()
