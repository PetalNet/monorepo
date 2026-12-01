"""Preflight local survey inputs without processing imagery or fetching build sources."""

from __future__ import annotations

import json
import math
from contextlib import ExitStack
from datetime import date
from pathlib import Path
from statistics import fmean

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.errors import CRSError, RasterioError
from rasterio.io import DatasetReader

from .site import SiteError, load_site

METRE_UNITS = ("m", "metre", "meter", "metres", "meters")


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _local_file(path: Path, label: str) -> None:
    try:
        if path.is_file():
            with path.open("rb") as stream:
                if stream.read(1):
                    return
    except OSError:
        pass
    raise SiteError(f"{label}: expected a readable, nonempty local file")


def _open_raster(stack: ExitStack, path: Path, label: str, crs: CRS, *, photo: bool = False) -> DatasetReader:
    _local_file(path, label)
    try:
        raster = stack.enter_context(rasterio.open(path))
    except (RasterioError, OSError) as error:
        raise SiteError(f"{label}: cannot open raster") from error
    if raster.crs != crs:
        raise SiteError(f"{label}: raster CRS must match the site's projected metre CRS")
    transform = raster.transform
    if (not all(map(math.isfinite, (*transform, *raster.bounds))) or transform.b or transform.d
            or transform.a <= 0 or transform.e >= 0 or not raster.width or not raster.height):
        raise SiteError(f"{label}: expected a nonempty north-up raster with a finite geotransform")
    if photo:
        if raster.dtypes[:4] != ("uint8",) * 4:
            raise SiteError(f"{label}: expected uint8 red, green, blue and coverage in bands 1–4")
    else:
        if raster.count != 1 or raster.dtypes[0].startswith("complex"):
            raise SiteError(f"{label}: expected one real-valued elevation band")
        unit = raster.units[0]
        if unit and unit.strip().lower() not in METRE_UNITS:
            raise SiteError(f"{label}: elevation band units contradict the declared metre heights")
        if raster.scales[0] != 1 or raster.offsets[0] != 0:
            raise SiteError(f"{label}: convert scaled or offset elevations to raw metre heights first")
    return raster


def _checkpoint_report(
    path: Path, terrain: DatasetReader, crs: CRS, datum: str,
    extent: tuple[float, float, float, float], survey_attribution: str,
) -> dict:
    _local_file(path, "check-points")
    try:
        evidence = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise SiteError("check-points: cannot read JSON") from error
    if not isinstance(evidence, dict):
        raise SiteError("check-points: expected a JSON object")
    if evidence.get("used_for_fit") is not False:
        raise SiteError("check-points: attest that these points were not used for fitting or alignment (used_for_fit: false)")
    source, method = evidence.get("source"), evidence.get("method")
    if not _text(source) or not _text(method) or source.strip().casefold() == survey_attribution.strip().casefold():
        raise SiteError("check-points: identify a separate reference source and its measurement method")
    try:
        reference_crs = CRS.from_user_input(evidence.get("crs"))
    except (CRSError, TypeError, ValueError) as error:
        raise SiteError("check-points: expected a valid reference CRS") from error
    if (reference_crs != crs or evidence.get("vertical_datum") != datum
            or evidence.get("height_unit") != "m"):
        raise SiteError("check-points: CRS, vertical datum and metre units must match the survey")
    points = evidence.get("points")
    if not isinstance(points, list) or len(points) < 2:
        raise SiteError("check-points: provide at least two points")

    west, south, east, north = extent
    ids, cells, residuals = set(), set(), []
    for index, point in enumerate(points, 1):
        label = f"check-points: point {index}"
        if not isinstance(point, dict):
            raise SiteError(f"{label}: expected an object")
        name = point.get("id")
        if not _text(name) or name.strip() in ids:
            raise SiteError(f"{label}: expected a unique nonempty id")
        ids.add(name.strip())
        xy_z = [point.get(field) for field in ("easting", "northing", "elevation_m")]
        try:
            valid = all(type(value) in (int, float) and math.isfinite(value) for value in xy_z)
        except OverflowError:
            valid = False
        if not valid:
            raise SiteError(f"{label}: easting, northing and elevation_m must be finite numbers")
        x, y, z = xy_z
        if not (west <= x < east and south < y <= north):
            raise SiteError(f"{label}: outside the common survey extent")
        cell = terrain.index(x, y)
        if cell in cells:
            raise SiteError(f"{label}: check-points must occupy distinct terrain cells")
        cells.add(cell)
        try:
            sample = next(terrain.sample([(x, y)], masked=True))[0]
        except RasterioError as error:
            raise SiteError(f"{label}: cannot read terrain sample") from error
        if np.ma.is_masked(sample) or not math.isfinite(sample):
            raise SiteError(f"{label}: no valid terrain sample")
        residual = float(sample) - z
        if not math.isfinite(residual):
            raise SiteError(f"{label}: terrain residual is not finite")
        residuals.append(residual)
    # Scale individual terms to avoid overflowing sums and squares for finite inputs.
    largest = max(map(abs, residuals))
    return {
        "status": "holdout_residuals",
        "count": len(residuals),
        "error_sign": "terrain_minus_reference",
        "mean_error_m": largest * fmean(value / largest for value in residuals) if largest else 0.0,
        "rmse_m": largest * math.sqrt(fmean((value / largest) ** 2 for value in residuals)) if largest else 0.0,
        "max_abs_error_m": largest,
        "scope": "Nearest-cell terrain elevations only; independence is declared, not verified. Not a survey accuracy certification.",
    }


