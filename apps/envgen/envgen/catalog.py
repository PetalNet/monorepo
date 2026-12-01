"""Inventory approved, pinned local sources against square cells in a projected metre CRS.

The catalog maps roles to lists of quad source records. Optional `evidence` describes
the supplied values (measured, inferred, or unknown); `quality` is source metadata,
not an accuracy estimate derived from pixel spacing. GeoJSON defaults to WGS84;
use `crs` on the source for projected features. Layers describe evidence, not proof
of absence: a road centreline has length but no surveyed area around it.
"""

import json
import math
from contextlib import ExitStack
from pathlib import Path

import numpy as np
import rasterio
import shapely
from pyproj import CRS, Transformer
from rasterio.enums import ColorInterp
from rasterio.errors import WindowError
from rasterio.features import geometry_window, shapes
from shapely.geometry import GeometryCollection, box, shape

from .acquire import sha256_file
from .site import SiteError

LAYERS = (
    "imagery",
    "elevation",
    "footprints",
    "building_height",
    "tree_cover",
    "tree_height",
    "roads",
    "land_cover",
    "survey",
)
EVIDENCE = ("measured", "inferred", "unknown")


def _project(geometry, src, dst):
    if CRS.from_user_input(src) == dst:
        return geometry
    transform = Transformer.from_crs(src, dst, always_xy=True).transform
    return shapely.transform(geometry, transform, interleaved=False)


def _raster_area(ds, bands, cell, crs):
    if not ds.crs or ds.count < bands:
        raise SiteError(f"expected a georeferenced raster with {bands} data band(s)")
    region = _project(cell.segmentize(cell.length / 128), crs, ds.crs)
    try:
        window = geometry_window(ds, [region])
    except WindowError:
        return GeometryCollection()
    data = ds.read(list(range(1, bands + 1)), window=window, masked=True)
    valid = (~np.ma.getmaskarray(data) & np.isfinite(data.data)).all(axis=0)
    for values, nodata in zip(data.data, ds.nodatavals):
        if nodata is not None:
            valid &= values != nodata
    for i, color in enumerate(ds.colorinterp, 1):
        if color == ColorInterp.alpha:
            valid &= ds.read(i, window=window) > 0
    parts = (shape(g) for g, _ in shapes(valid.astype("uint8"), mask=valid, transform=ds.window_transform(window)))
    pixels = shapely.union_all([shapely.make_valid(p) for p in parts])
    return _project(pixels, ds.crs, crs).intersection(cell)


def _vector_index(path, src, crs, role):
    features = json.loads(path.read_text())["features"]
    geoms = []
    for feature in features:
        if feature["geometry"] is None:
            continue
        geom = shape(feature["geometry"])
        allowed = (
            ("LineString", "MultiLineString", "Polygon", "MultiPolygon")
            if role == "roads"
            else ("Polygon", "MultiPolygon")
        )
        if geom.geom_type not in allowed or not geom.is_valid:
            raise SiteError(
                f"{role}: expected valid line or area evidence"
                if role == "roads"
                else f"{role}: expected valid polygons"
            )
        if role in ("building_height", "tree_height"):
            height = (feature.get("properties") or {}).get("height_m")
            if type(height) not in (int, float) or not math.isfinite(height) or height <= 0:
                continue
        geoms.append(_project(geom, src, crs))
    return shapely.STRtree(geoms)


