"""Static distant massing from wide footprints and observed canopy support.

All heights are baked against the exported context Landscape. Priors describe shape
and missing attributes; they never invent canopy support or primary ownership.
"""
from __future__ import annotations

import json
import math
from collections import Counter
from pathlib import Path

import numpy as np
import rasterio
import shapely
from PIL import Image
from rasterio.enums import Resampling
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import reproject
from scipy import ndimage
from shapely.geometry import Point, Polygon

from . import buildings, frame, surface
from .acquire import sha256_file
from .site import Tile

SETTINGS = {
    "version": 8,
    "boundary_tolerance_m": frame.BOUNDARY_TOLERANCE_M,
    "canopy_cell_m": 32.0,
    "support_cell_m": 8.0,
    "colour_cell_m": 2.0,
    "batch_m": 252.0,
    "max_batch_triangles": 20000,
    "max_triangles": 1500000,
    "max_batches": 1024,
    "max_raster_side": 4096,
    "wall_step_m": 4.0,
    "wall_merge_epsilon_m": 0.001,
    "bury_m": 0.5,
    "height_prior_m": 6.0,
    "floor_m": buildings.FLOOR_M,
    "footprint_settings": buildings.SETTINGS,
    "wall_albedo_prior": 0.25,  # only where the context imagery does not cover a footprint
    "canopy_albedo_prior": [0.08, 0.16, 0.06],
    "canopy_colour": "use the fitted vegetation reflectance curve when available",
    "canopy_shape": "continuous crown tops over support cells; exposed shoulders at two thirds of the adjacent mean height (shape prior)",
    "canopy_height": "conservative (minimum) CHM per support cell",
    "canopy_base": "a skirt on exposed edges meets the terrain at terrain triangle boundaries",
}


def _inventory(description, out):
    return json.loads((out / description["file"]).read_text()) if description else {}


def _primary_exclusions(site, primary_buildings, primary_trees, out):
    east, north = site.tile.centre
    polygons = [shapely.box(*site.tile.bounds())]
    for record in _inventory(primary_buildings, out).get("buildings", []):
        rings = [[(x + east, y + north) for x, y in ring] for ring in record["rings"]]
        polygons.append(shapely.make_valid(Polygon(rings[0], rings[1:])))
    primary = shapely.union_all(polygons)
    trees = _inventory(primary_trees, out)
    crowns = []
    for row in trees.get("trees", []):
        tree = dict(zip(trees["columns"], row, strict=True))
        crowns.append(Point(east + tree["east_m"], north + tree["north_m"]).buffer(tree["crown_radius_m"]))
    return primary, shapely.union_all([primary, *crowns])


def _grid(site, cell_m):
    size = math.ceil(site.context_size_m / cell_m)
    if size > SETTINGS["max_raster_side"]:
        raise ValueError("context geometry raster exceeds max_raster_side")
    east, north = site.tile.centre
    return size, from_origin(east - site.context_size_m / 2, north + site.context_size_m / 2, cell_m, cell_m)


def _photo(site, sources):
    source = sources.get("context_imagery")
    if not source:
        return None, None, {"status": "absent", "fallback": "labelled albedo priors"}
    size, transform = _grid(site, SETTINGS["colour_cell_m"])
    photo = np.full((3, size, size), np.nan, np.float32)
    with rasterio.open(source["path"]) as src:
        named_bands = dict(site.imagery.bands or ())
        bands = ([named_bands[name] for name in ("red", "green", "blue")] if named_bands
                 else ([1, 2, 3] if src.count >= 3 else [1]))
        if len(bands) == 1:
            bands *= 3
        if len(bands) != 3:
            raise ValueError("context geometry imagery needs RGB or greyscale bands")
        for band, target in zip(bands, photo, strict=True):
            reproject(rasterio.band(src, band), target, dst_transform=transform, dst_crs=site.crs,
                      dst_nodata=np.nan, resampling=Resampling.average)
    valid = np.isfinite(photo).all(axis=0)
    return photo, transform, {"status": "present" if valid.any() else "invalid",
                              "sha256": source["sha256"], "valid_fraction": float(valid.mean())}