def validate_survey(site_path: Path, check_points: Path | None = None) -> dict:
    """Check survey file headers and optional holdout samples; do not infer accuracy from metadata."""
    try:
        site = load_site(site_path)
    except (KeyError, TypeError, AttributeError, OverflowError, OSError, ValueError) as error:
        if isinstance(error, SiteError):
            raise
        raise SiteError("cannot read site configuration") from error
    survey = site.survey
    if survey is None:
        raise SiteError("sources.survey is required for survey intake")
    if not _text(survey.license) or not _text(survey.attribution):
        raise SiteError("sources.survey: license and attribution identifying the survey source are required")
    try:
        acquisition_date = date.fromisoformat(survey.date)
        if acquisition_date.isoformat() != survey.date:
            raise ValueError
    except (TypeError, ValueError) as error:
        raise SiteError("sources.survey: date must be an ISO acquisition date (YYYY-MM-DD)") from error
    if survey.height_unit != "m" or not _text(survey.vertical_datum):
        raise SiteError("sources.survey: declare height_unit as 'm' and the shared surface and terrain vertical_datum")

    crs = rasterio.crs.CRS.from_string(site.crs)
    with ExitStack() as stack:
        surface = _open_raster(stack, Path(survey.location), "surface model", crs)
        terrain = _open_raster(stack, Path(survey.terrain), "terrain model", crs)
        bounds = [site.tile.bounds(), surface.bounds, terrain.bounds]
        if survey.orthophoto:
            photo = _open_raster(stack, Path(survey.orthophoto), "orthophoto", crs, photo=True)
            bounds.append(photo.bounds)
        if survey.observations:
            _local_file(Path(survey.observations), "observations")
        west, south = (max(box[i] for box in bounds) for i in (0, 1))
        east, north = (min(box[i] for box in bounds) for i in (2, 3))
        if not (west < east and south < north):
            raise SiteError("survey raster bounds and the site tile must share a positive-area intersection")
        accuracy = {"status": "not_measured", "reason": "No independent check-points supplied."}
        if check_points is not None:
            accuracy = _checkpoint_report(
                check_points, terrain, crs, survey.vertical_datum, (west, south, east, north), survey.attribution
            )
    return {
        "status": "preflight_ok",
        "validation": "raster headers and bounding boxes only; no coverage, observation identity or accuracy gate",
        "accuracy": accuracy,
    }
