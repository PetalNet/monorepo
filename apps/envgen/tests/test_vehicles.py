"""Parked vehicles leave the photo over paving; paint, unpaved ground and large tone changes stay."""

import numpy as np
import rasterio
from PIL import Image

from envgen import build, frame, vehicles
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
    filled, mask = vehicles.remove(photo, lawn, PIXEL_M, lawn_body=body)
    assert mask[31, 75] and mask[35, 75]
    assert np.allclose(filled[:, 31, 75], green, atol=0.001)
    assert not mask[70:74, 90:145].any() and not mask[:, :70].any()
    assert not mask[90:94, 95:105].any()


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