def _photo_colour(polygon, photo, transform, classes, prior, what, curve=None):
    if photo is not None:
        west, south, east, north = polygon.bounds
        col0 = max(0, math.floor((west - transform.c) / transform.a))
        col1 = min(photo.shape[2], math.ceil((east - transform.c) / transform.a))
        row0 = max(0, math.floor((transform.f - north) / -transform.e))
        row1 = min(photo.shape[1], math.ceil((transform.f - south) / -transform.e))
        if row1 > row0 and col1 > col0:
            local = photo[:, row0:row1, col0:col1]
            mask = rasterize([(polygon, 1)], out_shape=local.shape[1:],
                             transform=transform * rasterio.Affine.translation(col0, row0)).astype(bool)
            mask &= np.isfinite(local).all(axis=0)
            if mask.any():
                encoded = np.median(local[:, mask], axis=1)
                rgb = buildings.roof_albedo(encoded, curve, classes.get("albedo", {}).get("scale", 1.0))
                return np.clip(rgb, 0, 1).tolist(), f"source: context imagery over {what}"
    return prior, f"prior: no usable context imagery over {what}"


class _Meshes:
    def __init__(self):
        self.meshes = []
        self.active = {}
        self.total = 0

    def add(self, kind, vertices, triangles, colour):
        vertices = np.asarray(vertices, dtype=float)
        for triangle in triangles:
            corners = vertices[triangle]
            key = (kind, *np.floor(corners[:, :2].mean(axis=0) / SETTINGS["batch_m"]).astype(int))
            mesh, indices = self.active.get(key, (None, None))
            if mesh is None or len(mesh["triangles"]) == SETTINGS["max_batch_triangles"]:
                if len(self.meshes) >= SETTINGS["max_batches"]:
                    raise ValueError("context geometry exceeds batch cap")
                origin = [float(key[1] * SETTINGS["batch_m"]), float(key[2] * SETTINGS["batch_m"]), 0.0]
                mesh = {"kind": kind, "origin_enu_m": origin, "vertices": [], "triangles": [], "colours": []}
                indices = {}
                self.meshes.append(mesh)
                self.active[key] = mesh, indices
            if self.total >= SETTINGS["max_triangles"]:
                raise ValueError("context geometry exceeds triangle cap")
            local = []
            for point in corners:
                coord = tuple(point - mesh["origin_enu_m"])
                if coord not in indices:
                    indices[coord] = len(mesh["vertices"])
                    mesh["vertices"].append(list(coord))
                local.append(indices[coord])
            mesh["triangles"].append(local)
            mesh["colours"].append(colour)
            self.total += 1


class _Ground:
    def __init__(self, context, out):
        self.context = context
        with Image.open(out / context["heightmap"]) as image:
            self.heights = np.asarray(image)
        frame.sample_heightmap(self.heights, context, np.empty((0, 2)))
        self.probes = {}

    def sample(self, points):
        points = np.asarray(points, dtype=float).reshape(-1, 2)
        heights = frame.sample_heightmap(self.heights, self.context, points)
        half = self.context["size_m"] / 2
        points = np.clip(points, -half, half)
        for point, height in zip(points, heights, strict=True):
            key = tuple(np.minimum(7, np.floor((point + half) / (2 * half) * 8)).astype(int))
            self.probes.setdefault(key, [*point.tolist(), float(height)])
        return heights


def _wall_ring(ring, context, *, closed=True):
    """Split ground-contact edges at terrain triangles and the wall length limit."""
    spacing = np.asarray(context["scale"][:2][::-1]) / 100
    low = np.asarray(context["location_cm"][:2][::-1]) / 100
    points = []
    for first, last in zip(ring, [*ring[1:], ring[0]] if closed else ring[1:]):
        first, last = np.asarray(first), np.asarray(last)
        a, b = (first - low) / spacing, (last - low) / spacing
        cuts = {0.0}
        steps = math.ceil(np.linalg.norm(last - first) / SETTINGS["wall_step_m"])
        cuts.update(i / steps for i in range(1, steps))
        for start, stop in zip([*a, a[1] - a[0]], [*b, b[1] - b[0]], strict=True):
            if start != stop:
                for line in range(math.floor(min(start, stop)) + 1, math.ceil(max(start, stop))):
                    t = (line - start) / (stop - start)
                    if 0 < t < 1:
                        cuts.add(t)
        for t in sorted(cuts):
            point = first + t * (last - first)
            if not points or np.linalg.norm(point - points[-1]) > SETTINGS["wall_merge_epsilon_m"]:
                points.append(point.tolist())
    if not closed:
        if np.linalg.norm(np.asarray(points[-1]) - ring[-1]) <= SETTINGS["wall_merge_epsilon_m"]:
            points.pop()
        points.append(ring[-1])
    elif len(points) > 1 and np.linalg.norm(np.asarray(points[-1]) - points[0]) <= SETTINGS["wall_merge_epsilon_m"]:
        points.pop()
    return points


