"""Parked vehicles leave the photo over paving; paint, unpaved ground and large tone changes stay."""

import numpy as np

from envgen import vehicles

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
