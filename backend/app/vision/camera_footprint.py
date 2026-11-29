"""Capture-time camera footprint on mapped terrain, in north/west/up metres."""
from dataclasses import dataclass
from io import BytesIO
import math

from PIL import Image

from app.geospatial.terrain_grid import TerrainGrid
from app.vehicle.pose_history import AircraftPose, PoseHistory
from app.vision.camera_frame import CapturedFrame
from app.vision.camera_geometry import CameraGeometry, body_to_ned

Point3 = tuple[float, float, float]
Point2 = tuple[float, float]
MAX_RANGE_M = 500.0


def _dot(a: Point3, b: Point3) -> float:
    return sum(x * y for x, y in zip(a, b))


def _grid_crossings(start: float, delta: float, half: float, spacing: float):
    if abs(delta) < 1e-12:
        return
    a, b = sorted((start, start + delta))
    for i in range(math.floor((a + half) / spacing) + 1, math.ceil((b + half) / spacing)):
        yield (i * spacing - half - start) / delta


def first_terrain_hit(grid: TerrainGrid, origin: Point3, end: Point3) -> float | None:
    """First intersection along a finite segment, as a fraction of its length.

    On each grid cell the bilinear surface along a straight ray is quadratic.
    Check its interior minimum as well as endpoints so a ridge is not skipped.
    Both endpoints must be inside the validated grid.
    """
    if not all(map(math.isfinite, (*origin, *end))):
        return None
    n, w, z = origin
    dn, dw, dz = (b - a for a, b in zip(origin, end))

    def gap(t: float) -> float:
        return z + t * dz - grid.height_local(n + t * dn, w + t * dw)

    try:
        left = gap(0.0)
        gap(1.0)
        if left <= 0:
            return 0.0
        breaks = sorted({0.0, 1.0, *_grid_crossings(n, dn, grid.width_m / 2, grid.spacing_m),
                         *_grid_crossings(w, dw, grid.height_m / 2, grid.spacing_m)})
        for lo, hi in zip(breaks, breaks[1:]):
            right = gap(hi)
            if abs(right) < 1e-9:
                right = 0.0
            mid = gap((lo + hi) / 2)
            a = 2 * (left + right - 2 * mid)
            b = right - left - a
            # A positive quadratic coefficient can conceal an interior crossing.
            u = -b / (2 * a) if a > 0 else 1.0
            stop = u if 0 < u < 1 and (a * u + b) * u + left <= 0 else 1.0
            if stop < 1 or right <= 0:
                low, high = 0.0, stop
                for _ in range(24):
                    t = (low + high) / 2
                    if (a * t + b) * t + left > 0:
                        low = t
                    else:
                        high = t
                return lo + high * (hi - lo)
            left = right
    except ValueError:
        return None
    return None


@dataclass(frozen=True, slots=True)
class TerrainCameraFootprint:
    grid: TerrainGrid
    origin: Point3
    forward: Point3
    right: Point3
    down: Point3
    tan_h: float
    tan_v: float
    corners: tuple[Point2, ...]  # image TL, TR, BR, BL, not geographic NW order
    bounds: tuple[float, float, float, float]  # min north, min west, max north, max west

    def observes(self, north: float, west: float) -> bool:
        """Test a cell centre against the camera frustum and mapped-ground occlusion."""
        if not (self.bounds[0] <= north <= self.bounds[2] and self.bounds[1] <= west <= self.bounds[3]):
            return False
        try:
            ground = self.grid.height_local(north, west)
        except ValueError:
            return False
        target = (north, west, ground)
        delta = tuple(b - a for a, b in zip(self.origin, target))
        depth = _dot(delta, self.forward)
        if (depth <= 0 or math.hypot(*delta[:2]) > MAX_RANGE_M or
                abs(_dot(delta, self.right)) > depth * self.tan_h or
                abs(_dot(delta, self.down)) > depth * self.tan_v):
            return False
        hit = first_terrain_hit(self.grid, self.origin, target)
        return hit is not None and hit >= 1 - 1e-6


def project_footprint(grid: TerrainGrid, pose: AircraftPose,
                      geometry: CameraGeometry) -> TerrainCameraFootprint | None:
    return project_footprint_diagnostic(grid, pose, geometry)[0]