def _building(polygon, height, centre, ground, meshes, colour):
    rings, triangles = buildings.triangulate(polygon)
    relative = [[[x - centre[0], y - centre[1]] for x, y in ring] for ring in rings]
    walls = [_wall_ring(ring, ground.context) for ring in relative]
    wall_heights = [ground.sample(ring) for ring in walls]
    maximum = max(float(h.max()) for h in wall_heights)
    # A terrain peak can lie wholly inside the roof, away from every wall.
    spacing = ground.context["scale"][0] / 100
    half = ground.context["size_m"] / 2
    west, south, east, north = polygon.bounds
    es = np.arange(math.ceil((west - centre[0] + half) / spacing),
                   math.floor((east - centre[0] + half) / spacing) + 1) * spacing - half
    ns = np.arange(math.ceil((south - centre[1] + half) / spacing),
                   math.floor((north - centre[1] + half) / spacing) + 1) * spacing - half
    if es.size and ns.size:
        e, n = np.meshgrid(es, ns)
        points = np.column_stack((e.ravel(), n.ravel()))
        inside = shapely.intersects_xy(polygon, points[:, 0] + centre[0], points[:, 1] + centre[1])
        if inside.any():
            maximum = max(maximum, float(ground.sample(points[inside]).max()))
    top = maximum + height
    vertices = [[x, y, top] for ring in relative for x, y in ring]
    roof_triangles = []
    for a, b, c in triangles:
        if np.cross(np.asarray(vertices[b]) - vertices[a], np.asarray(vertices[c]) - vertices[a])[2] < 0:
            b, c = c, b
        roof_triangles.append([a, b, c])
    meshes.add("building", vertices, roof_triangles, colour)
    for ring, heights in zip(walls, wall_heights, strict=True):
        vertices, triangles = [], []
        for i, point in enumerate(ring):
            vertices.extend([[*point, float(heights[i]) - SETTINGS["bury_m"]], [*point, top]])
        for i in range(len(ring)):
            a, b = 2 * i, 2 * ((i + 1) % len(ring))
            triangles.extend([[a, b, b + 1], [a, b + 1, a + 1]])
        meshes.add("building", vertices, triangles, colour)


def _canopy_support(site, sources, exclusion, cutoff):
    source = sources.get("context_canopy_height")
    if not source:
        return None, None, None, {"status": "absent"}
    if cutoff is None or not math.isfinite(cutoff) or cutoff < 0:
        raise ValueError("context canopy source requires a finite nonnegative cutoff_m")
    size, transform = _grid(site, SETTINGS["support_cell_m"])
    heights = np.full((size, size), np.nan, np.float32)
    coverage = np.zeros((size, size), np.float32)
    with rasterio.open(source["path"]) as src:
        data = src.read(1, masked=True).astype(np.float32).filled(np.nan)
        valid = np.isfinite(data) & (data >= 0)
        reproject(np.where(valid, data, np.nan), heights, src_transform=src.transform, src_crs=src.crs,
                  src_nodata=np.nan, dst_transform=transform, dst_crs=site.crs,
                  dst_nodata=np.nan, resampling=Resampling.min)
        # Zero padding makes partly outside source cells ineligible too.
        reproject(np.pad(valid.astype(np.float32), 1), coverage,
                  src_transform=src.transform * rasterio.Affine.translation(-1, -1), src_crs=src.crs,
                  dst_transform=transform, dst_crs=site.crs, resampling=Resampling.min)
    observed = np.isfinite(heights) & (coverage >= 1)
    support = observed & (heights > cutoff)
    before = int(support.sum())
    excluded = rasterize([(exclusion, 1)], out_shape=support.shape, transform=transform, all_touched=True).astype(bool)
    # GDAL's edge convention can leave cells touching the primary square eligible.
    west, south, east, north = site.tile.bounds()
    left = transform.c + np.arange(size) * transform.a
    top = transform.f + np.arange(size) * transform.e
    columns = (left <= east) & (left + transform.a >= west)
    rows = (top >= south) & (top + transform.e <= north)
    excluded |= rows[:, None] & columns[None, :]
    support &= ~excluded
    # The last coarse cell may extend past a context size that is not a multiple of 8 m.
    if size * SETTINGS["support_cell_m"] > site.context_size_m:
        support[-1, :] = False
        support[:, -1] = False
    report = {"status": "present" if support.any() else ("empty" if observed.any() else "invalid"),
              "sha256": source["sha256"], "cutoff_m": cutoff,
              "valid_fraction": float(observed.mean()), "above_cutoff_cells": before,
              "excluded_cells": before - int(support.sum()),
              "eligible_support_area_m2": int(support.sum()) * SETTINGS["support_cell_m"] ** 2,
              "support_from": "minimum CHM in fully valid cells; no interpolation across gaps",
              "height_from": SETTINGS["canopy_height"], "clusters": []}
    return support, heights, transform, report


