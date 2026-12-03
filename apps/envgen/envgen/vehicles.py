"""Parked vehicles taken out of the photo over paved ground, so lots and streets show pavement rather than smears.

At aerial resolution a car is a blob a few metres across, much brighter or darker than the pavement around it, and its
shadow is another. The macro colour's 12 m low-pass and the detail ratio would otherwise turn rows of them into dark
and light smudges baked into the ground. Paint stripes are a pixel or less wide, so an opening with a car-width
structure removes them from the mask and they stay in the photo.

Found blobs are filled from the paved ground around them, sampled outside every blob, so a lot keeps its own tone.
"""

from __future__ import annotations

import numpy as np
from scipy import ndimage

VERSION = 2
BACKGROUND_M = 9.0  # width of the pavement tone around a vehicle: wider than a car, narrower than a lot
MIN_STOPS = 0.6  # a vehicle or its shadow differs from the pavement by at least this, in log2 luminance
OPEN_M = 1.2  # narrower than a car, wider than paint
MIN_AREA_M2 = 2.5
MAX_AREA_M2 = 400.0  # a row of touching cars; a darker or newer section of a lot is larger and stays
GROW_M = 0.6  # take the soft edge of each blob too
MIN_PAVED_SHARE = 0.5
LUMA = np.array([0.2126, 0.7152, 0.0722])


def remove(photo: np.ndarray, paved: np.ndarray, pixel_m: float, *, lawn_body=None) -> tuple[np.ndarray, np.ndarray]:
    """Fill outliers from nearby pixels of the same ground class; require a vehicle-sized body on lawns."""
    ground = paved >= MIN_PAVED_SHARE
    if not ground.any():
        return photo, np.zeros_like(ground)
    log_luma = np.log2(np.maximum(np.tensordot(LUMA, photo, 1), 1e-4))
    if np.ptp(log_luma[ground]) < MIN_STOPS:
        return photo, np.zeros_like(ground)
    sigma = BACKGROUND_M / pixel_m / 2

    def local_mean(values: np.ndarray, weight: np.ndarray) -> np.ndarray:
        total = ndimage.gaussian_filter(weight, sigma)
        return np.where(total > 1e-3, ndimage.gaussian_filter(values * weight, sigma) / np.maximum(total, 1e-3), 0)

    # The pavement's own tone around each pixel: a weighted mean over paved pixels, taken twice, the second time
    # without what the first found to be a vehicle, so a full row of cars does not drag its lot's tone with it.
    weight = ground.astype(np.float32)
    background = local_mean(log_luma, weight)
    weight = weight * (np.abs(log_luma - background) < MIN_STOPS)
    background = local_mean(log_luma, weight)
    odd = ground & (np.abs(log_luma - background) >= MIN_STOPS)
    # Below about 2 px across, paint and a car differ by less than a pixel: skip the opening rather than erase cars.
    radius = int(OPEN_M / pixel_m / 2)
    if radius:
        odd = ndimage.binary_opening(odd, structure=np.ones((2 * radius + 1,) * 2, dtype=bool))
    labels, count = ndimage.label(odd)
    if count:
        area = ndimage.sum(np.ones_like(labels), labels, index=np.arange(1, count + 1)) * pixel_m**2
        keep = np.concatenate([[False], (area >= MIN_AREA_M2) & (area <= MAX_AREA_M2)])
        if lawn_body is not None:
            # Reject worn patches and long planting beds. The box includes a body and its adjoining shadow.
            for i, box in enumerate(ndimage.find_objects(labels), 1):
                if keep[i]:
                    short, long = sorted((s.stop - s.start) * pixel_m for s in box)
                    body_m2 = np.count_nonzero(lawn_body[box] & (labels[box] == i)) * pixel_m**2
                    keep[i] = (1.2 <= short <= 6 and 3 <= long <= 8 and area[i - 1] >= short * long * 0.45
                               and body_m2 >= max(2.5, 0.35 * area[i - 1]))
        odd = keep[labels]
    mask = ndimage.binary_dilation(odd, iterations=max(1, int(round(GROW_M / pixel_m)))) & ground
    if not mask.any():
        return photo, mask
    # Normalised convolution: the average of nearby clean pavement, widening until every hole is covered.
    clean = ground & ~mask
    filled = photo.copy()
    weight = clean.astype(np.float32)
    left = mask.copy()
    for _ in range(4):
        total = ndimage.gaussian_filter(weight, sigma)
        values = np.stack([ndimage.gaussian_filter(band * weight, sigma) for band in photo])
        ok = left & (total > 1e-3)
        filled[:, ok] = values[:, ok] / total[ok]
        left &= ~ok
        if not left.any():
            break
        sigma *= 2
    return filled, mask
