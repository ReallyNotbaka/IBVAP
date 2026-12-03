"""Tactical vision enhancement filters: FLIR thermal simulations and defogging.

Provides military-grade image processing enhancements:
- White-Hot FLIR: High-temperature entities (humans, engines) render bright white.
- Black-Hot FLIR: Heat signatures render dark against ambient background.
- Ironbow False-Color Thermal: Standard military IR False-Color LUT (blue -> red -> yellow -> white).
- CLAHE Tactical Defog: Contrast Limited Adaptive Histogram Equalization with dark channel prior.
"""

from __future__ import annotations

from typing import overload

import cv2
import numpy as np

_WHITE_HOT_LUT = np.array([((i / 255.0) ** 1.35) * 255 for i in range(256)], dtype=np.uint8)


def _to_uint8_gray(image: np.ndarray) -> np.ndarray:
    arr = image if image.dtype == np.uint8 else np.clip(image, 0, 255).astype(np.uint8)
    if arr.ndim == 3 and arr.shape[2] == 3:
        return cv2.cvtColor(arr, cv2.COLOR_BGR2GRAY)
    if arr.ndim == 3 and arr.shape[2] == 4:
        return cv2.cvtColor(arr, cv2.COLOR_BGRA2GRAY)
    if arr.ndim == 3 and arr.shape[2] == 1:
        return arr[:, :, 0]
    return arr.copy()


def _to_uint8_bgr(image: np.ndarray) -> np.ndarray:
    arr = image if image.dtype == np.uint8 else np.clip(image, 0, 255).astype(np.uint8)
    if arr.ndim == 2:
        return cv2.cvtColor(arr, cv2.COLOR_GRAY2BGR)
    if arr.ndim == 3 and arr.shape[2] == 4:
        return cv2.cvtColor(arr, cv2.COLOR_BGRA2BGR)
    if arr.ndim == 3 and arr.shape[2] == 1:
        return cv2.cvtColor(arr[:, :, 0], cv2.COLOR_GRAY2BGR)
    return arr.copy()


def _is_valid_image(image: np.ndarray | None) -> bool:
    return (
        image is not None and image.size > 0 and len(image.shape) >= 2 and image.shape[0] >= 2 and image.shape[1] >= 2
    )


@overload
def apply_white_hot_flir(image: np.ndarray) -> np.ndarray: ...
@overload
def apply_white_hot_flir(image: None) -> None: ...
@overload
def apply_white_hot_flir(image: np.ndarray | None) -> np.ndarray | None: ...


def apply_white_hot_flir(image: np.ndarray | None) -> np.ndarray | None:
    """Simulate White-Hot Forward Looking Infrared (FLIR) thermal imaging."""
    if not _is_valid_image(image):
        return image
    assert image is not None
    gray = _to_uint8_gray(image)

    # Contrast stretch with thermal curve emphasis
    # (preallocated dst: identical output to dst=None; satisfies cv2 stubs)
    norm = cv2.normalize(gray, np.empty_like(gray), alpha=0, beta=255, norm_type=cv2.NORM_MINMAX)
    # Apply non-linear gamma curve to simulate radiometric temperature distribution
    stretched = cv2.LUT(norm, _WHITE_HOT_LUT)
    # Subtle blur to emulate thermal diffusion / sensor point spread function
    blurred = cv2.GaussianBlur(stretched, (3, 3), 0)
    return cv2.cvtColor(blurred, cv2.COLOR_GRAY2BGR)


@overload
def apply_black_hot_flir(image: np.ndarray) -> np.ndarray: ...
@overload
def apply_black_hot_flir(image: None) -> None: ...
@overload
def apply_black_hot_flir(image: np.ndarray | None) -> np.ndarray | None: ...


def apply_black_hot_flir(image: np.ndarray | None) -> np.ndarray | None:
    """Simulate Black-Hot FLIR thermal imaging (inverted heat signature)."""
    if not _is_valid_image(image):
        return image
    white_hot = apply_white_hot_flir(image)
    assert white_hot is not None
    return cv2.bitwise_not(white_hot)


@overload
def apply_ironbow_flir(image: np.ndarray) -> np.ndarray: ...
@overload
def apply_ironbow_flir(image: None) -> None: ...
@overload
def apply_ironbow_flir(image: np.ndarray | None) -> np.ndarray | None: ...


def apply_ironbow_flir(image: np.ndarray | None) -> np.ndarray | None:
    """Simulate military Ironbow false-color thermal palette."""
    if not _is_valid_image(image):
        return image
    assert image is not None
    gray = _to_uint8_gray(image)

    # Pre-process with CLAHE for local thermal contrast
    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))
    enhanced = clahe.apply(gray)
    # Apply Inferno / Ironbow colormap
    return cv2.applyColorMap(enhanced, cv2.COLORMAP_INFERNO)


@overload
def apply_tactical_defog(image: np.ndarray) -> np.ndarray: ...
@overload
def apply_tactical_defog(image: None) -> None: ...
@overload
def apply_tactical_defog(image: np.ndarray | None) -> np.ndarray | None: ...


def apply_tactical_defog(image: np.ndarray | None) -> np.ndarray | None:
    """Apply tactical defog / haze penetration using LAB CLAHE and unsharp masking."""
    if not _is_valid_image(image):
        return image if image is None else image.copy()
    assert image is not None
    bgr = _to_uint8_bgr(image)
    if bgr.ndim != 3 or bgr.shape[2] != 3:
        return bgr

    # Convert to LAB color space
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)

    # Apply CLAHE to luminance channel
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    cl = clahe.apply(l_chan)

    # Merge back and convert to BGR
    merged = cv2.merge((cl, a_chan, b_chan))
    enhanced = cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)

    # High-pass unsharp mask for perimeter edge clarity
    gaussian = cv2.GaussianBlur(enhanced, (0, 0), 2.0)
    unsharp = cv2.addWeighted(enhanced, 1.35, gaussian, -0.35, 0)
    return np.clip(unsharp, 0, 255).astype(np.uint8)


@overload
def process_tactical_filter(image: np.ndarray, mode: str) -> np.ndarray: ...
@overload
def process_tactical_filter(image: None, mode: str) -> None: ...
@overload
def process_tactical_filter(image: np.ndarray | None, mode: str) -> np.ndarray | None: ...


def process_tactical_filter(image: np.ndarray | None, mode: str) -> np.ndarray | None:
    """Apply the specified tactical vision mode."""
    if not _is_valid_image(image):
        return image
    assert image is not None
    mode_lower = mode.strip().lower()
    if mode_lower in {"white-hot", "white_hot", "w_hot"}:
        return apply_white_hot_flir(image)
    if mode_lower in {"black-hot", "black_hot", "b_hot"}:
        return apply_black_hot_flir(image)
    if mode_lower in {"ironbow", "iron", "thermal"}:
        return apply_ironbow_flir(image)
    if mode_lower in {"defog", "clahe", "haze"}:
        return apply_tactical_defog(image)
    return image