def _corner_rise(support, heights):
    """Keep even an isolated crown broad at the shoulder, instead of tapering its entire height to a point."""
    padded = np.pad(np.where(support, heights, np.nan), 1, constant_values=np.nan)
    around = np.stack([padded[:-1, :-1], padded[:-1, 1:], padded[1:, :-1], padded[1:, 1:]])
    count = np.isfinite(around).sum(axis=0)
    return np.nansum(around, axis=0) / np.maximum(count, 1) * np.where(count == 4, 1.0, 2 / 3)


def _canopy_surface(rows, cols, support, heights, rise, transform, centre, ground, meshes, colour):
    """One fan per support cell: the centre at the cell's own height, the ring bilinear between corner heights.

    Adjacent cells share corners, so a forest is one continuous canopy that follows the measured heights at the
    support resolution, instead of a dome per cell block.
    """
    for r, c in zip(rows, cols, strict=True):
        west, north = transform * (c, r)
        size = transform.a
        ring = [(west, north), (west, north + transform.e), (west + size, north + transform.e), (west + size, north)]
        corner = rise[r:r + 2, c:c + 2]
        ring = np.asarray(ring) - centre
        lift = corner[[0, 1, 1, 0], [0, 0, 1, 1]]
        middle = np.array([west + size / 2, north + transform.e / 2]) - centre
        xy = np.vstack([ring, middle])
        z = ground.sample(xy) + np.append(lift, float(heights[r, c]))
        n = len(ring)
        meshes.add("canopy", np.column_stack((xy, z)), [[i, (i + 1) % n, n] for i in range(n)], colour)
        for i, (dr, dc) in enumerate(((0, -1), (1, 0), (0, 1), (-1, 0))):
            rr, cc = r + dr, c + dc
            if 0 <= rr < support.shape[0] and 0 <= cc < support.shape[1] and support[rr, cc]:
                continue
            j = (i + 1) % n
            # Subdivide only the skirt's bottom, where it follows the landscape diagonals. Its upper edge
            # shares the roof's two vertices; there are no T-junctions at the shoulder.
            base = _wall_ring([ring[i].tolist(), ring[j].tolist()], ground.context, closed=False)
            bottom = np.column_stack((base, ground.sample(base) - SETTINGS["bury_m"]))
            vertices = np.vstack(([*ring[i], z[i]], [*ring[j], z[j]], bottom))
            triangles = [[1, 0, 2], *[[1, k, k + 1] for k in range(2, len(vertices) - 1)]]
            meshes.add("canopy", vertices, triangles, colour)


