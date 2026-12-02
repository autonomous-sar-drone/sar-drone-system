import math
from io import BytesIO

from PIL import Image
import pytest

from app.domain.models.detection import PixelBoundingBox
from app.vehicle.pose_history import AircraftPose, PoseHistory
from app.vision.camera_frame import CapturedFrame
from app.vision.camera_geometry import load_camera_geometry
from app.vision.person_localization import PersonLocalizer, project_flat_ground, EARTH_RADIUS_M

G = load_camera_geometry()

def box(x=310, y=120, w=20, h=60):
    return PixelBoundingBox(x,y,w,h,640,360)

def pose(yaw=0, pitch=0, roll=0):
    return AircraftPose(30.2672,-97.7431,25,roll,pitch,yaw)


def north_east(location, reference):
    return (math.radians(location.latitude_deg - reference.latitude_deg) * EARTH_RADIUS_M,
            math.radians(location.longitude_deg-reference.longitude_deg)*EARTH_RADIUS_M * math.cos(math.radians(reference.latitude_deg)))


def test_camera_60_degrees_pointing_north_hits_ground_ahead():
    # Bottom-center pixel at exact frame center -> 60-degree optical ray.
    location = project_flat_ground(pose(), box(x=310, y=120, w=20, h=60), G)
    assert location is not None
    north,east = north_east(location,pose())
    assert north == pytest.approx(0.32 + (25.05 / math.tan(math.radians(60))),abs=.05)
    assert abs(east) < .05
    assert location.method == "FLAT_GROUND_APPROXIMATION"
    assert location.quality == "APPROXIMATE"


def test_yaw_90_rotates_footprint_to_east():
    origin=pose(yaw=math.pi/2)
    loc=project_flat_ground(origin,box(),G)
    north,east=north_east(loc,origin)
    assert abs(north) < .05
    assert east > 10


def test_forward_tilt_moves_ground_hit_closer_and_nose_up_moves_farther():
    a=project_flat_ground(pose(pitch=0),box(),G)
    b=project_flat_ground(pose(pitch=math.radians(-10)),box(),G)
    c=project_flat_ground(pose(pitch=math.radians(10)),box(),G)
    assert north_east(b,pose())[0] < north_east(a,pose())[0] < north_east(c,pose())[0]


def test_roll_changes_lateral_position():
    a=project_flat_ground(pose(),box(),G)
    b=project_flat_ground(pose(roll=math.radians(12)),box(),G)
    assert abs(north_east(a,pose())[1]-north_east(b,pose())[1]) > 1


def test_bottom_clipping_disables_location_and_negative_camera_ray_fails():
    assert project_flat_ground(pose(),box(x=300,y=300,w=20,h=60),G) is None
    # At 60 degrees, strong nose-up can put central camera ray above horizon.
    assert project_flat_ground(pose(pitch=math.radians(80)),box(),G) is None


def test_localizer_refuses_mismatched_source_or_stale_pose():
    out=BytesIO()
    Image.new("RGB", (640,360)).save(out,format="JPEG")
    history=PoseHistory()
    from dataclasses import replace
    from test_camera_footprint import terrain
    grid = replace(terrain(), origin_latitude_deg=30.2672, origin_longitude_deg=-97.7431)
    localizer=PersonLocalizer(history,G,lambda: grid)
    frame=CapturedFrame("webots-iris",1,None,100000,640,360,1.10,out.getvalue())
    assert localizer.estimate(frame,box()) is None
    from types import SimpleNamespace
    history.add_position(SimpleNamespace(time_boot_ms=1000,lat=302672000,lon=-977431000,relative_alt=25000),at_unix_ms=100000)
    history.add_attitude(SimpleNamespace(time_boot_ms=1000,roll=0,pitch=0,yaw=0),at_unix_ms=100010)
    assert localizer.estimate(frame,box()) is not None
    frame2=CapturedFrame("different-source",1,None,100000,640,360,1.10,out.getvalue())
    assert localizer.estimate(frame2,box()) is None


