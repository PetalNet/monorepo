"""Measured tile-centred inventory as meshes with ground-relative heights.

The consumer samples terrain at each vertex unless a mesh supplies anchor_m. An
anchor changes the terrain sample, never the east/north coordinates of vertices.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
from collections import Counter
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path, PurePosixPath

import numpy as np
import shapely
from PIL import Image
from rasterio.features import rasterize, shapes
from rasterio.transform import from_origin
from scipy import ndimage
from shapely.geometry import LineString, Polygon, box, shape

from . import architecture
from .athletic import ATLAS_SPACING_M, classify_fields, colour_atlas, marking_polygon
from .site import SiteError, Tile

SURFACES = {
    "asphalt": 0.04,
    "concrete": 0.04,
    "track": 0.05,
    "gravel": 0.04,
    "clay": 0.04,
    "turf": 0.025,
    "athletic_turf": 0.025,
    "natural_grass": 0.025,
}
LINES = {"paint_white": 0.07, "paint_yellow": 0.07, "paint_black": 0.07, "concrete": 0.06}
DEFAULTS = {
    "line": {"width_m": 0.1},
    "curb": {"width_m": 0.15, "height_m": 0.15},
    "fence": {"height_m": 2.4},
    "light_pole": {"heading_deg": 0, "arms": 2, "floodlight": False},
    "bench": {"length_m": 1.8},
    "bleacher": {"rows": 5, "step_m": 0.8, "rise_m": 0.35},
    "goalpost": {"height_m": 5.6, "width_m": 5.64},
    "soccer_goal": {"width_m": 7.32, "height_m": 2.44, "depth_m": 2.0},
    "wheel_stop": {"length_m": 1.8},
    "dumpster": {},
    "pallet": {"stack": 1},
    "parked_car": {"colour": "car_silver"},
}
GEOMETRY = {
    "decal": {"image", "bounds_m"},
    "parking_area": {"ring"},
    "surface": {"ring", "material"},
    "line": {"points", "material", "width_m"},
    "curb": {"points", "width_m", "height_m"},
    "fence": {"points", "height_m", "ground_anchor"},
    "light_pole": {"point", "height_m", "heading_deg", "arms", "floodlight"},
    "bench": {"point", "heading_deg", "length_m"},
    "bleacher": {"points", "rows", "step_m", "rise_m"},
    "goalpost": {"point", "heading_deg", "height_m", "width_m"},
    "soccer_goal": {"point", "heading_deg", "width_m", "height_m", "depth_m"},
    "wheel_stop": {"point", "heading_deg", "length_m"},
    "dumpster": {"point", "heading_deg"},
    "pallet": {"point", "heading_deg", "stack"},
    "parked_car": {"point", "heading_deg", "colour"},
}
# How a feature was placed: from evidence (the default), by a placement rule, or invented as clutter. Rule and
# invented features are tagged in the output so they can be told apart and left out.
ORIGINS = ("evidence", "rule", "invented")
CAR_COLOURS = ("car_white", "car_silver", "car_black", "car_red", "car_blue")
BIN_M = 126.0
MAX_EDGE_M = 2.0
MAX_MESH_TRIANGLES = 20000
GRASS_MASK_PIXELS = 2048
FOOTING_SINK_M = 0.3
BLEACHER_SINK_M = 0.6
DECAL_OFFSET_M = 0.08
# Paved surfaces take the photo's colour at each vertex relative to that material's median over the tile, so patching,
# wear and staining show while the finish's calibrated albedo stays the average. The clamp keeps a car or a shadow in
# the photo from turning a vertex black or white.
TINT_MATERIALS = ("asphalt", "concrete")
TINT_RANGE = (0.4, 2.0)
SETTINGS = {
    "athletic_surface_version": 1,
    "athletic_atlas_spacing_m": ATLAS_SPACING_M,
    "decal_offset_m": DECAL_OFFSET_M,
    "surfaces": SURFACES,
    "lines": LINES,
    "defaults": DEFAULTS,
    "bin_m": BIN_M,
    "max_edge_m": MAX_EDGE_M,
    "terrain_topology": "landscape_00_11_triangles",
    "rod_sides": {"large": 24, "small": 8},
    "max_mesh_triangles": MAX_MESH_TRIANGLES,
    "grass_mask_pixels": GRASS_MASK_PIXELS,
    "footing_sink_m": FOOTING_SINK_M,
    "bleacher_sink_m": BLEACHER_SINK_M,
    "tint_materials": TINT_MATERIALS,
    "tint_range": TINT_RANGE,
}


def _number(value, label: str, positive: bool = False) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise SiteError(f"{label}: expected a finite number")
    if positive and value <= 0:
        raise SiteError(f"{label}: must be positive")
    return float(value)


def _point(value, label: str, tile: Tile) -> tuple[float, float]:
    if not isinstance(value, list) or len(value) != 2:
        raise SiteError(f"{label}: expected [east, north]")
    point = tuple(_number(v, label) for v in value)
    if any(abs(v) > tile.size_m / 2 for v in point):
        raise SiteError(f"{label}: coordinates outside tile")
    return point


def _feature(raw, tile: Tile) -> tuple[dict, list[str]]:
    if not isinstance(raw, dict):
        raise SiteError("feature <unknown>: expected an object")
    ident = raw.get("id", "<unknown>")
    label = f"feature {ident}"
    if not isinstance(ident, str) or not ident.strip() or "id" not in raw:
        raise SiteError(f"{label}: id must be a nonempty string")
    kind = raw.get("type")
    if not isinstance(kind, str) or kind not in GEOMETRY:
        raise SiteError(f"{label}: unsupported type {kind!r}")
    unknown = set(raw) - GEOMETRY[kind] - {"id", "type", "evidence", "confidence", "origin"}
    if unknown:
        raise SiteError(f"{label}: unknown fields {sorted(unknown)}")
    if not isinstance(raw.get("evidence"), str) or not raw["evidence"].strip():
        raise SiteError(f"{label}: evidence must identify an image/crop")
    confidence = _number(raw.get("confidence"), f"{label}.confidence")
    if not 0 <= confidence <= 1:
        raise SiteError(f"{label}: confidence must be in [0,1]")
    if raw.get("origin", "evidence") not in ORIGINS:
        raise SiteError(f"{label}: origin must be one of {', '.join(ORIGINS)}")
    f = {**DEFAULTS.get(kind, {}), "origin": "evidence", **raw}
    priors = [
        f"{ident}: {key}={value} (dimensional/shape prior)"
        for key, value in DEFAULTS.get(kind, {}).items()
        if key not in raw
    ]
    if kind == "decal":
        bounds = f.get("bounds_m")
        if not isinstance(bounds, list) or len(bounds) != 4:
            raise SiteError(f"{label}: bounds_m must be [west,south,east,north]")
        west, south = _point(bounds[:2], f"{label}.bounds_m", tile)
        east, north = _point(bounds[2:], f"{label}.bounds_m", tile)
        if west >= east or south >= north:
            raise SiteError(f"{label}: bounds_m must have west < east and south < north")
        f["bounds_m"] = [west, south, east, north]
    elif "point" in GEOMETRY[kind]:
        f["point"] = _point(f.get("point"), label, tile)
    else:
        key = "ring" if "ring" in GEOMETRY[kind] else "points"
        values = f.get(key)
        if not isinstance(values, list):
            raise SiteError(f"{label}: {key} must be an array")
        points = [_point(v, label, tile) for v in values]
        if key == "ring" and len(points) > 1 and points[-1] == points[0]:
            points.pop()
        if len(points) < (3 if key == "ring" else 2):
            raise SiteError(f"{label}: too few {key}")
        if any(a == b for a, b in pairwise(points)):
            raise SiteError(f"{label}: degenerate segment")
        if kind == "bleacher" and len(points) != 2:
            raise SiteError(f"{label}: bleacher needs exactly two endpoints")
        if key == "ring":
            polygon = Polygon(points)
            if not polygon.is_valid or polygon.area <= 0:
                raise SiteError(f"{label}: ring must be simple with nonzero area")
        f[key] = points
    for key in GEOMETRY[kind]:
        if key.endswith("_m") and key != "bounds_m":
            f[key] = _number(f.get(key), f"{label}.{key}", positive=True)
    if kind == "bleacher" and f["rise_m"] <= 0.03:
        raise SiteError(f"{label}: rise_m must exceed the 0.03 m seat underside")
    if kind == "fence" and f["height_m"] <= 0.08:
        raise SiteError(f"{label}: height_m must exceed the 0.08 m fabric clearance")
    if kind in ("surface", "line"):
        allowed = SURFACES if kind == "surface" else LINES
        if not isinstance(f.get("material"), str) or f["material"] not in allowed:
            raise SiteError(f"{label}: unsupported material {f.get('material')!r}")
        if kind == "line" and f["material"] == "concrete" and "width_m" not in raw:
            raise SiteError(f"{label}: concrete sidewalk requires width_m")
    if "heading_deg" in GEOMETRY[kind]:
        f["heading_deg"] = _number(f.get("heading_deg"), f"{label}.heading_deg")
    if kind == "parked_car" and f["colour"] not in CAR_COLOURS:
        raise SiteError(f"{label}: colour must be one of {', '.join(CAR_COLOURS)}")
    for key in ("rows", "arms", "stack"):
        if key in f and (type(f[key]) is not int or f[key] <= 0 or (key == "arms" and f[key] not in (2, 4))):
            raise SiteError(f"{label}: {key} must be a positive integer" + (" (2 or 4)" if key == "arms" else ""))
    if "floodlight" in f and type(f["floodlight"]) is not bool:
        raise SiteError(f"{label}: floodlight must be boolean")
    # Optional per-segment anchors are explicit measured EN locations, one for each input segment.
    if "ground_anchor" in f:
        anchors = f["ground_anchor"]
        if not isinstance(anchors, list) or len(anchors) != len(f["points"]) - 1:
            raise SiteError(f"{label}: ground_anchor needs one [east,north] per segment")
        f["ground_anchor"] = [_point(a, label, tile) for a in anchors]
    return f, priors


class _Mesh:
    def __init__(self, material: str, anchor=None, collision: bool = True):
        self.data = {"material": material, "vertices": [], "triangles": [], "collision": collision}
        if anchor is not None:
            self.data["anchor_m"] = list(anchor)

    def add(self, vertices, triangles):
        offset = len(self.data["vertices"])
        self.data["vertices"].extend([list(v) for v in vertices])
        self.data["triangles"].extend([[offset + i for i in t] for t in triangles])

    def box(self, centre, size, transform):
        x, y, z = centre
        a, b, c = (s / 2 for s in size)
        vertices = [
            transform(x + dx, y + dy, z + dz)
            for dx, dy, dz in (
                (-a, -b, -c),
                (a, -b, -c),
                (a, b, -c),
                (-a, b, -c),
                (-a, -b, c),
                (a, -b, c),
                (a, b, c),
                (-a, b, c),
            )
        ]
        self.add(
            vertices,
            (
                (0, 2, 1),
                (0, 3, 2),
                (4, 5, 6),
                (4, 6, 7),
                (0, 1, 5),
                (0, 5, 4),
                (1, 2, 6),
                (1, 6, 5),
                (2, 3, 7),
                (2, 7, 6),
                (3, 0, 4),
                (3, 4, 7),
            ),
        )

    def rod(self, start, end, radius, top_radius=None):
        delta = tuple(b - a for a, b in zip(start, end))
        length = math.sqrt(sum(v * v for v in delta))
        axis = tuple(v / length for v in delta)
        ref = (0, 0, 1) if abs(axis[2]) < 0.9 else (0, 1, 0)
        u = (
            axis[1] * ref[2] - axis[2] * ref[1],
            axis[2] * ref[0] - axis[0] * ref[2],
            axis[0] * ref[1] - axis[1] * ref[0],
        )
        norm = math.sqrt(sum(v * v for v in u))
        u = tuple(v / norm for v in u)
        v = (axis[1] * u[2] - axis[2] * u[1], axis[2] * u[0] - axis[0] * u[2], axis[0] * u[1] - axis[1] * u[0])
        sides = SETTINGS["rod_sides"]["large" if radius >= 0.04 else "small"]
        vertices = []
        for centre, r in ((start, radius), (end, radius if top_radius is None else top_radius)):
            for i in range(sides):
                angle = i * math.tau / sides
                vertices.append([centre[j] + r * (u[j] * math.cos(angle) + v[j] * math.sin(angle)) for j in range(3)])
        triangles = []
        for i in range(sides):
            k = (i + 1) % sides
            triangles.extend(((i, k, k + sides), (i, k + sides, i + sides)))
        triangles.extend((0, i + 1, i) for i in range(1, sides - 1))
        triangles.extend((sides, i + sides, i + sides + 1) for i in range(1, sides - 1))
        self.add(vertices, triangles)


def _transform(point, heading):
    angle = math.radians(heading)
    c, s = math.cos(angle), math.sin(angle)
    return lambda x, y, z: (point[0] + c * x - s * y, point[1] + s * x + c * y, z)


def _polygons(geometry):
    if geometry.geom_type == "Polygon":
        yield geometry
    elif hasattr(geometry, "geoms"):
        for child in geometry.geoms:
            yield from _polygons(child)


def _planar(polygon, material, z, meshes, tile):
    if polygon.is_empty:
        return
    # Clip before triangulation: bounded meshes and edges, including concave polygons and holes from buffers.
    west, south, east, north = polygon.bounds
    half = tile.size_m / 2
    polygon = polygon.intersection(box(-half, -half, half, half))
    for east_bin in range(math.floor(west / BIN_M), math.floor(east / BIN_M) + 1):
        for north_bin in range(math.floor(south / BIN_M), math.floor(north / BIN_M) + 1):
            clipped = polygon.intersection(
                box(east_bin * BIN_M, north_bin * BIN_M, (east_bin + 1) * BIN_M, (north_bin + 1) * BIN_M)
            )
            mesh = _Mesh(material, collision=False)
            # Integer subdivisions preserve Landscape's 00--11 diagonal and tile-centred grid origin.
            cell = tile.quad_m / math.ceil(tile.quad_m * math.sqrt(2) / MAX_EDGE_M)
            if clipped.is_empty:
                continue
            x0, y0, x1, y1 = clipped.bounds
            for gx in range(math.floor((x0 + half) / cell), math.ceil((x1 + half) / cell)):
                for gy in range(math.floor((y0 + half) / cell), math.ceil((y1 + half) / cell)):
                    patch_west, patch_south = gx * cell - half, gy * cell - half
                    corners = [
                        (patch_west, patch_south),
                        (patch_west + cell, patch_south),
                        (patch_west + cell, patch_south + cell),
                        (patch_west, patch_south + cell),
                    ]
                    for indices in [(0, 1, 2), (0, 2, 3)]:
                        patch = clipped.intersection(Polygon([corners[i] for i in indices]))
                        for part in _polygons(patch):
                            for triangle in shapely.constrained_delaunay_triangles(part).geoms:
                                points = list(triangle.exterior.coords)[:3]
                                a, b, c = points
                                if (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0:
                                    points.reverse()
                                mesh.add([(x, y, z) for x, y in points], [(0, 1, 2)])
            if mesh.data["triangles"]:
                meshes.append(mesh.data)


def _curb(f, meshes):
    width, height = f["width_m"], f["height_m"]
    for start, end in zip(f["points"], f["points"][1:]):
        length = math.dist(start, end)
        transform = _transform(start, math.degrees(math.atan2(end[1] - start[1], end[0] - start[0])))
        sections = math.ceil(length / MAX_EDGE_M)
        for first in range(0, sections, 60):
            mesh = _Mesh("concrete")
            for i in range(first, min(sections, first + 60)):
                mesh.box(
                    ((i + 0.5) * length / sections, 0, (height - 0.05) / 2),
                    (length / sections, width, height + 0.05),
                    transform,
                )
            meshes.append(mesh.data)


def _fence(f, meshes, priors):
    height = f["height_m"]
    priors.append(
        f"{f['id']}: steel posts r=.035 m at <=3 m; rails r=.025 m; masked chainlink .1 m pitch, .002 m wires"
    )
    for index, (start, end) in enumerate(zip(f["points"], f["points"][1:])):
        length = math.dist(start, end)
        panels = math.ceil(length / 3)
        transform = _transform(start, math.degrees(math.atan2(end[1] - start[1], end[0] - start[0])))
        anchor = f.get("ground_anchor", [None] * (len(f["points"]) - 1))[index]
        for first in range(0, panels, 40):
            last = min(panels, first + 40)
            mesh = _Mesh("steel", anchor)
            fabric = _Mesh("chainlink", anchor)
            for i in range(first, last + 1):
                x = i * length / panels
                mesh.rod(transform(x, 0, -0.05), transform(x, 0, height), 0.035)
            for i in range(first, last):
                lo, hi = i * length / panels, (i + 1) * length / panels
                for z in (0.15 * height, 0.95 * height):
                    mesh.rod(transform(lo, 0, z), transform(hi, 0, z), 0.025)
                fabric.add(
                    [
                        transform(lo, 0, 0.08),
                        transform(hi, 0, 0.08),
                        transform(hi, 0, height),
                        transform(lo, 0, height),
                    ],
                    [(0, 1, 2), (0, 2, 3)],
                )
            meshes.append(mesh.data)
            meshes.append(fabric.data)


def _prop(f, meshes, priors):
    kind = f["type"]
    if kind == "bleacher":
        a, b = f["points"]
        length = math.dist(a, b)
        anchor = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
        heading = math.degrees(math.atan2(b[1] - a[1], b[0] - a[0]))
    else:
        anchor, heading = f["point"], f["heading_deg"]
    t = _transform(anchor, heading)
    made = {}

    def mesh(material, collision=True):
        if material not in made:
            made[material] = _Mesh(material, anchor, collision)
        return made[material]

    def rod(material, a, b, r, top=None):
        mesh(material).rod(t(*a), t(*b), r, top)

    def block(material, centre, size, transform=None):
        mesh(material).box(centre, size, t if transform is None else transform)

    if kind == "light_pole":
        h = f["height_m"]
        rod("steel", (0, 0, -FOOTING_SINK_M), (0, 0, h), 0.11, 0.06)
        for i in range(f["arms"]):
            angle = math.tau * i / f["arms"]
            dx, dy = math.cos(angle), math.sin(angle)
            rod("steel", (0, 0, 0.92 * h), (dx * 1.2, dy * 1.2, 0.92 * h), 0.04)
            # Heads rotate with their arm and pitch 30 degrees for measured floodlight assemblies.
            pitch = math.pi / 6 if f["floodlight"] else 0

            def head(x, y, z, dx=dx, dy=dy, pitch=pitch):
                xx = x * math.cos(pitch) - z * math.sin(pitch)
                zz = x * math.sin(pitch) + z * math.cos(pitch)
                return t(dx * (1.2 + xx) - dy * y, dy * (1.2 + xx) + dx * y, 0.92 * h + zz)

            block("lamp_dark", (0, 0, 0), (0.65, 0.3, 0.2), head)
        priors.append(f"{f['id']}: mast radii .11/.06 m; 1.2 m arms at .92 height; heads .65x.3x.2 m")
    elif kind == "bench":
        length = f["length_m"]
        for y in (-0.16, 0, 0.16):
            block("wood", (0, y, 0.48), (length, 0.13, 0.045))
        for z in (0.72, 0.9):
            block("wood", (0, 0.23, z), (length, 0.045, 0.14))
        for x in (-length * 0.35, length * 0.35):
            for y in (-0.17, 0.17):
                rod("steel", (x, y, -FOOTING_SINK_M), (x, y, 0.46), 0.025)
            rod("steel", (x, 0.22, 0.44), (x, 0.22, 0.98), 0.025)
            rod("steel", (x, -0.22, 0.44), (x, 0.24, 0.44), 0.025)
        priors.append(f"{f['id']}: bench seat .48 m high, three .13 m slats; two back slats and steel legs")
    elif kind == "bleacher":
        step, rise = f["step_m"], f["rise_m"]
        supports = max(1, math.ceil(length / 3))
        for row in range(f["rows"]):
            y, z = row * step, (row + 1) * rise
            block("aluminum", (0, y, z), (length, step * 0.55, 0.06))
            for i in range(supports + 1):
                x = -length / 2 + i * length / supports
                rod("steel", (x, y, -BLEACHER_SINK_M), (x, y, z - 0.03), min(0.035, rise / 8))
                if row:
                    rod("steel", (x, y - step, -BLEACHER_SINK_M), (x, y, z - 0.03), min(0.025, rise / 10))
        priors.append(f"{f['id']}: bleacher seats .55 step deep and .06 m thick; supports <=3 m apart")
    elif kind == "goalpost":
        h, w = f["height_m"], f["width_m"]
        crossbar = h * 0.54
        rod("steel_yellow", (0, -0.7, -FOOTING_SINK_M), (0, -0.7, crossbar), 0.09)
        rod("steel_yellow", (0, -0.7, crossbar), (0, 0, crossbar), 0.09)
        rod("steel_yellow", (-w / 2, 0, crossbar), (w / 2, 0, crossbar), 0.06)
        for x in (-w / 2, w / 2):
            rod("steel_yellow", (x, 0, crossbar), (x, 0, h), 0.05)
        priors.append(f"{f['id']}: single support .7 m behind crossbar at .54 height; radii .09/.06/.05 m")
    elif kind == "soccer_goal":
        h, w, d = f["height_m"], f["width_m"], f["depth_m"]
        for x in (-w / 2, w / 2):
            rod("paint_white", (x, 0, -FOOTING_SINK_M), (x, 0, h), 0.04)
            rod("paint_white", (x, 0, h), (x, d, h), 0.03)
            rod("paint_white", (x, d, -FOOTING_SINK_M), (x, d, h), 0.03)
            rod("paint_white", (x, 0, 0.03), (x, d, 0.03), 0.03)
        rod("paint_white", (-w / 2, 0, h), (w / 2, 0, h), 0.04)
        rod("paint_white", (-w / 2, d, h), (w / 2, d, h), 0.03)
        net = mesh("net", False)

        def wire(a, b):
            net.rod(t(*a), t(*b), 0.003)

        for i in range(math.ceil(w / 0.3) + 1):
            x = -w / 2 + w * i / math.ceil(w / 0.3)
            wire((x, d, 0), (x, d, h))
            wire((x, 0, h), (x, d, h))
        for i in range(math.ceil(h / 0.3) + 1):
            z = h * i / math.ceil(h / 0.3)
            wire((-w / 2, d, z), (w / 2, d, z))
            for x in (-w / 2, w / 2):
                wire((x, 0, z), (x, d, z))
        for i in range(1, math.ceil(d / 0.3)):
            y = d * i / math.ceil(d / 0.3)
            wire((-w / 2, y, h), (w / 2, y, h))
            for x in (-w / 2, w / 2):
                wire((x, y, 0), (x, y, h))
        priors.append(f"{f['id']}: white frame r=.04/.03 m; box net r=.003 m spaced <=.3 m")
    elif kind == "wheel_stop":
        # Precast stop across the stall's head; local x runs along the stop.
        block("concrete", (0, 0, 0.05), (f["length_m"], 0.2, 0.2))
    elif kind == "dumpster":
        block("dumpster_green", (0, 0, 0.65), (1.85, 1.15, 1.1))
        block("rubber", (0, 0.08, 1.23), (1.85, 1.05, 0.06))
        for x in (-0.75, 0.75):
            for y in (-0.45, 0.45):
                rod("rubber", (x, y, 0), (x, y, 0.12), 0.05)
    elif kind == "pallet":
        for level in range(f["stack"]):
            z = level * 0.145
            for y in (-0.45, 0, 0.45):
                block("wood", (0, y, z + 0.05), (1.2, 0.1, 0.1))
            for y in (-0.42, -0.21, 0, 0.21, 0.42):
                block("wood", (0, y, z + 0.12), (1.2, 0.14, 0.025))
    elif kind == "parked_car":
        # Local x is the car's length, nose forward.
        block(f["colour"], (0, 0, 0.62), (4.5, 1.8, 0.66))
        block(f["colour"], (-0.25, 0, 1.15), (2.3, 1.6, 0.42))
        block("glass", (-0.25, 0, 1.15), (2.34, 1.5, 0.34))
        for x in (-1.4, 1.4):
            for y in (-0.82, 0.82):
                rod("rubber", (x, y - 0.11, 0.33), (x, y + 0.11, 0.33), 0.33)
    meshes.extend(m.data for m in made.values())


def _bounded(meshes):
    """Keep upload batches bounded without changing anchors or duplicating triangles."""
    # Paint and paving share a draw per material and spatial cell, rather than one per stripe.
    grouped = {}
    combined = []
    for mesh in meshes:
        if not mesh["collision"] and "anchor_m" not in mesh and "image" not in mesh:
            x = (min(v[0] for v in mesh["vertices"]) + max(v[0] for v in mesh["vertices"])) / 2
            y = (min(v[1] for v in mesh["vertices"]) + max(v[1] for v in mesh["vertices"])) / 2
            key = (mesh["material"], mesh.get("origin"), math.floor(x / BIN_M), math.floor(y / BIN_M))
            if key not in grouped:
                grouped[key] = _Mesh(mesh["material"], collision=False)
                if "origin" in mesh:
                    grouped[key].data["origin"] = mesh["origin"]
                combined.append(grouped[key].data)
            grouped[key].add(mesh["vertices"], mesh["triangles"])
        else:
            combined.append(mesh)
    result = []
    for mesh in combined:
        for offset in range(0, len(mesh["triangles"]), MAX_MESH_TRIANGLES):
            triangles = mesh["triangles"][offset : offset + MAX_MESH_TRIANGLES]
            indices = sorted({i for t in triangles for i in t})
            remap = {old: new for new, old in enumerate(indices)}
            result.append(
                {
                    **mesh,
                    "vertices": [mesh["vertices"][i] for i in indices],
                    "triangles": [[remap[i] for i in t] for t in triangles],
                }
            )
    return result


@dataclass
class Inventory:
    features: list[dict]
    source: dict
    priors: list[str]
    images: dict[str, bytes]
    fields: list[dict] = field(default_factory=list)


def _decal_image(path: Path, image, label: str) -> tuple[str, bytes]:
    if not isinstance(image, str) or not image.strip():
        raise SiteError(f"{label}: image must be a relative PNG path")
    relative = PurePosixPath(image)
    if relative.is_absolute() or ".." in relative.parts or "\\" in image or ":" in image:
        raise SiteError(f"{label}: image must stay within the inventory directory")
    try:
        file = (path.parent / image).resolve()
        if not file.is_relative_to(path.parent.resolve()):
            raise SiteError(f"{label}: image must stay within the inventory directory")
        data = file.read_bytes()
        with Image.open(io.BytesIO(data)) as png:
            if png.format != "PNG" or png.mode != "RGBA" or data[24:26] != b"\x08\x06":
                raise SiteError(f"{label}: image must be an 8-bit RGBA PNG")
            png.load()
            if png.getchannel("A").getextrema()[1] < 85:
                raise SiteError(f"{label}: image alpha must reach the 0.333 material cutoff (85/255)")
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise SiteError(f"{label}: cannot read decal image: {error}") from error
    return f"streetscape_decal_{hashlib.sha256(data).hexdigest()}.png", data


def load_inventory(path: Path, tile: Tile) -> Inventory:
    """Validate all inputs before cache reuse; retain the exact image bytes hashed by the stage key."""
    try:
        raw = json.loads(path.read_text())
    except (ValueError, OSError) as error:
        raise SiteError(f"streetscape: cannot read inventory: {error}") from error
    if not isinstance(raw, dict) or type(raw.get("schema_version")) is not int or raw["schema_version"] != 1:
        raise SiteError("streetscape: schema_version must be 1")
    if raw.get("coordinate_frame") != "tile_centred_east_north_m":
        raise SiteError("streetscape: coordinate_frame must be tile_centred_east_north_m")
    source = raw.get("source")
    if not isinstance(source, dict) or any(
        not isinstance(source.get(k), str) or not source[k].strip() for k in ("name", "license", "date")
    ):
        raise SiteError("streetscape: source needs name, license, date")
    if not isinstance(raw.get("features"), list):
        raise SiteError("streetscape: features must be an array")
    features, priors, seen, images = [], [], set(), {}
    for value in raw["features"]:
        feature, defaults = _feature(value, tile)
        if feature["id"] in seen:
            raise SiteError(f"feature {feature['id']}: duplicate id")
        seen.add(feature["id"])
        if feature["type"] == "decal":
            name, data = _decal_image(path, feature.get("image"), f"feature {feature['id']}")
            feature["image"] = name
            images[name] = data
        features.append(feature)
        priors.extend(defaults)
    fields = classify_fields(raw.get("fields", []), features)
    return Inventory(features, source, priors, images, fields)


def _tint(meshes: list[dict], photo: np.ndarray, tile: Tile) -> dict:
    """Give each paved mesh a per-vertex linear RGB tint from `photo` (3, n, n), north-up over the tile."""
    pixels = photo.shape[1]
    half = tile.size_m / 2
    summary = {}
    for material in TINT_MATERIALS:
        group = [m for m in meshes if m["material"] == material and "anchor_m" not in m]
        if not group:
            continue
        points = np.array([v[:2] for m in group for v in m["vertices"]], dtype=float)
        col = np.clip(np.floor((points[:, 0] + half) / tile.size_m * pixels).astype(int), 0, pixels - 1)
        row = np.clip(np.floor((half - points[:, 1]) / tile.size_m * pixels).astype(int), 0, pixels - 1)
        colour = photo[:, row, col].T
        visible = np.isfinite(colour).all(axis=1)
        if not visible.any():
            continue
        median = np.median(colour[visible], axis=0)
        if not np.all(median > 0):
            continue
        colour[~visible] = median
        tint = np.round(np.clip(colour / median, *TINT_RANGE), 3)
        start = 0
        for mesh in group:
            end = start + len(mesh["vertices"])
            mesh["tint"] = tint[start:end].tolist()
            start = end
        summary[material] = {"vertices": len(points), "median_linear_rgb": median.round(5).tolist()}
    return summary


def parking_details(areas, photo, grass, tile):
    """Resolve small planted islands and narrow painted lines only inside mapped, visible parking areas."""
    n = photo.shape[1]
    spacing, half = tile.size_m / n, tile.size_m / 2
    transform = from_origin(-half, half, spacing, spacing)
    lots = rasterize([(Polygon(f["ring"]), 1) for f in areas], (n, n), transform=transform).astype(bool)
    shown = np.isfinite(photo).all(axis=0) & lots
    interior = ndimage.binary_erosion(shown)
    lot_interior = ndimage.binary_erosion(lots)
    grey = np.where(shown, photo.mean(axis=0), 0)
    average = ndimage.uniform_filter(grey, 7) / np.maximum(ndimage.uniform_filter(shown.astype(np.float32), 7), 1e-5)
    paint = (grey > 1.55 * average) & (grey > .12) & ~grass
    details = []
    for kind, mask in (("curb", grass), ("line", paint)):
        # Crowns often obscure part of an island. Find its outline in the class map first, then retain
        # only continuous visible edges; never close a curb across an occlusion.
        allowed = lots if kind == "curb" else shown
        for geom, _ in shapes(np.ones_like(shown, np.uint8), mask=allowed & mask, transform=transform):
            polygon = shape(geom)
            if not 2 <= polygon.area <= (160 if kind == "curb" else 14):
                continue
            coords = np.asarray(shapely.segmentize(polygon.exterior, spacing / 2).coords)
            row = np.clip(((half - coords[:, 1]) / spacing).astype(int), 0, n - 1)
            col = np.clip(((coords[:, 0] + half) / spacing).astype(int), 0, n - 1)
            if not lot_interior[row, col].all():
                continue
            visible = interior[row, col]
            if kind == "curb":
                for section in ndimage.find_objects(ndimage.label(visible)[0]):
                    run = coords[section]
                    if len(run) < 2:
                        continue
                    edge = LineString(run)
                    if edge.length < 3:
                        continue
                    details.append({"type": "curb", "id": f"lot-detail-{len(details)}",
                                    "points": list(edge.simplify(spacing).coords), "width_m": .15, "height_m": .12,
                                    "confidence": .4, "evidence": "visible planted island edge inside mapped lot; curb inferred"})
                continue
            if not visible.all():
                continue
            corners = np.asarray(polygon.minimum_rotated_rectangle.exterior.coords)[:4]
            sides = np.roll(corners, -1, axis=0) - corners
            lengths = np.linalg.norm(sides, axis=1)
            i = int(np.argmin(lengths))
            if lengths[i] > max(1.4, 2 * spacing) or not 3 <= lengths.max() <= 9 or lengths.max() < 3 * lengths[i]:
                continue
            mid = corners[i] + sides[i] / 2
            points = [mid.tolist(), (mid + sides[(i + 1) % 4]).tolist()]
            details.append({"type": kind, "id": f"lot-detail-{len(details)}", "points": points, "width_m": .10,
                            "material": "paint_white", "confidence": .4,
                            "evidence": "bright narrow line on visible lot pavement; paint and width inferred"})
    return details


# Lot dressing priors. A stall is 2.7 m wide and 5.5 m deep; its stop sits .75 m in from the head. Lot poles run on a
# 30 m grid at a 9 m prior height; a shadow-measured pole keeps its own height. Not measurements.
STALL_M = 2.7
STALL_DEPTH_M = 5.5
STOP_SETBACK_M = 0.75
POLE_GRID_M = 30.0
POLE_PRIOR_M = 9.0
POLE_HEIGHTS_M = (5.0, 14.0)
SHADOW_STEP_M = 0.25
SHADOW_SIDE_M = 1.2
MIN_POLE_LOT_M2 = 2000.0
MIN_CLUTTER_LOT_M2 = 1500.0
CAR_SHARE = 0.35
DRESSING_VERSION = 1


def _shadow_poles(lot, photo, tile, sun):
    """Thin dark streaks running straight down-sun from a point: a pole and its shadow, with the height it implies.

    `sun` is (azimuth clockwise from grid north, elevation) in degrees.
    """
    azimuth, elevation = sun
    n = photo.shape[1]
    spacing, half = tile.size_m / n, tile.size_m / 2
    transform = from_origin(-half, half, spacing, spacing)
    inside = rasterize([(lot.buffer(-2.0), 1)], (n, n), transform=transform).astype(bool) if lot.area > 16 else None
    if inside is None or not inside.any():
        return []
    shown = np.isfinite(photo).all(axis=0)
    grey = np.where(shown, np.nan_to_num(photo).mean(axis=0), 0)
    weight = ndimage.uniform_filter(shown.astype(np.float32), 9 / spacing)
    local = ndimage.uniform_filter(grey, 9 / spacing) / np.maximum(weight, 1e-5)
    dark = np.where(shown & inside, np.clip(1 - grey / np.maximum(local, 1e-6), 0, 1), 0)
    rows, cols = np.nonzero(dark > 0.15)
    if not len(rows):
        return []
    base = np.stack([cols * spacing - half + spacing / 2, half - rows * spacing - spacing / 2], axis=1)
    toward = np.array([-math.sin(math.radians(azimuth)), -math.cos(math.radians(azimuth))])
    across = np.array([-toward[1], toward[0]])
    reach = POLE_HEIGHTS_M[1] / math.tan(math.radians(elevation))
    steps = np.arange(-SHADOW_STEP_M, reach + SHADOW_STEP_M, SHADOW_STEP_M)

    def sample(offset):
        points = base[:, None, :] + steps[None, :, None] * toward + offset * across
        return ndimage.map_coordinates(dark, [(half - points[..., 1]) / spacing - .5, (points[..., 0] + half) / spacing - .5],
                                       order=1, cval=0)

    centre = sample(0)
    sides = np.maximum(sample(SHADOW_SIDE_M), sample(-SHADOW_SIDE_M))
    streak = (centre > 0.15) & (centre - sides > 0.08)
    # The streak starts at the base: the step up-sun of it is not dark.
    run = np.cumprod(streak[:, 1:], axis=1).sum(axis=1) * SHADOW_STEP_M
    heights = run * math.tan(math.radians(elevation))
    keep = ~streak[:, 0] & (heights >= POLE_HEIGHTS_M[0]) & (heights <= POLE_HEIGHTS_M[1])
    poles = []
    for i in np.argsort(-run):
        if not keep[i]:
            continue
        point = base[i]
        if any(math.dist(point, q["point"]) < 5 for q in poles):
            continue
        end = point + toward * run[i]
        poles.append({"point": point.tolist(), "height_m": round(float(heights[i]), 2),
                      "shadow": [point.round(2).tolist(), end.round(2).tolist()]})
    return poles


def _painted_stalls(lot, lines):
    """Stalls between neighbouring parallel paint lines 2.2 to 3.4 m apart: (stop point, direction into the stall)."""
    segments = []
    for line in lines:
        a, b = (np.asarray(p, float) for p in line["points"])
        if lot.buffer(0.5).contains(LineString([a, b])):
            segments.append((a, b))
    stalls = []
    for i, (a, b) in enumerate(segments):
        u = (b - a) / np.linalg.norm(b - a)
        across = np.array([-u[1], u[0]])
        for c, d in segments[i + 1:]:
            v = (d - c) / np.linalg.norm(d - c)
            if abs(float(u @ v)) < math.cos(math.radians(8)):
                continue
            offset = (c + d) / 2 - (a + b) / 2
            if not 2.2 <= abs(float(offset @ across)) <= 3.4 or abs(float(offset @ u)) > 1.5:
                continue
            centre = ((a + b) / 2 + (c + d) / 2) / 2
            length = (np.linalg.norm(b - a) + np.linalg.norm(d - c)) / 2
            ends = [centre + u * length / 2, centre - u * length / 2]
            head = min(ends, key=lambda e: lot.exterior.distance(shapely.Point(e)))
            into = (centre - head) / np.linalg.norm(centre - head)
            stop = head + into * STOP_SETBACK_M
            if all(math.dist(stop, s[0]) > 1 for s in stalls):
                stalls.append((stop, into))
    return stalls


def _perimeter_stalls(lot):
    """Head-in stalls along every straight lot edge that fits a full stall."""
    stalls = []
    fit = lot.buffer(0.05)
    ring = list(lot.simplify(0.5).exterior.coords)
    for a, b in pairwise(np.asarray(ring, float)):
        length = float(np.linalg.norm(b - a))
        if length < STALL_M:
            continue
        u = (b - a) / length
        normal = np.array([-u[1], u[0]])
        if not lot.contains(shapely.Point((a + b) / 2 + normal)):
            normal = -normal
        for k in range(int(length // STALL_M)):
            head = a + u * (STALL_M / 2 + k * STALL_M + (length % STALL_M) / 2)
            corners = [head + u * w + normal * d for w, d in
                       ((-STALL_M / 2, 0), (STALL_M / 2, 0), (STALL_M / 2, STALL_DEPTH_M), (-STALL_M / 2, STALL_DEPTH_M))]
            if fit.contains(Polygon(corners)):
                stalls.append((head + normal * STOP_SETBACK_M, normal))
    return stalls


def _heading(vector):
    return round(math.degrees(math.atan2(vector[1], vector[0])), 3)


def lot_dressing(areas, details, photo, tile, *, sun=None, lamps=(), origins=ORIGINS, seed=0):
    """Props for flat parking lots, each tagged with its origin.

    evidence: lot poles from a measured shadow or a mapped lamp, wheel stops in stalls between painted lines.
    rule: poles on a grid in large lots and a wheel stop in every head-in stall along a lot's edges.
    invented: a dumpster with pallets in large lots and cars in some stalls; not evidence of anything.
    """
    features = []

    def add(kind, origin, evidence, confidence, **geometry):
        features.append({"id": f"lot-{origin}-{len(features)}", "type": kind, "origin": origin, "evidence": evidence,
                         "confidence": confidence, **geometry})

    lines = [d for d in details if d["type"] == "line"]
    half = tile.size_m / 2
    for area in areas:
        lot = Polygon(area["ring"])
        rng = np.random.default_rng([seed, int(hashlib.sha256(area["id"].encode()).hexdigest()[:8], 16)])
        poles = []
        if "evidence" in origins:
            for lamp in lamps:
                if lot.contains(shapely.Point(lamp["point"])):
                    poles.append(lamp["point"])
            if sun is not None and photo is not None:
                for pole in _shadow_poles(lot, photo, tile, sun):
                    poles.append(pole["point"])
                    add("light_pole", "evidence",
                        f"thin shadow from {pole['shadow'][0]} to {pole['shadow'][1]} m with the fitted sun at "
                        f"{sun[1]:.1f} degrees elevation; height {pole['height_m']} m from its length, about 20% "
                        "uncertain; arms and heads are priors", 0.35, point=pole["point"], height_m=pole["height_m"],
                        heading_deg=0)
        stalls = _painted_stalls(lot, lines) if "evidence" in origins else []
        for stop, into in stalls:
            add("wheel_stop", "evidence", "stall between two visible painted lines; stop position and size are priors",
                0.3, point=stop.round(3).tolist(), heading_deg=_heading((-into[1], into[0])))
        if "rule" in origins:
            if lot.area >= MIN_POLE_LOT_M2:
                core = lot.buffer(-6.0)
                west, south, east, north = lot.bounds
                for x in np.arange(west + POLE_GRID_M / 2, east, POLE_GRID_M):
                    for y in np.arange(south + POLE_GRID_M / 2, north, POLE_GRID_M):
                        if core.contains(shapely.Point(x, y)) and all(math.dist((x, y), p) >= POLE_GRID_M / 2 for p in poles):
                            add("light_pole", "rule", f"rule: lot poles on a {POLE_GRID_M:g} m grid; no pole seen here",
                                0.1, point=[round(x, 3), round(y, 3)], height_m=POLE_PRIOR_M, heading_deg=0)
            for stop, into in _perimeter_stalls(lot):
                if all(math.dist(stop, s[0]) >= 2 for s in stalls):
                    stalls.append((stop, into))
                    add("wheel_stop", "rule", "rule: a stop in every head-in stall that fits along the lot edge", 0.1,
                        point=stop.round(3).tolist(), heading_deg=_heading((-into[1], into[0])))
        if "invented" not in origins:
            continue
        for stop, into in stalls:
            if rng.random() < CAR_SHARE:
                centre = stop + into * 2.45
                add("parked_car", "invented", "invented: a parked car in a stall; not seen in the imagery", 0.0,
                    point=centre.round(3).tolist(), heading_deg=_heading(-into),
                    colour=CAR_COLOURS[int(rng.integers(len(CAR_COLOURS)))])
        if lot.area >= MIN_CLUTTER_LOT_M2:
            centre = np.asarray(lot.centroid.coords[0])
            corner = max((np.asarray(c) for c in lot.exterior.coords), key=lambda c: np.linalg.norm(c - centre))
            inward = (centre - corner) / np.linalg.norm(centre - corner)
            taken = [s[0] for s in stalls]
            for step in np.arange(3.0, 30.0, 1.0):
                spot = corner + inward * step
                if lot.buffer(-1.5).contains(shapely.Point(spot)) and all(math.dist(spot, t) > 3.5 for t in taken):
                    side = np.array([-inward[1], inward[0]])
                    add("dumpster", "invented", "invented: a dumpster in the lot's far corner", 0.0,
                        point=spot.round(3).tolist(), heading_deg=_heading(side))
                    for k, stack in enumerate((3, 1)):
                        point = spot + side * (2.0 + 1.4 * k)
                        if lot.buffer(-0.8).contains(shapely.Point(point)):
                            add("pallet", "invented", "invented: pallets beside the dumpster", 0.0,
                                point=point.round(3).tolist(), heading_deg=_heading(side), stack=stack)
                    break
    # Validate like an inventory feature, which also fills each type's defaults.
    return [_feature(f, tile)[0] for f in features if all(abs(c) <= half for c in f["point"])]


def build_inventory(
    path: Path,
    tile: Tile,
    out: Path,
    buildings=(),
    *,
    inventory: Inventory | None = None,
    photo: np.ndarray | None = None,
) -> dict:
    """Write validated geometry and image artifacts, and return the stage description.

    `photo` is the tile's imagery in linear light, (3, n, n) north-up; with it, paved surfaces carry a per-vertex tint.
    """
    inventory = inventory if inventory is not None else load_inventory(path, tile)
    features, source, priors = inventory.features, inventory.source, list(inventory.priors)
    features = [f for f in features if f["type"] != "parking_area"]  # observation windows are not geometry
    features, claimed = architecture.claim_bleachers(features, buildings)
    if claimed:
        priors.append(
            f"Reviewed building seating owns bleachers with matching row counts and at least {architecture.GRANDSTAND_CLAIM_SHARE:g} plan overlap"
        )
    meshes = []
    exclusions = []
    field_records = {f["surface_id"]: f for f in inventory.fields}
    hard_surfaces = shapely.union_all(
        [
            Polygon(f["ring"])
            for f in features
            if f["type"] == "surface" and f["material"] not in ("turf", "athletic_turf", "natural_grass")
        ]
        + [
            LineString(f["points"]).buffer(f["width_m"] / 2, cap_style="flat", join_style="mitre")
            for f in features
            if f["type"] == "line" and f["material"] == "concrete"
        ]
    )
    field_polygons = [
        (record, Polygon(next(f for f in features if f["id"] == ident)["ring"]).difference(hard_surfaces))
        for ident, record in field_records.items()
    ]
    visible_fields = {record["surface_id"]: polygon for record, polygon in field_polygons}
    generated_images = {}
    if features:
        priors.append("24-sided large tubes and 8-sided small rods; no point lights or ball geometry")
        priors.append(
            f"Rigid prop footings extend {FOOTING_SINK_M} m below their anchor; bleacher supports {BLEACHER_SINK_M} m"
        )
    for f in features:
        first_mesh = len(meshes)
        kind = f["type"]
        record = field_records.get(f["id"])
        marking = marking_polygon(f)
        if field_polygons and marking is not None:
            remaining = marking
            for field_record, polygon in field_polygons:
                inside = remaining.intersection(polygon)
                if inside.is_empty:
                    continue
                remaining = remaining.difference(polygon)
                if field_record["effective_surface"] == "natural_grass":
                    if kind == "decal":
                        _planar(inside, "grass_paint_decal", 0.027, meshes, tile)
                        for mesh in meshes[first_mesh:]:
                            mesh.update(image=f["image"], bounds_m=f["bounds_m"])
                    else:
                        _planar(inside, "grass_" + f["material"], 0.027, meshes, tile)
            if kind == "line":
                _planar(remaining, f["material"], LINES[f["material"]], meshes, tile)
            elif not remaining.is_empty:
                _planar(remaining, "paint_decal", DECAL_OFFSET_M, meshes, tile)
                for mesh in meshes[first_mesh:]:
                    mesh.update(image=f["image"], bounds_m=f["bounds_m"])
        elif kind == "decal":
            _planar(box(*f["bounds_m"]), "paint_decal", DECAL_OFFSET_M, meshes, tile)
            for mesh in meshes[first_mesh:]:
                mesh.update(image=f["image"], bounds_m=f["bounds_m"])
            priors.append(f"{f['id']}: registered RGBA paint terrain offset {DECAL_OFFSET_M} m")
        elif kind == "surface":
            material = record["effective_surface"] if record else f["material"]
            if material not in ("turf", "natural_grass"):
                exclusions.append(Polygon(f["ring"]))
            if material == "natural_grass":
                priors.append(f"{f['id']}: existing Landscape grass; no surface overlay")
            else:
                priors.append(f"{f['id']}: {material} terrain offset {SURFACES[material]} m")
            # Natural fields use the existing Landscape grass material and its blade population.
            if material != "natural_grass":
                _planar(visible_fields.get(f["id"], Polygon(f["ring"])), material, SURFACES[material], meshes, tile)
            if material == "athletic_turf":
                name, data, bounds = colour_atlas(f, features, inventory.images)
                generated_images[name] = data
                for mesh in meshes[first_mesh:]:
                    mesh.update(
                        image=name,
                        bounds_m=bounds,
                        heading_deg=record["heading_deg"],
                        stripe_width_m=record["stripe_width_m"],
                    )
        elif kind == "line":
            if f["material"] == "concrete":
                exclusions.append(
                    LineString(f["points"]).buffer(f["width_m"] / 2, cap_style="flat", join_style="mitre")
                )
            priors.append(f"{f['id']}: {f['material']} terrain offset {LINES[f['material']]} m; flat caps, mitre joins")
            _planar(
                LineString(f["points"]).buffer(f["width_m"] / 2, cap_style="flat", join_style="mitre"),
                f["material"],
                LINES[f["material"]],
                meshes,
                tile,
            )
        elif kind == "curb":
            priors.append(f"{f['id']}: curb sunk .05 m below terrain; square sections")
            _curb(f, meshes)
        elif kind == "fence":
            _fence(f, meshes, priors)
        else:
            _prop(f, meshes, priors)
        if f.get("origin", "evidence") != "evidence":
            for mesh in meshes[first_mesh:]:
                mesh["origin"] = f["origin"]
        half = tile.size_m / 2
        if any(
            abs(v[0]) > half + 1e-9 or abs(v[1]) > half + 1e-9 for mesh in meshes[first_mesh:] for v in mesh["vertices"]
        ):
            raise SiteError(f"feature {f['id']}: generated geometry outside tile")
    meshes = _bounded(meshes)
    tint = _tint(meshes, photo, tile) if photo is not None else {}
    if tint:
        priors.append(
            f"{', '.join(tint)}: per-vertex tint is visible paving over its material median, clamped to {TINT_RANGE}; masked vertices keep the base finish"
        )
    counts = dict(sorted(Counter(f["type"] for f in features).items()))
    origins = {origin: dict(sorted(Counter(f["type"] for f in features if f.get("origin", "evidence") == origin).items()))
               for origin in ORIGINS}
    payload = {
        "schema_version": 1,
        "feature_count": len(features),
        "counts": counts,
        "meshes": meshes,
        "evidence": [{"id": f["id"], "evidence": f["evidence"], "confidence": f["confidence"],
                      "origin": f.get("origin", "evidence")}
                     for f in features],
        "origins": origins,
        "fields": inventory.fields,
        "claimed_bleachers": claimed,
        "photo_tint": tint,
    }
    out.mkdir(parents=True, exist_ok=True)
    if (out / "streetscape.json").resolve() == Path(path).resolve():
        raise SiteError("streetscape: the inventory would be overwritten by the build output; use another --out")
    used_images = {mesh["image"] for mesh in meshes if "image" in mesh}
    output_images = {name: data for name, data in (inventory.images | generated_images).items() if name in used_images}
    for name, data in output_images.items():
        (out / name).write_bytes(data)
    (out / "streetscape.json").write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False) + "\n")
    # Landscape images run [east, north], both increasing; rasterize writes [north descending, east].
    pixels = GRASS_MASK_PIXELS
    half = tile.size_m / 2
    blocked = (
        rasterize(
            [(polygon, 1) for polygon in exclusions],
            out_shape=(pixels, pixels),
            transform=from_origin(-half, half, tile.size_m / pixels, tile.size_m / pixels),
            all_touched=True,
            dtype="uint8",
        )
        if exclusions
        else np.zeros((pixels, pixels), dtype=np.uint8)
    )
    Image.fromarray((255 * (1 - blocked[::-1].T)).astype(np.uint8)).save(out / "streetscape_grass.png")
    return {
        "file": "streetscape.json",
        "grass_mask": "streetscape_grass.png",
        "files": ["streetscape.json", "streetscape_grass.png", *sorted(output_images)],
        "feature_count": len(features),
        "triangle_count": sum(len(m["triangles"]) for m in meshes),
        "counts": counts,
        "origins": origins,
        "source": source,
        "fields": inventory.fields,
        "settings": SETTINGS,
        "priors": priors,
        "claimed_bleachers": claimed,
        "photo_tint": tint,
    }