def validate(payload):
    """Validate the exact wire geometry before publishing it to the native importer."""
    bounds = np.asarray(payload["bounds_enu_m"], dtype=float)
    if payload["schema_version"] != 1 or payload["frame"] != "east_north_up_m":
        raise ValueError("unsupported context geometry schema or frame")
    if bounds.shape != (4,) or not np.isfinite(bounds).all() or np.any(bounds[2:] <= bounds[:2]):
        raise ValueError("invalid context geometry bounds")
    if not math.isfinite(payload["primary_half_m"]) or payload["primary_half_m"] <= 0:
        raise ValueError("invalid primary bounds")
    digest = payload["context_heightmap_sha256"]
    if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("invalid context heightmap hash")
    if len(payload["meshes"]) > SETTINGS["max_batches"]:
        raise ValueError("context geometry exceeds batch cap")
    total = 0
    for mesh in payload["meshes"]:
        origin = np.asarray(mesh["origin_enu_m"], dtype=float)
        vertices = np.asarray(mesh["vertices"], dtype=float)
        triangles = np.asarray(mesh["triangles"])
        colours = np.asarray(mesh["colours"], dtype=float)
        if (mesh["kind"] not in ("building", "canopy") or origin.shape != (3,)
            or vertices.ndim != 2 or vertices.shape[1] != 3 or not len(vertices)
            or len(vertices) > SETTINGS["max_batch_triangles"] * 3
            or triangles.ndim != 2 or triangles.shape[1] != 3 or not len(triangles)
            or not np.issubdtype(triangles.dtype, np.integer)
            or colours.shape != (len(triangles), 3)
            or not all(np.isfinite(x).all() for x in (origin, vertices, colours))
            or np.any(colours < 0) or np.any(colours > 1)
            or np.any(triangles < 0) or np.any(triangles >= len(vertices))):
            raise ValueError("malformed context mesh")
        absolute = vertices + origin
        if (np.any(absolute[:, :2] < bounds[:2] - frame.BOUNDARY_TOLERANCE_M)
            or np.any(absolute[:, :2] > bounds[2:] + frame.BOUNDARY_TOLERANCE_M)):
            raise ValueError("context mesh outside bounds")
        corners = vertices[triangles]
        if np.any(np.linalg.norm(np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]), axis=1) <= 1e-10):
            raise ValueError("degenerate context triangle")
        native = (corners * 100).astype(np.float32)
        cross = np.cross(native[:, 1] - native[:, 0], native[:, 2] - native[:, 0])
        squared = (cross * cross).sum(axis=1)
        if not np.isfinite(squared).all() or np.any(squared <= 1e-12):
            raise ValueError("degenerate context triangle in native mesh precision")
        total += len(triangles)
        if len(triangles) > SETTINGS["max_batch_triangles"] or total > SETTINGS["max_triangles"]:
            raise ValueError("context geometry exceeds triangle cap")
    if payload["counts"]["batches"] != len(payload["meshes"]) or payload["counts"]["triangles"] != total:
        raise ValueError("context geometry count mismatch")
    probes = np.asarray(payload["ground_probes"], dtype=float).reshape(-1, 3)
    if len(probes) > 64 or not np.isfinite(probes).all():
        raise ValueError("invalid context ground probes")
    if np.any(probes[:, :2] < bounds[:2]) or np.any(probes[:, :2] > bounds[2:]):
        raise ValueError("ground probe outside context")
    if np.any(np.all(np.abs(probes[:, :2]) <= payload["primary_half_m"], axis=1)):
        raise ValueError("ground probe intersects closed primary bounds")


