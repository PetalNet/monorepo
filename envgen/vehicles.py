"""Remove inferred vehicles and adjoining shadows from exposed paving and lawns before baking ground colour."""

from __future__ import annotations

import numpy as np
from scipy import ndimage

VERSION = 3
BACKGROUND_M = 9.0  # width of the pavement tone around a vehicle: wider than a car, narrower than a lot
MIN_STOPS = 0.6  # a vehicle or its shadow differs from the pavement by at least this, in log2 luminance
OPEN_M = 1.2  # narrower than a car, wider than paint
MIN_AREA_M2 = 2.5
MAX_AREA_M2 = 400.0  # a row of touching cars; a darker or newer section of a lot is larger and stays
GROW_M = 0.6  # take the soft edge of each blob too
SHADOW_REACH_M = 2.0  # maximum connected shadow extension onto the other ground class
MIN_PAVED_SHARE = 0.5
LUMA = np.array([0.2126, 0.7152, 0.0722])


def _detect(log_luma, ground, pixel_m, lawn_body):
    """Return accepted seeds, possible shadow pixels, and clean fill donors for one ground material."""
    if not ground.any() or np.ptp(log_luma[ground]) < MIN_STOPS:
        empty = np.zeros_like(ground)
        return empty, empty, ground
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
    donors = ground & ~odd
    # Below about 2 px across, paint and a car differ by less than a pixel: skip the opening rather than erase cars.
    radius = int(OPEN_M / pixel_m / 2)
    if radius:
        odd = ndimage.binary_opening(odd, structure=np.ones((2 * radius + 1,) * 2, dtype=bool))
    dark = odd & (log_luma < background)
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
    return odd, dark, donors


def _fill(photo, filled, mask, clean, pixel_m):
    # Normalised convolution: the average of nearby clean ground, widening until every hole is covered.
    sigma = BACKGROUND_M / pixel_m / 2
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
    return mask & ~left


def remove(photo: np.ndarray, paved: np.ndarray, pixel_m: float, *,
           lawn: tuple[np.ndarray, np.ndarray] | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Fill per material. `lawn` pairs exposed grass with the nonvegetated pixels that can seed a body."""
    log_luma = np.log2(np.maximum(np.tensordot(LUMA, photo, 1), 1e-4))
    detections = [_detect(log_luma, paved >= MIN_PAVED_SHARE, pixel_m, None)]
    if lawn is not None:
        ground, body = lawn
        if detections[0][0].any() or (body & ground).any():
            detections.append(_detect(log_luma, ground, pixel_m, body))
    mask = np.zeros_like(paved, dtype=bool)
    filled = photo
    for index, (seed, dark, donors) in enumerate(detections):
        own = seed.copy()
        if seed.any():
            # Take soft ground edges, not neighbouring paint rejected by the opening.
            own |= ndimage.binary_dilation(seed, iterations=max(1, round(GROW_M / pixel_m))) & donors
        steps = int(SHADOW_REACH_M / pixel_m)
        if len(detections) == 2 and dark.any() and steps:
            other_seed = detections[1 - index][0]
            if other_seed.any():
                own |= ndimage.binary_dilation(other_seed, mask=dark, iterations=steps) & dark
        if own.any():
            if filled is photo:
                filled = photo.copy()
            mask |= _fill(photo, filled, own, donors & ~own, pixel_m)
    return filled, mask