@pytest.mark.parametrize('slope', [.35, -.35, 0.])
def test_terrain_ray_matches_analytic_sloped_ground(slope):
    from app.vision.person_localization import project_terrain
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain(lambda n,w: slope*n)
    aircraft = terrain_pose(grid, alt=25)
    hit = project_terrain(aircraft, box(), G, grid)
    assert hit is not None
    n, w = grid.geo_to_local(hit.latitude_deg, hit.longitude_deg)
    # Ground z = slope*n, center ray z = 25.05 - tan(60)*(n-.32).
    expected = (25.05 + .32*math.tan(math.pi/3))/(slope+math.tan(math.pi/3))
    assert n == pytest.approx(expected, abs=1e-5)
    assert w == pytest.approx(0, abs=1e-5)
    assert (hit.method, hit.quality) == ('TERRAIN_RAYCAST', 'TERRAIN_ADJUSTED')
    flat = project_flat_ground(aircraft, box(), G)
    flat_n, _ = grid.geo_to_local(flat.latitude_deg, flat.longitude_deg)
    if slope != 0:
        assert abs(flat_n-expected) > 1
    else:
        assert flat_n == pytest.approx(expected, abs=.1)


def test_below_home_ray_and_east_rotation():
    from app.vision.person_localization import project_terrain
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain(lambda n,w: -min(max(n,0),24))
    aircraft = terrain_pose(grid, n=28, alt=-6, yaw=math.pi/2)
    hit = project_terrain(aircraft, box(), G, grid)
    assert hit is not None
    assert grid.geo_to_local(hit.latitude_deg, hit.longitude_deg) == pytest.approx(
        (28, -.32-18.05/math.tan(math.pi/3)), abs=1e-5)
    assert project_flat_ground(aircraft, box(), G) is None


def test_terrain_uses_first_ridge_hit():
    from app.vision.person_localization import project_terrain
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain(lambda n,w: 14. if n == 8 else 0.)
    hit = project_terrain(terrain_pose(grid, alt=18), box(), G, grid)
    assert hit is not None
    n, _ = grid.geo_to_local(hit.latitude_deg, hit.longitude_deg)
    # On the uphill ridge face z=3.5*(n-4), before the flat-ground hit.
    expected = (18.05 + .32*math.tan(math.pi/3) + 14)/(3.5+math.tan(math.pi/3))
    assert n == pytest.approx(expected, abs=1e-5)
    assert 4 < n < 8


def test_terrain_ray_refuses_clipped_box_horizon_and_outside_grid():
    from app.vision.person_localization import project_terrain
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain()
    assert project_terrain(terrain_pose(grid), box(y=300,h=60), G, grid) is None
    assert project_terrain(terrain_pose(grid,pitch=math.radians(80)), box(), G, grid) is None
    assert project_terrain(terrain_pose(grid,n=58), box(), G, grid) is None
    assert project_terrain(terrain_pose(grid,n=61), box(), G, grid) is None
    assert project_terrain(terrain_pose(grid,alt=0), box(), G, grid) is None


def test_single_person_ray_does_not_require_all_camera_corners_to_hit():
    from app.vision.person_localization import project_terrain
    from app.vision.camera_footprint import project_footprint
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain()
    aircraft = terrain_pose(grid,n=45)
    assert project_footprint(grid, aircraft, G) is None
    assert project_terrain(aircraft, box(y=240,h=60), G, grid) is not None


@pytest.mark.parametrize('yaw,pitch,roll', [(0,.1,.15),(1.2,-.1,-.12),(3.1,.15,0)])
def test_flat_terrain_matches_legacy_ray_with_attitude_and_pixel_offset(yaw,pitch,roll):
    from app.vision.person_localization import project_terrain
    from test_camera_footprint import terrain, pose as terrain_pose
    grid = terrain()
    aircraft = terrain_pose(grid,alt=25,yaw=yaw,pitch=pitch,roll=roll)
    bbox = box(x=400,y=150,w=20,h=80)
    flat = project_flat_ground(aircraft,bbox,G)
    hit = project_terrain(aircraft,bbox,G,grid)
    assert flat and hit
    assert grid.geo_to_local(hit.latitude_deg,hit.longitude_deg) == pytest.approx(
        grid.geo_to_local(flat.latitude_deg,flat.longitude_deg),abs=.15)
