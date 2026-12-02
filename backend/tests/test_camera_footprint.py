from dataclasses import replace
from io import BytesIO
import math
from types import SimpleNamespace

from PIL import Image
import pytest

from app.geospatial.terrain_grid import TerrainGrid
from app.vehicle.pose_history import AircraftPose, PoseHistory
from app.vision.camera_frame import CapturedFrame
from app.vision.camera_geometry import load_camera_geometry
from app.vision.camera_footprint import first_terrain_hit, footprint_at_capture, project_footprint

G = load_camera_geometry()


def terrain(fn=lambda n, w: 0., size=120, step=4):
    axis = range(-size // 2, size // 2 + 1, step)
    grid = TerrainGrid('test', 31.00584, -98.45218, 365.4, size, size, step,
                       tuple(tuple(fn(n, w) for n in axis) for w in axis))
    grid.validate()
    return grid


def pose(grid, n=0, w=0, alt=18, yaw=0, pitch=0, roll=0):
    return AircraftPose(*grid.local_to_geo(n, w), alt, roll, pitch, yaw)


def test_flat_footprint_matches_pinhole_calibration():
    grid = terrain()
    footprint = project_footprint(grid, pose(grid), G)
    assert footprint is not None
    th = math.tan(G.horizontal_fov_rad / 2)
    tv = th * G.image_height_px / G.image_width_px
    angle = math.radians(G.pitch_down_deg)
    for (north, west), (x, y) in zip(footprint.corners, [(-th,-tv),(th,-tv),(th,tv),(-th,tv)]):
        depth = 18.05 / (math.sin(angle) + y * math.cos(angle))
        assert north == pytest.approx(.32 + depth * (math.cos(angle) - y * math.sin(angle)), abs=1e-5)
        assert west == pytest.approx(-depth * x, abs=1e-5)
    assert footprint.observes(10, 0)
    assert not footprint.observes(-10, 0)
    assert not footprint.observes(10, 25)


def test_yaw_rotation_and_tilt_change_observed_ground():
    grid = terrain()
    a = project_footprint(grid, pose(grid), G)
    b = project_footprint(grid, pose(grid, yaw=math.pi/2), G)
    c = project_footprint(grid, pose(grid, pitch=-.15, roll=.1), G)
    assert a and b and c
    for (n,w),(rn,rw) in zip(a.corners,b.corners):
        assert (rn,rw) == pytest.approx((w,-n), abs=1e-5)
    assert b.observes(0,-10) and not b.observes(10,0)
    assert c.corners != a.corners


def test_signed_home_altitude_over_lower_terrain():
    grid = terrain(lambda n,w: -min(max(n,0),20))
    footprint = project_footprint(grid, pose(grid,n=24,alt=-2), G)
    assert footprint is not None
    assert footprint.observes(34,0)
    assert project_footprint(grid, pose(grid,n=24,alt=-21), G) is None
    assert project_footprint(grid, pose(grid,n=0,alt=-2), G) is None


def test_slope_changes_footprint_not_flat_plane():
    flat = terrain()
    slope = terrain(lambda n,w: .3*n)
    a = project_footprint(flat, pose(flat), G)
    b = project_footprint(slope, pose(slope), G)
    assert a and b
    assert max(n for n,w in b.corners) < max(n for n,w in a.corners)
    assert not b.observes(22,0)


def test_first_hit_detects_ridge_and_hidden_cell():
    grid = terrain(lambda n,w: 14. if n == 8 else 0.)
    hit = first_terrain_hit(grid, (0,0,18), (20,0,0))
    assert hit is not None and hit < .4
    footprint = project_footprint(grid, pose(grid), G)
    assert footprint is not None
    assert project_footprint(terrain(),pose(grid),G).observes(18,0)
    assert not footprint.observes(18,0)
    assert footprint.observes(4,0)


def test_bilinear_interior_crossing_without_endpoint_crossing():
    # One cell: terrain has an interior crest along its diagonal.
    grid = TerrainGrid('saddle',31,-98,0,4,4,4,((0.,4.),(4.,0.)))
    hit = first_terrain_hit(grid, (-2,-2,1.5), (2,2,1.5))
    assert hit == pytest.approx(.25, abs=1e-6)


def test_horizon_outside_grid_and_invalid_pose_are_rejected():
    grid = terrain()
    assert project_footprint(grid, pose(grid,pitch=math.radians(80)), G) is None
    assert project_footprint(grid, pose(grid,n=58), G) is None
    assert project_footprint(grid, replace(pose(grid),roll_rad=math.nan), G) is None
    assert project_footprint(grid, pose(grid,alt=0), G) is None


def frame_and_history(grid):
    p = pose(grid,n=24,alt=-2)
    hist = PoseHistory()
    hist.add_position(SimpleNamespace(time_boot_ms=1000,lat=round(p.latitude_deg*1e7),
                                       lon=round(p.longitude_deg*1e7),relative_alt=-2000),at_unix_ms=100000)
    hist.add_attitude(SimpleNamespace(time_boot_ms=1000,roll=0,pitch=0,yaw=0),at_unix_ms=100010)
    out = BytesIO()
    Image.new('RGB',(640,360)).save(out,format='JPEG')
    return CapturedFrame(G.source_id,1,None,100005,640,360,None,out.getvalue()),hist


def test_capture_pose_allows_signed_altitude_without_changing_detection_policy():
    grid = terrain(lambda n,w: -min(max(n,0),20))
    frame,hist = frame_and_history(grid)
    assert hist.at_capture(frame.capture_unix_ms) is None
    assert hist.at_capture(frame.capture_unix_ms,allow_below_home=True).relative_altitude_m == -2
    assert footprint_at_capture(frame,hist,G,grid,now_unix_ms=100050) is not None


@pytest.mark.parametrize('changes', [dict(source_id='wrong'),dict(width=320),dict(horizontal_fov_rad=.7),
                                    dict(jpeg_bytes=b'\xff\xd8bad\xff\xd9'),dict(capture_unix_ms=100600)])
def test_capture_rejects_invalid_calibration_frame_or_pose(changes):
    grid = terrain(lambda n,w: -min(max(n,0),20))
    frame,hist = frame_and_history(grid)
    assert footprint_at_capture(replace(frame,**changes),hist,G,grid,now_unix_ms=100650) is None


def test_capture_rejects_stale_or_future_frame_and_missing_terrain():
    grid = terrain(lambda n,w: -min(max(n,0),20))
    frame,hist = frame_and_history(grid)
    assert footprint_at_capture(frame,hist,G,None,now_unix_ms=100050) is None
    assert footprint_at_capture(frame,hist,G,grid,now_unix_ms=102000) is None
    assert footprint_at_capture(frame,hist,G,grid,now_unix_ms=99000) is None
