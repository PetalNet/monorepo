"""Parked vehicles leave the photo over paving; paint, unpaved ground and large tone changes stay."""

import numpy as np
import pytest
import rasterio
from PIL import Image

from envgen import build, frame, surface, vehicles
from envgen.site import Tile

from . import helpers as h

PIXEL_M = 0.5


def lot(size=200, tone=0.1):
    photo = np.full((3, size, size), tone, dtype=np.float32)
    paved = np.ones((size, size), dtype=np.float32)
    return photo, paved


def test_cars_and_their_shadows_are_filled_with_the_pavement_tone():
    photo, paved = lot()
    photo[:, 40:44, 50:59] = 0.45  # a light car, 2 x 4.5 m
    photo[:, 44:47, 50:59] = 0.02  # its shadow
    photo[:, 100:104, 120:129] = 0.015  # a dark car
    filled, mask = vehicles.remove(photo, paved, PIXEL_M)
    assert mask[42, 54] and mask[45, 54] and mask[102, 124]
    for row, col in ((42, 54), (45, 54), (102, 124)):
        assert np.allclose(filled[:, row, col], 0.1, rtol=0.05)


def test_paint_stripes_and_unpaved_ground_are_left_alone():
    photo, paved = lot()
    photo[:, 20:180, 60] = 0.6  # a 0.5 m stripe, one pixel wide
    paved[:, 150:] = 0  # grass beside the lot, with a bright patch the size of a car
    photo[:, 80:84, 160:169] = 0.45
    filled, mask = vehicles.remove(photo, paved, PIXEL_M)
    assert not mask[:, 60].any()
    assert not mask[:, 150:].any()
    assert np.array_equal(filled[:, :, 150:], photo[:, :, 150:])
    assert np.allclose(filled[:, 100, 60], 0.6)


def test_a_lot_of_two_tones_keeps_both():
    photo, paved = lot()
    photo[:, :, 100:] = 0.25  # a newer, lighter half: larger than any vehicle
    filled, mask = vehicles.remove(photo, paved, PIXEL_M)
    assert not mask[:, :90].any() and not mask[:, 110:].any()
    assert np.allclose(filled[:, 50, 20], 0.1) and np.allclose(filled[:, 50, 180], 0.25)


def test_cars_are_found_at_one_metre_pixels():
    photo, paved = lot(size=100)
    photo[:, 40:42, 50:55] = 0.45  # 2 x 5 m at 1 m per pixel: narrower than any opening of 3 px or more
    filled, mask = vehicles.remove(photo, paved, 1.0)
    assert mask[41, 52]
    assert np.allclose(filled[:, 41, 52], 0.1, rtol=0.05)


def test_car_and_shadow_on_lawn_use_lawn_tint_without_erasing_long_planting_beds():
    photo, lawn = lot()
    lawn[:, :70] = 0
    green = np.array([0.05, 0.18, 0.03])
    photo[:, :, 70:] = green[:, None, None]
    photo[:, 30:34, 71:81] = 0.5
    photo[:, 34:37, 71:81] = 0.02
    photo[:, 70:74, 90:145] = 0.4
    photo[:, 90:94, 95:105] = green[:, None, None] * 2.2
    body = np.zeros_like(lawn, dtype=bool)
    body[30:34, 71:81] = body[70:74, 90:145] = True
    filled, mask = vehicles.remove(photo, np.zeros_like(lawn), PIXEL_M, lawn=(lawn.astype(bool), body))
    assert mask[31, 75] and mask[35, 75]
    assert np.allclose(filled[:, 31, 75], green, atol=0.001)
    assert not mask[70:74, 90:145].any() and not mask[:, :70].any()
    assert not mask[90:94, 95:105].any()


def test_cross_curb_growth_needs_a_seed_and_stops_at_gaps_and_its_reach():
    photo, paved = lot(100)
    paved[50:] = 0
    lawn = paved == 0
    photo[:, 50:60, 20:30] = 0.02  # long dark patch, only the adjoining end qualifies
    photo[:, 51:54, 40:50] = 0.02  # one bright ground pixel separates it from the curb
    photo[:, 50:53, 60:70] = 0.45  # adjoining but bright, not a shadow
    photo[:, 50:51, 75:95] = 0.02  # narrow dark stripe, not a shadow footprint
    unchanged, mask = vehicles.remove(photo, paved, PIXEL_M, lawn=(lawn, np.zeros_like(lawn)))
    assert not mask.any() and np.array_equal(unchanged, photo)
    for col in (20, 40, 60, 75):
        photo[:, 46:50, col:col + 10] = 0.45
    filled, mask = vehicles.remove(photo, paved, PIXEL_M, lawn=(lawn, np.zeros_like(lawn)))
    assert mask[46:50, 20:30].all() and mask[50:54, 20:30].all()
    assert np.allclose(filled[:, 50:54, 20:30], 0.1)
    assert not mask[54:].any() and not mask[50:, 35:].any()
    assert np.array_equal(filled[:, 50:, 35:], photo[:, 50:, 35:])


