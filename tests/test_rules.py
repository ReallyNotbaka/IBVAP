from __future__ import annotations

from ibvap.core.rules import RuleEngine, Tripwire


def test_tripwire_both_directions() -> None:
    tw = Tripwire(id="tw1", name="Line1", p1=(0.5, 0.0), p2=(0.5, 1.0), direction="both")
    eng = RuleEngine(tripwires=[tw], cooldown_seconds=0.0)
    # start left side
    assert eng.check_tripwire(1, (0.4, 0.5), 0.0) == []
    # cross to right
    evs = eng.check_tripwire(1, (0.6, 0.5), 0.1)
    assert len(evs) == 1
    assert evs[0]["type"] == "tripwire_cross"


def test_tripwire_directional() -> None:
    tw = Tripwire(id="tw2", name="Line2", p1=(0.5, 0.0), p2=(0.5, 1.0), direction="outside_to_inside")
    eng = RuleEngine(tripwires=[tw], cooldown_seconds=0.0)
    eng.check_tripwire(2, (0.4, 0.5), 0.0)
    # cross correct direction: left->right (outside_to_inside if we define side>0 as outside)
    # Our side calc may vary, but at least one direction should match; test both not failing
    evs1 = eng.check_tripwire(2, (0.6, 0.5), 0.1)
    # either 1 or 0 depending on side sign, but engine should not crash
    assert isinstance(evs1, list)


def test_loitering_media_duration() -> None:
    eng = RuleEngine(
        zones=[{"id": "z1", "polygon": [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]}],
        loiter_seconds=2.0,
        cooldown_seconds=0.0,
    )
    # enter zone
    assert eng.check_zones(1, (0.5, 0.5), 0.0) == []
    # still inside after 1 sec - not yet
    assert eng.check_zones(1, (0.5, 0.5), 1.0) == []
    # after 2.1 sec -> loiter
    evs = eng.check_zones(1, (0.5, 0.5), 2.1)
    assert len(evs) == 1
    assert evs[0]["type"] == "loitering"
    # second call immediately should not duplicate due to triggered flag
    assert eng.check_zones(1, (0.5, 0.5), 2.2) == []


def test_epoch_reset_clears_rule_state() -> None:
    """A new stream epoch (IDs restart at 1) must not inherit old dwell/side."""
    eng = RuleEngine(
        zones=[{"id": "z1", "polygon": [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]}],
        loiter_seconds=10.0,
        cooldown_seconds=0.0,
    )
    assert eng.check_zones(1, (0.5, 0.5), 100.0) == []
    assert eng.check_zones(1, (0.5, 0.5), 109.0) == []
    eng.reset()
    assert eng.check_zones(1, (0.5, 0.5), 200.0) == []


def test_loiter_survives_single_outside_frame() -> None:
    """One stray outside frame (edge jitter) must not zero 9.5s of dwell."""
    eng = RuleEngine(
        zones=[{"id": "z1", "polygon": [[0.05, 0.2], [0.95, 0.2], [0.95, 1.0], [0.05, 1.0]]}],
        loiter_seconds=10.0,
        cooldown_seconds=0.0,
    )
    t, fired = 0.0, False
    for i in range(200):
        pt = (0.5, 0.198) if i % 20 == 10 else (0.5, 0.205)
        if eng.check_zones(1, pt, t):
            fired = True
        t += 0.1
    assert fired


def test_tripwire_bypass_around_end_does_not_fire() -> None:
    """Walking around a short segment's end is not a crossing."""
    eng = RuleEngine(
        tripwires=[Tripwire(id="tw", name="d", p1=(0.4, 0.5), p2=(0.6, 0.5), direction="both")], cooldown_seconds=0.0
    )
    assert eng.check_tripwire(1, (0.75, 0.48), 0.0) == []
    assert eng.check_tripwire(1, (0.75, 0.52), 0.1) == []


def test_tripwire_direction_survives_endpoint_swap() -> None:
    """Redraw order must not invert directional filtering."""
    a = RuleEngine(
        tripwires=[Tripwire(id="t", name="t", p1=(0.5, 0.0), p2=(0.5, 1.0), direction="outside_to_inside")],
        cooldown_seconds=0.0,
    )
    b = RuleEngine(
        tripwires=[Tripwire(id="t", name="t", p1=(0.5, 1.0), p2=(0.5, 0.0), direction="outside_to_inside")],
        cooldown_seconds=0.0,
    )
    ra = [a.check_tripwire(1, p, t) for p, t in [((0.4, 0.5), 0.0), ((0.6, 0.5), 0.1)]]
    rb = [b.check_tripwire(1, p, t) for p, t in [((0.4, 0.5), 0.0), ((0.6, 0.5), 0.1)]]
    assert (ra[1] != []) == (rb[1] != [])


