"""Spatial Head-ROI Association Engine for Biometric Tracking.

Associates 2D face detections to 2D person tracking bounding boxes using:
- Anatomical Upper 25% Head-ROI projection (y1 + 0.125 * h, x_mid).
- Plausibility gating (face center within upper torso, scale ratio 0.03 <= fh/h <= 0.50).
- Kuhn-Munkres Hungarian bipartite assignment algorithm (pure NumPy, zero heavy deps).
- Prevents cross-identity contamination in dense crowds and overlapping occlusions.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import numpy as np

if TYPE_CHECKING:
    from ibvap.core.tracker import Track


def linear_sum_assignment_numpy(cost_matrix: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Kuhn-Munkres (Hungarian) algorithm implementation in pure NumPy.

    Finds minimum weight bipartite matching for any rectangular cost matrix.
    """
    cost = np.array(cost_matrix, dtype=float)
    if cost.ndim != 2:
        raise ValueError("cost_matrix must be 2-dimensional")
    transposed = False
    if cost.shape[0] > cost.shape[1]:
        cost = cost.T
        transposed = True

    n_rows, n_cols = cost.shape
    if n_rows == 0 or n_cols == 0:
        return np.array([], dtype=int), np.array([], dtype=int)
    cost = np.where(np.isfinite(cost), cost, 1e9)
    if n_rows == 1 and n_cols == 1:
        # Fast path: single candidate pair needs no Kuhn-Munkres iterations.
        return np.array([0]), np.array([0])

    u = np.zeros(n_rows)
    v = np.zeros(n_cols)
    p = np.full(n_cols, -1, dtype=int)

    for i in range(n_rows):
        links = np.full(n_cols, -1, dtype=int)
        mins = np.full(n_cols, np.inf)
        visited = np.zeros(n_cols, dtype=bool)
        marked_i = i
        marked_j = -1
        aborted = False
        while marked_i != -1:
            j_star = -1
            delta = np.inf
            # Local row view: one 2D index op per inner step instead of two.
            cost_row = cost[marked_i]
            u_m = u[marked_i]
            for j in range(n_cols):
                if not visited[j]:
                    cur = cost_row[j] - u_m - v[j]
                    if cur < mins[j]:
                        mins[j] = cur
                        links[j] = marked_j
                    if mins[j] < delta:
                        delta = mins[j]
                        j_star = j
            if j_star == -1:
                aborted = True
                break
            for j in range(n_cols):
                if visited[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    mins[j] -= delta
            u[i] += delta
            visited[j_star] = True
            marked_j = j_star
            marked_i = p[j_star]

        if aborted:
            continue
        while marked_j != -1:
            prev_j = links[marked_j]
            p[marked_j] = i if prev_j == -1 else p[prev_j]
            marked_j = prev_j

    row_ind: list[int] = []
    col_ind: list[int] = []
    for j in range(n_cols):
        if p[j] != -1 and p[j] < n_rows:
            row_ind.append(p[j])
            col_ind.append(j)

    if transposed:
        r: np.ndarray = np.array(col_ind, dtype=np.intp)
        c: np.ndarray = np.array(row_ind, dtype=np.intp)
        order = np.argsort(r)
        return r[order], c[order]
    else:
        r = np.array(row_ind, dtype=np.intp)
        c = np.array(col_ind, dtype=np.intp)
        order = np.argsort(r)
        return r[order], c[order]


def box_iou(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> float:
    """Intersection-over-union for normalized x1,y1,x2,y2 boxes."""
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = ix2 - ix1, iy2 - iy1
    if iw <= 0.0 or ih <= 0.0:
        return 0.0
    inter = iw * ih
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0.0 else 0.0


_box_iou = box_iou


def project_person_box_from_face(
    face_bbox_norm: tuple[float, float, float, float],
) -> tuple[float, float, float, float] | None:
    """Project an approximate person box from a face-only (orphan) detection.

    When someone stands so close that YOLO sees no body, the quality-passed
    face is the only evidence. Expand it anthropometrically (~2.2x face
    width, body extending ~6x face height downward from just above the
    face top) so the tracker can hold an ID and zones have a footpoint.
    The 6x window is fitted into the frame (extending upward when the
    bottom clamps) so the face-to-body scale stays plausible for the
    association gate even on extreme close-ups.
    Returns None for degenerate face boxes. Coordinates clamped to [0, 1].
    """
    fx1, fy1, fx2, fy2 = (float(v) for v in face_bbox_norm)
    fw, fh = fx2 - fx1, fy2 - fy1
    if fw <= 0.0 or fh <= 0.0:
        return None
    fcx = (fx1 + fx2) / 2.0
    body_w = 2.2 * fw
    body_h = 6.0 * fh
    x1 = max(0.0, fcx - body_w / 2.0)
    x2 = min(1.0, fcx + body_w / 2.0)
    bottom = min(1.0, fy1 - 0.1 * fh + body_h)
    top = bottom - body_h
    if top < 0.0:
        top = 0.0
        bottom = min(1.0, top + body_h)
    y1, y2 = top, bottom
    if x2 <= x1 or y2 <= y1:
        return None
    return (x1, y1, x2, y2)


def link_synthetic_tracks(
    tracks: list[Track],
    faces: list[dict[str, Any]],
) -> dict[int, dict[str, Any]]:
    """Link face-anchored (synthetic) tracks directly to their spawning faces.

    Provenance, not geometry: a synthetic box was derived from a face, so the
    scale gate (built for real body boxes) must not veto the link. Only fills
    tracks the Hungarian pass left unassigned - callers merge with setdefault.
    A face overlapping any real person track is never linked (it belongs to
    that track; misattributing a CRITICAL identity is worse than missing one).
    """
    real_boxes = [t.bbox_norm for t in tracks if t.class_name == "person" and not getattr(t, "synthetic", False)]
    links: dict[int, dict[str, Any]] = {}
    used_face_indices: set[int] = set()
    for track in tracks:
        if not getattr(track, "synthetic", False):
            continue
        for f_idx, face in enumerate(faces):
            if f_idx in used_face_indices:
                continue
            if not face.get("quality_passed", False):
                continue
            fb = face["bbox_norm"]
            if _box_iou(fb, track.bbox_norm) <= 0.0:
                continue
            if any(_box_iou(fb, rb) > 0.0 for rb in real_boxes):
                continue
            links[track.track_id] = face
            used_face_indices.add(f_idx)
            break
    return links


def associate_faces_to_tracks(
    tracks: list[Track],
    faces: list[dict[str, Any]],
    max_cost: float = 0.75,
) -> dict[int, dict[str, Any]]:
    """Associate detected faces to active person tracks via Head-ROI bipartite matching.

    Returns:
        dict mapping track_id -> face_dict
    """
    person_tracks = [t for t in tracks if t.class_name == "person"]
    valid_faces = [f for f in faces if f.get("quality_passed", True) is not False]
    if not person_tracks or not valid_faces:
        return {}

    # Vectorised cost build: replaces the per-pair Python loop + math.sqrt
    # with broadcast numpy ops. Gating math and thresholds are unchanged.
    t_boxes = np.array([t.bbox_norm for t in person_tracks], dtype=np.float64)
    f_boxes = np.array([f["bbox_norm"] for f in valid_faces], dtype=np.float64)

    tx1, ty1, tx2, ty2 = t_boxes[:, 0], t_boxes[:, 1], t_boxes[:, 2], t_boxes[:, 3]
    tw = np.maximum(1e-5, tx2 - tx1)
    th = np.maximum(1e-5, ty2 - ty1)
    hx = (tx1 + tx2) / 2.0
    hy = ty1 + 0.12 * th
    min_x = tx1 + 0.18 * tw
    max_x = tx2 - 0.18 * tw
    min_y = ty1 + 0.02 * th
    fx1, fy1, fx2, fy2 = f_boxes[:, 0], f_boxes[:, 1], f_boxes[:, 2], f_boxes[:, 3]
    fh = np.maximum(1e-5, fy2 - fy1)
    fcx = (fx1 + fx2) / 2.0
    fcy = (fy1 + fy2) / 2.0

    ratio = fh[None, :] / th[:, None]
    # For head-and-shoulders close-ups (face >= 28% of track height), face center
    # can sit mid-box (~50% down). For normal full/upper body framing, head center
    # is strictly in the upper 42% (faces lower down belong to background persons
    # standing behind or near).
    is_closeup = ratio >= 0.28
    max_y_grid = np.where(is_closeup, ty1[:, None] + 0.60 * th[:, None], ty1[:, None] + 0.42 * th[:, None])

    # (n_t, n_f) broadcast of face centers against per-track head gates.
    gate = (
        (fcx[None, :] >= min_x[:, None])
        & (fcx[None, :] <= max_x[:, None])
        & (fcy[None, :] >= min_y[:, None])
        & (fcy[None, :] <= max_y_grid)
    )
    gate &= (ratio >= 0.08) & (ratio <= 0.58)

    dx = np.abs(fcx[None, :] - hx[:, None]) / np.maximum(tw[:, None], 1e-5)
    dy = np.abs(fcy[None, :] - hy[:, None]) / np.maximum(th[:, None], 1e-5)
    dist = np.sqrt(dx * dx + dy * dy)

    # Continuity affinity: tracks with an established/locked identity retain prior
    # preference for their own head-ROI face so a bystander walking near/in front
    # cannot snatch the face on a marginal distance split.
    is_locked = np.array([bool(getattr(t, "identity_locked", False)) for t in person_tracks], dtype=bool)
    is_critical = np.array(
        [
            bool(
                getattr(t, "identity_locked", False)
                and getattr(t, "identity", {})
                and getattr(t, "identity", {}).get("threat_level") == "CRITICAL"
            )
            for t in person_tracks
        ],
        dtype=bool,
    )
    locked_bonus = np.where(is_critical[:, None] & gate, 0.30, np.where(is_locked[:, None] & gate, 0.18, 0.0))
    cost_matrix = np.where(gate, dist + 0.32 * np.abs(ratio - 0.22) - locked_bonus, 1e5)

    rows, cols = linear_sum_assignment_numpy(cost_matrix)
    assignments: dict[int, dict[str, Any]] = {}

    for r, c in zip(rows, cols, strict=True):
        r_idx = int(r)
        c_idx = int(c)
        if cost_matrix[r_idx, c_idx] <= max_cost:
            trk_id = person_tracks[r_idx].track_id
            assignments[trk_id] = valid_faces[c_idx]

    return assignments