def coverage_report(catalog_path: Path, grid: dict, *, internal_build: bool = False) -> dict:
    """Return per-layer evidence for every [west, south] in grid.tiles; never fetch a source."""
    crs = CRS.from_user_input(grid["crs"])
    side = grid["side_m"]
    if not crs.is_projected or any(a.unit_conversion_factor != 1 for a in crs.axis_info[:2]):
        raise SiteError("grid needs a projected metre CRS")
    if not math.isfinite(side) or side <= 0:
        raise SiteError("side_m must be finite and positive")
    cells = []
    for x, y in grid["tiles"]:
        if not all(map(math.isfinite, (x, y))):
            raise SiteError("invalid cell origin")
        cells.append({"origin": [x, y], "layers": {layer: {"sources": []} for layer in LAYERS}})
    catalog = json.loads(catalog_path.read_text())
    areas = {}
    for role, entries in catalog.items():
        layer = {"buildings": "footprints", "canopy_height": "tree_height"}.get(role, role)
        if layer not in LAYERS and role != "lidar":
            raise SiteError(f"unknown catalog role: {role}")
        if len({s["id"] for s in entries}) != len(entries):
            raise SiteError(f"{role}: duplicate source IDs")
        for s in entries:
            rights = {
                k: s[k]
                for k in (
                    "approved",
                    "license",
                    "rights_evidence",
                    "internal_only",
                    "license_conflict",
                    "attribution",
                    "license_url",
                )
                if k in s
            }
            meta = {k: s.get(k) for k in ("id", "date", "version", "quality", "path_sha256")}
            evidence = s.get("evidence", "unknown")
            if evidence not in EVIDENCE:
                raise SiteError(f"{role}: invalid evidence class")
            reason = None
            if (
                s.get("approved") is not True
                or not s.get("rights_evidence")
                or str(s.get("license", "")).strip().lower() in ("", "unknown", "unverified", "none")
            ):
                reason = "missing approval or rights"
            elif (s.get("internal_only") or s.get("license_conflict")) and not internal_build:
                reason = "restricted source"
            elif not s.get("path"):
                reason = "not materialized locally"
            elif role == "lidar":
                reason = "raw returns do not establish an object height product"
            elif role == "survey" and not s.get("terrain"):
                reason = "missing paired terrain model"
            with ExitStack() as stack:
                rasters = []
                vectors = None
                if reason is None:
                    for key in ("path", "terrain") if role == "survey" else ("path",):
                        path = catalog_path.parent / s[key]
                        if not path.is_file():
                            reason = "missing local file"
                            break
                        if sha256_file(path) != s.get(key + "_sha256"):
                            raise SiteError(f"{role}/{s['id']}: {key} hash mismatch")
                        if path.suffix.lower() in (".json", ".geojson") and role not in (
                            "survey",
                            "imagery",
                            "elevation",
                        ):
                            vectors = _vector_index(path, s.get("crs", "EPSG:4326"), crs, layer)
                        else:
                            ds = stack.enter_context(rasterio.open(path, driver="GTiff"))
                            for file in map(Path, ds.files):
                                if file != path and sha256_file(file) != s.get("sidecar_sha256", {}).get(file.name):
                                    raise SiteError(f"{role}/{s['id']}: unpinned or changed raster sidecar")
                            rasters.append(ds)
                for index, cell in enumerate(cells):
                    x, y = cell["origin"]
                    bounds = box(x, y, x + side, y + side)
                    geom = GeometryCollection()
                    if not reason and vectors is not None:
                        hits = vectors.geometries.take(vectors.query(bounds, predicate="intersects"))
                        clips = shapely.intersection(hits, bounds)
                        # Polygon edges touching a cell do not put an object in it.
                        geom = shapely.union_all(clips[shapely.get_dimensions(clips) == shapely.get_dimensions(hits)])
                    elif not reason:
                        geom = bounds
                        for ds in rasters:
                            geom = geom.intersection(_raster_area(ds, 3 if layer == "imagery" else 1, bounds, crs))
                        if geom.area == 0:
                            geom = GeometryCollection()
                    gap = reason
                    if geom.is_empty and not gap:
                        gap = (
                            "no intersecting features; collection extent unknown"
                            if vectors is not None
                            else "no valid data in cell"
                        )
                    for target in ("building_height", "tree_height") if role == "lidar" else (layer,):
                        row = cell["layers"][target]
                        row["sources"].append(
                            dict(
                                meta,
                                role=role,
                                rights=rights,
                                evidence=evidence,
                                valid_area_m2=geom.area,
                                intersects=not geom.is_empty,
                                gap=gap,
                            )
                        )
                        areas.setdefault((index, target, evidence), []).append(geom)
    for i, cell in enumerate(cells):
        for layer, row in cell["layers"].items():
            covered = GeometryCollection()
            for label in EVIDENCE:
                area = shapely.union_all(areas.get((i, layer, label), []))
                row[label + "_area_m2"] = area.difference(covered).area
                covered = covered.union(area)
            gap = side * side - covered.area
            row["gap_area_m2"] = gap if gap > 8 * math.ulp(side * side) else 0.0
            row["unknown_area_m2"] += row["gap_area_m2"]
    return {"crs": crs.to_string(), "side_m": side, "internal_only": internal_build, "cells": cells}