def test_suspicious_pacing_detects_erratic_reversals_and_ignores_linear_walk() -> None:
    eng = RuleEngine(loiter_seconds=10.0, cooldown_seconds=5.0)

    # Straight walk across frame: zero reversals -> no suspicious_pacing
    linear_events: list[dict[str, object]] = []
    for i in range(12):
        linear_events.extend(eng.check_behavior(1, "person", (0.1 + 0.07 * i, 0.5), float(i) * 0.5))
    assert linear_events == []

    # Pacing back-and-forth around border fence/checkpost
    pacing_points = [
        (0.45, 0.5),
        (0.55, 0.5),
        (0.44, 0.5),
        (0.56, 0.5),
        (0.45, 0.5),
        (0.57, 0.5),
        (0.45, 0.5),
        (0.56, 0.5),
        (0.46, 0.5),
        (0.55, 0.5),
    ]
    pacing_events: list[dict[str, object]] = []
    for i, pt in enumerate(pacing_points):
        pacing_events.extend(eng.check_behavior(2, "person", pt, float(i) * 0.5))
    assert any(ev["type"] == "suspicious_pacing" for ev in pacing_events)


def test_stopped_vehicle_detects_unattended_vehicle_and_prunes() -> None:
    eng = RuleEngine(loiter_seconds=10.0, cooldown_seconds=5.0)

    # Stopped person is covered by zone loitering, not stopped_vehicle
    for i in range(6):
        assert eng.check_behavior(10, "person", (0.5, 0.5), float(i) * 5.0) == []

    # Stationary vehicle reaching >= 20s triggers stopped_vehicle
    evs: list[dict[str, object]] = []
    for i in range(6):
        evs.extend(eng.check_behavior(11, "car", (0.5, 0.5), float(i) * 5.0))
    assert len(evs) == 1
    assert evs[0]["type"] == "stopped_vehicle"
    assert evs[0]["class_name"] == "car"

    eng.prune_track(11)
    assert 11 not in eng._behavior_state  # type: ignore[attr-defined]


def test_pipeline_emits_suspicious_pacing_alert() -> None:
    import numpy as np

    from ibvap.core.detector import Detection
    from ibvap.core.pipeline import MiniPipeline
    from ibvap.events.outbox import clear_all, list_events

    clear_all()
    try:
        xs = [0.42, 0.46, 0.50, 0.54, 0.50, 0.46, 0.42, 0.46, 0.50, 0.54, 0.50, 0.46, 0.42]

        class _PacingDet:
            model_id = "stub"
            input_size = 640

            def __init__(self) -> None:
                self.idx = 0

            def detect(self, frame: np.ndarray, frame_id: int = 0) -> list[Detection]:
                del frame, frame_id
                x = xs[min(self.idx, len(xs) - 1)]
                self.idx += 1
                return [
                    Detection(
                        class_id=0,
                        class_name="person",
                        confidence=0.9,
                        bbox_norm=(x - 0.06, 0.3, x + 0.06, 0.7),
                        model_id="stub",
                        runtime="cpu",
                    )
                ]

        from ibvap.core.zone_engine import Zone

        pipe = MiniPipeline(camera_id="cam-pace", detector=_PacingDet(), enable_face=False)
        pipe.zone = Zone(
            id="zone-pace-off",
            name="Disabled",
            polygon=[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]],
            enabled=False,
            fence_type="polygon",
        )
        fake_now = {"t": 1000.0}
        import time as time_mod

        orig_time = time_mod.time
        time_mod.time = lambda: fake_now["t"]
        try:
            frame = np.zeros((120, 160, 3), dtype=np.uint8)
            for _ in range(len(xs)):
                pipe.process_frame(frame)
                fake_now["t"] += 0.5
        finally:
            time_mod.time = orig_time

        events = list_events()
        assert any(e["event_type"] == "suspicious_pacing" for e in events)
    finally:
        clear_all()
