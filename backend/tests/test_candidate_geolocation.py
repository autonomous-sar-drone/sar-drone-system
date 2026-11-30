from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image
from app.vision.camera_frame import CapturedFrame
from app.vision.camera_geometry import load_camera_geometry
from app.vision.person_localization import PersonLocalizer, LocalizationCapture
from app.vision.person_detector import PersonBox, TrackedFrame
from app.vision.candidate_publisher import CandidatePublisher
from app.vision.candidate_store import CandidateStore
from app.vehicle.pose_history import PoseHistory
from test_camera_footprint import terrain


def frame(i,ms):
    output=BytesIO()
    Image.new("RGB",(640,360),(122,111,90)).save(output,format="JPEG")
    return TrackedFrame(CapturedFrame("webots-iris",i,None,ms,640,360,1.10,output.getvalue()),(
        PersonBox(310,120,330,180,0.85,1),
    ))


@pytest.mark.asyncio
async def test_candidate_uses_capture_time_pose_not_publication_time():
    history=PoseHistory()
    store=CandidateStore("test")
    from dataclasses import replace
    terrain_for_test = replace(terrain(), origin_latitude_deg=30.2672, origin_longitude_deg=-97.7431)
    person=CandidatePublisher(store,localizer=PersonLocalizer(history,load_camera_geometry(), lambda: terrain_for_test))
    ms=1793700000000
    history.add_position(SimpleNamespace(time_boot_ms=10000,lat=302672000,lon=-977431000,relative_alt=25000),at_unix_ms=ms)
    history.add_attitude(SimpleNamespace(time_boot_ms=10000,roll=0,pitch=0,yaw=0),at_unix_ms=ms)
    for i,dt in enumerate((0,600,1100),start=1):
        await person.process(frame(i,ms+dt))
    candidates=store.collection()[1]
    assert len(candidates)==1
    assert candidates[0].estimated_location is not None
    assert candidates[0].estimated_location.quality=="TERRAIN_ADJUSTED"
    # Capture metadata points to selected evidence, never the later publication.
    assert store.capture_metadata(candidates[0].candidate_id).capture_unix_ms==ms


@pytest.mark.asyncio
async def test_candidate_without_pose_still_publishes_with_null_location():
    history=PoseHistory()
    store=CandidateStore("test")
    person=CandidatePublisher(store,localizer=PersonLocalizer(history,load_camera_geometry()))
    ms=1793700000000
    for i,dt in enumerate((0,600,1100),start=1):
        await person.process(frame(i,ms+dt))
    candidates=store.collection()[1]
    assert len(candidates)==1
    assert candidates[0].estimated_location is None


@pytest.mark.asyncio
async def test_location_math_error_does_not_suppress_candidate_publication():
    class BrokenLocalizer:
        def capture(self, frame):
            return LocalizationCapture(None, None)

        def estimate_from_capture(self, frame, box, capture):
            raise ArithmeticError("bad ray")

    store = CandidateStore("test")
    publisher = CandidatePublisher(store, localizer=BrokenLocalizer())
    ms = 1793700000000
    for i, dt in enumerate((0, 600, 1100), start=1):
        await publisher.process(frame(i, ms + dt))
    assert len(store.collection()[1]) == 1
    assert store.collection()[1][0].estimated_location is None


def add_pose(history, grid, ms, n, w, altitude, yaw=0):
    lat, lon = grid.local_to_geo(n,w)
    history.add_position(SimpleNamespace(time_boot_ms=ms%1000000,lat=round(lat*1e7),
                                         lon=round(lon*1e7),relative_alt=round(altitude*1000)),at_unix_ms=ms)
    history.add_attitude(SimpleNamespace(time_boot_ms=ms%1000000,roll=0,pitch=0,yaw=yaw),at_unix_ms=ms)


@pytest.mark.asyncio
async def test_below_home_candidate_preserves_original_viewpoint_and_wire_location(caplog):
    from app.api.schemas.detections import candidate_view
    grid = terrain(lambda n,w: -min(max(n,0),24))
    history = PoseHistory()
    store = CandidateStore('test')
    publisher = CandidatePublisher(store,localizer=PersonLocalizer(history,load_camera_geometry(),lambda: grid,debug=True),
                                   execution_at_capture=lambda _: 'exec-1')
    ms = 1793700000000
    add_pose(history,grid,ms,28,0,-6)
    add_pose(history,grid,ms+1100,40,5,5)
    with caplog.at_level('INFO',logger='uvicorn.error'):
        for i,dt in enumerate((0,600,1100),start=1):
            await publisher.process(frame(i,ms+dt))
    candidate = store.collection()[1][0]
    assert candidate.capture_viewpoint.altitude_m == -6
    assert candidate.capture_viewpoint.yaw_rad == 0
    assert grid.geo_to_local(candidate.capture_viewpoint.latitude_deg,candidate.capture_viewpoint.longitude_deg) == pytest.approx((28,0),abs=.02)
    assert grid.geo_to_local(candidate.estimated_location.latitude_deg,candidate.estimated_location.longitude_deg) == pytest.approx((28+.32+18.05/(3**.5),0),abs=.02)
    wire = candidate_view(candidate).model_dump(by_alias=True)
    assert wire['revisitAvailable'] is True
    assert wire['estimatedLocation']['method'] == 'TERRAIN_RAYCAST'
    assert wire['estimatedLocation']['quality'] == 'TERRAIN_ADJUSTED'
    assert 'flat=None' in caplog.text and 'ground_home_m=-24.0' in caplog.text


@pytest.mark.asyncio
async def test_missing_terrain_uses_aircraft_marker_not_flat_estimate():
    grid = terrain()
    history = PoseHistory()
    store = CandidateStore('test')
    publisher = CandidatePublisher(store,localizer=PersonLocalizer(history,load_camera_geometry(),lambda: None))
    ms = 1793700000000
    add_pose(history,grid,ms,0,0,18)
    for i,dt in enumerate((0,600,1100),start=1):
        await publisher.process(frame(i,ms+dt))
    candidate = store.collection()[1][0]
    assert candidate.estimated_location.method == 'CAMERA_POSITION_FALLBACK'
    assert candidate.estimated_location.latitude_deg == candidate.capture_viewpoint.latitude_deg
    assert candidate.estimated_location.longitude_deg == candidate.capture_viewpoint.longitude_deg


@pytest.mark.asyncio
async def test_capture_is_frozen_before_jpeg_encoding(monkeypatch):
    from app.vision import candidate_publisher as module
    grid = terrain()
    history = PoseHistory()
    store = CandidateStore('test')
    publisher = CandidatePublisher(store,localizer=PersonLocalizer(history,load_camera_geometry(),lambda: grid))
    ms = 1793700000000
    add_pose(history,grid,ms,0,0,18)
    original = module.annotate_live_frame

    def encode_and_change_pose(*args):
        # Simulate a newer, closer pose sample arriving during asynchronous encoding.
        add_pose(history,grid,ms,20,0,25)
        return original(*args)

    monkeypatch.setattr(module,'annotate_live_frame',encode_and_change_pose)
    for i,dt in enumerate((0,600,1100),start=1):
        await publisher.process(frame(i,ms+dt))
    candidate = store.collection()[1][0]
    assert grid.geo_to_local(candidate.capture_viewpoint.latitude_deg,candidate.capture_viewpoint.longitude_deg) == pytest.approx((0,0),abs=.02)
    assert grid.geo_to_local(candidate.estimated_location.latitude_deg,candidate.estimated_location.longitude_deg) == pytest.approx((.32+18.05/(3**.5),0),abs=.02)