def test_bright_car_misclassified_as_paving_is_replaced_with_lawn_material_and_tint(tmp_path, monkeypatch):
    tile = Tile(h.WEST, h.SOUTH, 0.5, 100)
    monkeypatch.setattr(build, "DETAIL_PIXELS", 100)
    grass = np.broadcast_to(np.array([55, 120, 40], np.uint8)[:, None, None], (3, 100, 100)).copy()
    grass[:, 31:35, 69:79] = 225
    grass[:, 35:38, 69:79] = 25
    path = tmp_path / "photo.tif"
    h.write_raster(path, grass, tile.west, tile.north, 0.5)
    paved = np.zeros((101, 101), np.uint8)
    paved[31:35, 69:79] = 255
    layers = []
    for name, weight in (("grass", 255 - paved), ("paved", paved)):
        Image.fromarray(frame.to_unreal_layout(weight)).save(tmp_path / f"{name}.png")
        layers.append({"name": name, "file": f"{name}.png"})
    (tmp_path / "surface_fallback.png").touch()  # stale output from a previous surveyed build
    result = build.build_vehicles(tile, h.CRS, path, tmp_path, {"layers": layers, "fallback_weights": None}, None, None, None)
    with rasterio.open(tmp_path / result["file"]) as cleaned:
        assert np.allclose(cleaned.read()[:, 33, 73], [55, 120, 40], atol=1)
    assert np.asarray(Image.open(tmp_path / result["mask_north_up"]))[36, 73] == 255
    weights = build.read_weights(tmp_path, result["ground_replacement"]["layers"])
    assert tuple(weights[:, 33, 73]) == (1, 0)


@pytest.mark.parametrize("curb", [True, False], ids=["across-curb", "soft-lawn-weights"])
def test_vehicle_footprint_matches_unobstructed_ground(tmp_path, monkeypatch, curb):
    tile = Tile(h.WEST, h.SOUTH, PIXEL_M, 100)
    monkeypatch.setattr(build, "DETAIL_PIXELS", 100)
    photo = np.broadcast_to(np.array([55, 120, 40], np.uint8)[:, None, None], (3, 100, 100)).copy()
    labels = np.zeros((101, 101), np.uint8)
    if curb:
        photo[:, :35] = 100
        labels[:35] = 1
    bare = photo.copy()
    expected = surface.weights(labels, 2, PIXEL_M)
    body, shadow = np.s_[31:35, 69:79], np.s_[35:38, 69:79]
    photo[:, body[0], body[1]] = 225
    photo[:, shadow[0], shadow[1]] = 25
    labels[body] = 1
    # Unrelated outliers: unseeded dark lawn, pavement paint, and a roof.
    photo[:, 41:44, 69:79] = 25
    photo[:, 10:11, 10:50] = 225
    photo[:, 20:24, 15:25] = 225
    roofs = np.zeros((100, 100), bool)
    roofs[20:24, 15:25] = True
    path = tmp_path / "photo.tif"
    h.write_raster(path, photo, tile.west, tile.north, PIXEL_M)
    layers = []
    for name, weight in zip(("grass", "paved"), surface.weights(labels, 2, PIXEL_M), strict=True):
        Image.fromarray(frame.to_unreal_layout(weight)).save(tmp_path / f"{name}.png")
        layers.append({"name": name, "file": f"{name}.png"})
    result = build.build_vehicles(tile, h.CRS, path, tmp_path, {"layers": layers, "fallback_weights": None},
                                  None, None, roofs)
    mask = np.asarray(Image.open(tmp_path / result["mask_north_up"])) != 0
    assert mask[body].sum() == 40
    assert mask[shadow].sum() == 30
    with rasterio.open(tmp_path / result["file"]) as cleaned:
        rgb = cleaned.read()
    for region in (body, shadow):
        assert np.allclose(rgb[:, region[0], region[1]], bare[:, region[0], region[1]], atol=1)
    for control in (np.s_[41:44, 69:79], np.s_[10:11, 10:50], np.s_[20:24, 15:25]):
        assert not mask[control].any()
        assert np.allclose(rgb[:, control[0], control[1]], photo[:, control[0], control[1]], atol=1)
    weights = build.read_weights(tmp_path, result["ground_replacement"].get("layers", layers))
    footprint = build._sample_cells(mask, tile.vertices)
    assert np.array_equal(np.rint(weights[:, footprint] * 255), np.asarray(expected)[:, footprint])
    assert np.array_equal(weights[:, ~footprint], build.read_weights(tmp_path, layers)[:, ~footprint])