def build(site, sources, context, primary_buildings, primary_trees, classes, out: Path, cutoff_m=None) -> dict:
    centre = np.asarray(site.tile.centre)
    half = site.context_size_m / 2
    tile = Tile(centre[0] - half, centre[1] - half, context["scale"][0] / 100, context["vertices"] - 1)
    primary, crown_exclusion = _primary_exclusions(site, primary_buildings, primary_trees, out)
    ground, meshes = _Ground(context, out), _Meshes()
    photo, photo_transform, photo_report = _photo(site, sources)
    source = sources.get("buildings")
    footprints = buildings.load_footprints(Path(source["path"]), site.crs, tile) if source else []
    report = {"status": "present" if footprints else ("empty" if source else "absent"),
              "sha256": source["sha256"] if source else None, "requested": len(footprints),
              "duplicates": 0, "primary_crossing": 0, "omitted_crossing_area_m2": 0.0,
              "outer_boundary_parts": 0, "records": []}
    height_from, colours_from, seen = Counter(), Counter(), set()
    roof_curve = classes.get("albedo", {}).get("curves", {}).get(surface.PAVED)
    outer = shapely.box(*tile.bounds()).boundary
    for item in footprints:
        polygon, tags = item["polygon"], item["tags"]
        key = shapely.normalize(polygon).wkb
        if key in seen:
            report["duplicates"] += 1
            continue
        seen.add(key)
        if polygon.intersects(primary):
            report["primary_crossing"] += 1
            report["omitted_crossing_area_m2"] += polygon.difference(primary).area
            continue
        report["outer_boundary_parts"] += int(polygon.intersects(outer))
        if buildings._positive(tags.get("height_m")):
            height, provenance = float(tags["height_m"]), "source: height_m tag"
        elif buildings._positive(tags.get("num_floors")):
            height, provenance = float(tags["num_floors"]) * SETTINGS["floor_m"], "prior: num_floors times floor_m"
        else:
            height = SETTINGS["height_prior_m"]
            provenance = f"prior: explicit {height:g} m height"
        if not math.isfinite(height):
            raise ValueError("nonfinite context building height")
        # Roof and walls take the photo's colour over the roof, as albedo by the same paved curve as the primary's
        # roofs: a flat grey prior, or the photo's raw sunlit brightness, reads as white boxes at a distance.
        colour, colour_from = _photo_colour(polygon, photo, photo_transform, classes,
                                            [SETTINGS["wall_albedo_prior"]] * 3, "the footprint", roof_curve)
        _building(polygon, height, centre, ground, meshes, colour)
        colours_from[colour_from] += 1
        height_from[provenance] += 1
        report["records"].append({"id": tags.get("id"), "area_m2": polygon.area, "height_m": height,
                                  "height_from": provenance})
    report["eligible"] = report["placed"] = len(report["records"])
    report["height_from"] = dict(height_from)
    report["colour_from"] = dict(colours_from)
    all_footprints = shapely.union_all([item["polygon"] for item in footprints])
    exclusion = shapely.union_all([crown_exclusion, all_footprints])
    support, heights, transform, canopy = _canopy_support(site, sources, exclusion, cutoff_m)
    if support is not None:
        block = round(SETTINGS["canopy_cell_m"] / SETTINGS["support_cell_m"])
        rise = _corner_rise(support, heights)
        vegetation_curve = classes.get("albedo", {}).get("curves", {}).get(surface.GRASS)
        represented = 0.0
        # Colour and the report stay per block of cells; the surface itself is continuous across blocks.
        for row in range(0, support.shape[0], block):
            for col in range(0, support.shape[1], block):
                window = support[row:row + block, col:col + block]
                labels, count = ndimage.label(window)
                for label in range(1, count + 1):
                    rs, cs = np.where(labels == label)
                    rs, cs = rs + row, cs + col
                    cells = []
                    for r, c in zip(rs, cs, strict=True):
                        west, north = transform * (c, r)
                        cells.append(shapely.box(west, north + transform.e, west + transform.a, north))
                    polygon = shapely.union_all(cells)
                    height = float(np.median(heights[rs, cs]))
                    colour, provenance = _photo_colour(polygon, photo, photo_transform, classes,
                                                       SETTINGS["canopy_albedo_prior"], "support", vegetation_curve)
                    _canopy_surface(rs, cs, support, heights, rise, transform, centre, ground, meshes, colour)
                    represented += polygon.area
                    canopy["clusters"].append({"cell": [row // block, col // block], "shape": "canopy-surface",
                                               "support_area_m2": polygon.area, "represented_area_m2": polygon.area,
                                               "height_m": height, "colour_from": provenance})
        canopy["represented_area_m2"] = represented
        canopy["omitted_support_area_m2"] = canopy["eligible_support_area_m2"] - represented
    counts = {"buildings": len(report["records"]), "canopy_clusters": len(canopy.get("clusters", [])),
              "batches": len(meshes.meshes), "triangles": meshes.total}
    payload = {"schema_version": 1, "frame": "east_north_up_m",
               "context_heightmap_sha256": sha256_file(out / context["heightmap"]),
               "bounds_enu_m": [-half, -half, half, half], "primary_half_m": site.tile.size_m / 2,
               "counts": counts, "sources": {"buildings": report, "canopy": canopy, "imagery": photo_report},
               "settings": SETTINGS, "ground_probes": [ground.probes[key] for key in sorted(ground.probes)],
               "meshes": meshes.meshes}
    validate(payload)
    (out / "context_geometry.json").write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False))
    return {"files": ["context_geometry.json"], "file": "context_geometry.json", "schema_version": 1, "counts": counts}
