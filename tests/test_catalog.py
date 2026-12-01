import json

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import LineString, box, mapping

from envgen.acquire import sha256_file
from envgen.catalog import coverage_report
from envgen.cli import main
from envgen.site import SiteError

GRID = {"crs": "EPSG:3857", "side_m": 2, "tiles": [[0, 0], [2, 0]]}


def record(path, **extra):
    return dict(
        id=path.stem,
        path=path.name,
        path_sha256=sha256_file(path),
        date="2000-01-01",
        version="fixture",
        approved=True,
        license="synthetic",
        rights_evidence="fixture terms",
        quality="untested",
        **extra,
    )


def raster(path, data):
    data = np.asarray(data, dtype="float32")
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        crs=GRID["crs"],
        transform=from_origin(0, 2, 1, 1),
        count=len(data),
        height=2,
        width=4,
        dtype=data.dtype,
        nodata=-99,
    ) as ds:
        ds.write(data)
    return path


def test_catalog_cli_reports_union_not_bbox_or_sum(tmp_path, capsys):
    band = [[0, 1, -99, -99], [1, -99, -99, -99]]
    primary = record(raster(tmp_path / "primary.tif", [band]), evidence="measured")
    fill = [[-99, 4, np.nan, 2], [3, 3, -99, 4]]
    fallback = record(raster(tmp_path / "fallback.tif", [fill]), evidence="inferred")
    rgb = record(raster(tmp_path / "image.tif", [band, fill, band]))
    survey = dict(primary, terrain=fallback["path"], terrain_sha256=fallback["path_sha256"])
    catalog = tmp_path / "sources.json"
    catalog.write_text(json.dumps({"elevation": [fallback, primary], "imagery": [rgb], "survey": [survey]}))
    grid = tmp_path / "grid.json"
    grid.write_text(json.dumps(GRID))
    assert main(["coverage", str(catalog), str(grid)]) == 0
    west, east = [c["layers"] for c in json.loads(capsys.readouterr().out)["cells"]]
    assert set(west) == {
        "imagery",
        "elevation",
        "survey",
        "footprints",
        "building_height",
        "roads",
        "land_cover",
        "tree_cover",
        "tree_height",
    }
    assert west["elevation"]["measured_area_m2"] == 3  # zero is valid
    assert west["elevation"]["inferred_area_m2"] == 1
    assert west["imagery"]["gap_area_m2"] == west["survey"]["gap_area_m2"] == 2
    assert west["imagery"]["unknown_area_m2"] == 4  # provenance not declared
    assert east["elevation"]["unknown_area_m2"] == east["elevation"]["gap_area_m2"] == 2
    assert east["tree_cover"]["gap_area_m2"] == 4
    src = east["elevation"]["sources"][1]
    assert (src["id"], src["date"], src["version"], src["rights"]["license"], src["quality"], src["intersects"]) == (
        "primary",
        "2000-01-01",
        "fixture",
        "synthetic",
        "untested",
        False,
    )


def test_features_are_not_completeness_polygons(tmp_path):
    def features(name, items):
        path = tmp_path / (name + ".geojson")
        path.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {"type": "Feature", "geometry": mapping(g), "properties": props} for g, props in items
                    ],
                }
            )
        )
        return record(path, crs=GRID["crs"], evidence="measured")

    footprints = features("buildings", [(box(0, 0, 1, 1), {"height_m": 2}), (box(1, 0, 2, 2), {})])
    road = features("roads", [(LineString([(-1, 0), (-1, 3), (3, 3), (3, 1)]), {})])
    catalog = tmp_path / "sources.json"
    catalog.write_text(json.dumps({"buildings": [footprints], "building_height": [footprints], "roads": [road]}))
    west, east = [c["layers"] for c in coverage_report(catalog, GRID)["cells"]]
    assert west["footprints"]["measured_area_m2"] == 3
    assert west["building_height"]["measured_area_m2"] == 1
    assert not east["footprints"]["sources"][0]["intersects"]
    assert not west["roads"]["sources"][0]["intersects"]
    assert east["roads"]["sources"][0]["intersects"] and east["roads"]["gap_area_m2"] == 4


def test_unapproved_or_unpinned_files_cannot_establish_coverage(tmp_path):
    catalog = tmp_path / "sources.json"
    s = record(raster(tmp_path / "height.tif", [[[1] * 4] * 2]))
    catalog.write_text(json.dumps({"tree_height": [dict(s, approved=False)]}))
    row = coverage_report(catalog, GRID)["cells"][0]["layers"]["tree_height"]
    assert row["gap_area_m2"] == 4 and row["sources"][0]["gap"] == "missing approval or rights"
    catalog.write_text(json.dumps({"tree_height": [dict(s, path_sha256="stale")]}))
    with pytest.raises(SiteError, match="hash mismatch"):
        coverage_report(catalog, GRID)


@pytest.mark.parametrize("restriction", [{"internal_only": True}, {"license_conflict": "disputed"}])
def test_restricted_sources_require_internal_build(tmp_path, restriction):
    source = record(raster(tmp_path / "cover.tif", [[[1] * 4] * 2]), evidence="inferred", **restriction)
    catalog = tmp_path / "sources.json"
    catalog.write_text(json.dumps({"land_cover": [source]}))
    public = coverage_report(catalog, GRID)["cells"][0]["layers"]["land_cover"]
    assert public["gap_area_m2"] == 4 and public["sources"][0]["gap"] == "restricted source"
    private = coverage_report(catalog, GRID, internal_build=True)
    assert private["internal_only"] and private["cells"][0]["layers"]["land_cover"]["inferred_area_m2"] == 4