def project_footprint_diagnostic(grid: TerrainGrid, pose: AircraftPose,
                                 geometry: CameraGeometry) -> tuple[TerrainCameraFootprint | None, str | None]:
    if not all(map(math.isfinite, (pose.latitude_deg, pose.longitude_deg, pose.relative_altitude_m,
                                   pose.roll_rad, pose.pitch_rad, pose.yaw_rad))):
        return None, "nonfinite_pose"

    def rotate(x: float, y: float, z: float) -> Point3:
        n, e, d = body_to_ned(x, y, z, pose)
        return n, -e, -d

    try:
        n, w = grid.geo_to_local(pose.latitude_deg, pose.longitude_deg)
        if pose.relative_altitude_m <= grid.height_local(n, w):
            return None, "aircraft_at_or_below_ground"
        mount = rotate(geometry.mount_forward_m, -geometry.mount_left_m, -geometry.mount_up_m)
        origin = (n + mount[0], w + mount[1], pose.relative_altitude_m + mount[2])
        if origin[2] <= grid.height_local(*origin[:2]):
            return None, "camera_at_or_below_ground"
    except ValueError:
        return None, "pose_outside_terrain"
    angle = math.radians(geometry.pitch_down_deg)
    ca, sa = math.cos(angle), math.sin(angle)
    forward, right, down = rotate(ca, 0, sa), rotate(0, 1, 0), rotate(-sa, 0, ca)
    th = math.tan(geometry.horizontal_fov_rad / 2)
    tv = th * geometry.image_height_px / geometry.image_width_px
    rays = [tuple(f + x * r + y * d for f, r, d in zip(forward, right, down))
            for x, y in ((-th, -tv), (th, -tv), (th, tv), (-th, tv))]
    if any(ray[2] >= -1e-5 for ray in rays):
        return None, "camera_horizon"  # no partial extrapolation
    corners = []
    for ray in rays:
        # Limit to the known grid and maximum horizontal range before raycasting.
        horizontal = math.hypot(*ray[:2])
        depth = MAX_RANGE_M / max(horizontal, 1e-8)
        for start, component, half in zip(origin[:2], ray[:2], (grid.width_m / 2, grid.height_m / 2)):
            if abs(component) > 1e-12:
                depth = min(depth, (math.copysign(half, component) - start) / component)
        # Vertical rays also need a finite bottom; the local altitude bound is conservative.
        depth = min(depth, 1000 / -ray[2])
        if depth <= 0:
            return None, "ray_outside_terrain"
        end = tuple(a + depth * d for a, d in zip(origin, ray))
        hit = first_terrain_hit(grid, origin, end)
        if hit is None or hit <= 0:
            return None, "ray_no_terrain_hit"
        corners.append(tuple(a + hit * depth * d for a, d in zip(origin[:2], ray[:2])))

    # Bounds must include possible interior ground hits, not just the four corner
    # hits (which can be on a nearer ridge). Only inspect nodes within ray range.
    def node_range(start: float, half: float, count: int):
        return (max(0, math.floor((start - MAX_RANGE_M + half) / grid.spacing_m)),
                min(count, math.ceil((start + MAX_RANGE_M + half) / grid.spacing_m) + 1))
    i0, i1 = node_range(origin[0], grid.width_m / 2, len(grid.heights[0]))
    j0, j1 = node_range(origin[1], grid.height_m / 2, len(grid.heights))
    floor = min(min(row[i0:i1]) for row in grid.heights[j0:j1])
    max_depth = (origin[2] - floor) / min(-ray[2] for ray in rays)
    bounds = tuple(
        origin[axis] + sign * min(MAX_RANGE_M, max(0., max(sign * ray[axis] for ray in rays) * max_depth))
        for sign in (-1, 1) for axis in (0, 1)
    )
    return TerrainCameraFootprint(grid, origin, forward, right, down, th, tv, tuple(corners), bounds), None


def capture_pose(frame: CapturedFrame, history: PoseHistory, geometry: CameraGeometry,
                 grid: TerrainGrid | None, *, now_unix_ms: int) -> tuple[AircraftPose | None, str | None]:
    if grid is None:
        return None, 'terrain_unavailable'
    if (frame.source_id != geometry.source_id or
            (frame.width, frame.height) != (geometry.image_width_px, geometry.image_height_px) or
            (frame.horizontal_fov_rad is not None and
             abs(frame.horizontal_fov_rad - geometry.horizontal_fov_rad) > .002)):
        return None, 'camera_calibration_mismatch'
    age = now_unix_ms - frame.capture_unix_ms
    if not -100 <= age <= 1000:
        return None, f'frame_age={age}ms'
    return history.lookup_at_capture(frame.capture_unix_ms, allow_below_home=True)


def project_frame(frame: CapturedFrame, grid: TerrainGrid, pose: AircraftPose,
                  geometry: CameraGeometry) -> tuple[TerrainCameraFootprint | None, str | None]:
    try:
        with Image.open(BytesIO(frame.jpeg_bytes)) as image:
            if image.format != 'JPEG' or image.size != (frame.width, frame.height):
                return None, 'frame_format_or_dimensions'
            image.load()
    except (OSError, ValueError, Image.DecompressionBombError):
        return None, 'frame_decode_failed'
    return project_footprint_diagnostic(grid, pose, geometry)


def footprint_at_capture(frame: CapturedFrame, history: PoseHistory, geometry: CameraGeometry,
                         grid: TerrainGrid | None, *, now_unix_ms: int) -> TerrainCameraFootprint | None:
    pose, _ = capture_pose(frame, history, geometry, grid, now_unix_ms=now_unix_ms)
    return project_frame(frame, grid, pose, geometry)[0] if pose is not None else None


async def log_live_footprints(receiver, history: PoseHistory, geometry: CameraGeometry,
                              ready_grid, camera_ready) -> None:
    """Opt-in diagnostic; never used to authorize flight or count coverage."""
    import asyncio
    import logging
    import time

    log = logging.getLogger('uvicorn.error')
    previous = None
    while True:
        await asyncio.sleep(1)
        frame = receiver.latest()
        grid = ready_grid()
        footprint, reason = None, 'camera_not_ready'
        if frame is not None and camera_ready():
            pose, reason = capture_pose(frame, history, geometry, grid, now_unix_ms=time.time_ns() // 1_000_000)
            if pose is not None:
                footprint, reason = project_frame(frame, grid, pose, geometry)
        if footprint is None:
            category = reason.split('=')[0] if reason else 'unknown'
            if previous != category:
                log.info('Footprint unavailable: %s', reason)
            previous = category
            continue
        key = (frame.source_id, frame.frame_id, frame.capture_unix_ms)
        if key == previous:
            continue
        previous = key
        log.info('Footprint frame=%s camera=(%.2f, %.2f, %.2f) AGL=%.2f corners(N,W)=%s',
                 frame.frame_id, *footprint.origin,
                 footprint.origin[2] - grid.height_local(*footprint.origin[:2]),
                 [(round(n, 2), round(w, 2)) for n, w in footprint.corners])
