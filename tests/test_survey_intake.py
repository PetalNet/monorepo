import json
import math

import numpy as np
import pytest
import rasterio
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from envgen.cli import main
from tests.helpers import CRS, SOUTH, WEST, write_site


@pytest.fixture
def intake(tmp_path):
    # Tiny rasters inside the tile, with intentionally differing resolutions.
    for name, count, spacing in (("surface", 1, 2), ("terrain", 1, 1), ("ortho", 4, 1)):
        dtype = "uint8" if name == "ortho" else "float32"
        with rasterio.open(
            tmp_path / f"{name}.tif", "w", driver="GTiff", count=count, width=8, height=6, dtype=dtype,
            crs=CRS, transform=from_origin(WEST + 12, SOUTH + 25, spacing, spacing),
        ) as out:
            values = np.full((count, 6, 8), 100 if count == 1 else 255, dtype=dtype)
            if name == "terrain":
                values[0, 3, 3] = 104
            out.write(values)
            if count == 4:
                out.colorinterp = (ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.undefined)
    site = write_site(tmp_path)
    config = json.loads(site.read_text())
    config["sources"]["survey"] = {
        "kind": "file", "path": "surface.tif", "terrain": "terrain.tif", "orthophoto": "ortho.tif",
        "date": "2030-05-02", "attribution": "Synthetic model acquisition", "license": "test",
        "height_unit": "m", "vertical_datum": "synthetic datum",
    }
    site.write_text(json.dumps(config))
    return site


def check_points(site, **changes):
    path = site.with_name("check-points.json")
    path.write_text(json.dumps({
        "source": "Synthetic reference acquisition", "method": "synthetic levelling", "used_for_fit": False,
        "crs": CRS, "height_unit": "m", "vertical_datum": "synthetic datum",
        "points": [
            {"id": "a", "easting": WEST + 13.5, "northing": SOUTH + 23.5, "elevation_m": 96},
            {"id": "b", "easting": WEST + 15.5, "northing": SOUTH + 21.5, "elevation_m": 106},
        ],
    } | changes))
    return str(path)


def test_intake_does_not_fetch_build_inputs_or_infer_accuracy(intake, capsys):
    assert main(["survey-intake", str(intake)]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["status"] == "preflight_ok"
    assert report["accuracy"]["status"] == "not_measured"
    assert "rmse_m" not in report["accuracy"]


def test_intake_reports_only_sampled_holdout_residuals(intake, capsys):
    assert main(["survey-intake", str(intake), "--check-points", check_points(intake, crs=CRS.lower())]) == 0
    accuracy = json.loads(capsys.readouterr().out)["accuracy"]
    assert accuracy["status"] == "holdout_residuals"
    assert accuracy["count"] == 2
    assert accuracy["error_sign"] == "terrain_minus_reference"
    assert accuracy["mean_error_m"] == pytest.approx(1)
    assert accuracy["rmse_m"] == pytest.approx(math.sqrt(10))
    assert accuracy["max_abs_error_m"] == 4


@pytest.mark.parametrize(("problem", "error"), [
    ("missing", "readable, nonempty local file"),
    ("corrupt", "cannot open raster"),
    ("crs", "raster CRS must match"),
    ("units", "band units contradict"),
    ("edge", "positive-area intersection"),
    ("attribution", "attribution identifying"),
])
def test_intake_rejects_incompatible_inputs(intake, capsys, problem, error):
    terrain = intake.with_name("terrain.tif")
    if problem == "missing":
        terrain.unlink()
    elif problem == "corrupt":
        terrain.write_bytes(b"not a raster")
    elif problem == "attribution":
        config = json.loads(intake.read_text())
        del config["sources"]["survey"]["attribution"]
        intake.write_text(json.dumps(config))
    else:
        with rasterio.open(terrain, "r+") as raster:
            if problem == "crs":
                raster.crs = "EPSG:32632"
            elif problem == "units":
                raster.set_band_unit(1, "ft")
            else:
                raster.transform = from_origin(WEST + 20, SOUTH + 25, 1, 1)  # touches the photo's east edge
    assert main(["survey-intake", str(intake)]) == 1
    output = capsys.readouterr()
    assert error in output.err
    assert not output.out


@pytest.mark.parametrize(("changes", "error"), [
    ({"used_for_fit": True}, "not used for fitting"),
    ({"source": "Synthetic model acquisition"}, "separate reference source"),
    ({"vertical_datum": "different datum"}, "CRS, vertical datum and metre units must match"),
    ({"points": []}, "at least two points"),
])
def test_intake_rejects_unsupported_accuracy_evidence(intake, capsys, changes, error):
    assert main(["survey-intake", str(intake), "--check-points", check_points(intake, **changes)]) == 1
    output = capsys.readouterr()
    assert error in output.err
    assert not output.out


def test_intake_rejects_holdout_over_terrain_nodata(intake, capsys):
    with rasterio.open(intake.with_name("terrain.tif"), "r+") as raster:
        values = raster.read(1)
        values[1, 1] = -9999
        raster.nodata = -9999
        raster.write(values, 1)
    assert main(["survey-intake", str(intake), "--check-points", check_points(intake)]) == 1
    output = capsys.readouterr()
    assert "no valid terrain sample" in output.err
    assert not output.out
