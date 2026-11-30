"""Estimate the ground contact point of a pedestrian from a calibrated camera.

Camera local +X points forward, +Y left, +Z up in the installed Webots Iris.
Aircraft frame is MAVLink FRD: forward, right, down. Earth frame is NED.
The terrain surface is home-relative. The result remains an estimate,
not a measured person GPS fix.
"""
from collections.abc import Callable
from dataclasses import dataclass
import logging
import math
from app.domain.models.detection import EstimatedPersonLocation, PixelBoundingBox
from app.geospatial.terrain_grid import TerrainGrid
from app.vehicle.pose_history import AircraftPose, PoseHistory
from app.vision.camera_footprint import first_terrain_hit
from app.vision.camera_frame import CapturedFrame
from app.vision.camera_geometry import CameraGeometry, body_to_ned

EARTH_RADIUS_M = 6378137.0
MAX_GROUND_DISTANCE_M = 500.0


def _box_ray(pose: AircraftPose, box: PixelBoundingBox, geometry: CameraGeometry
             ) -> tuple[tuple[float, float, float], tuple[float, float, float]] | None:
    if not all(map(math.isfinite, (pose.latitude_deg, pose.longitude_deg, pose.relative_altitude_m,
                                   pose.roll_rad, pose.pitch_rad, pose.yaw_rad))):
        return None
    if (box.frame_width_px != geometry.image_width_px or
            box.frame_height_px != geometry.image_height_px):
        return None
    # If lower image boundary cuts off feet, the box bottom is not a reliable
    # ground contact point; never make up a coordinate from its center.
    if box.y_px + box.height_px >= box.frame_height_px - 1:
        return None
    w, h = box.frame_width_px, box.frame_height_px
    fx = (w / 2) / math.tan(geometry.horizontal_fov_rad / 2)
    fy = fx  # square camera pixels: FOV derives from aspect ratio
    px = (box.x_px + box.width_px / 2 - w / 2) / fx
    py = (box.y_px + box.height_px - h / 2) / fy

    angle = math.radians(geometry.pitch_down_deg)
    ca, sa = math.cos(angle), math.sin(angle)
    # In body FRD the camera optical ray is +X at zero mount pitch;
    # pixel right is +Y and pixel down is +Z.
    rx = ca - py * sa
    ry = px
    rz = sa + py * ca
    ray_n, ray_e, ray_d = body_to_ned(rx, ry, rz, pose)
    mount_n, mount_e, mount_d = body_to_ned(
        geometry.mount_forward_m, -geometry.mount_left_m, -geometry.mount_up_m, pose,
    )
    if ray_d <= 1e-5:
        return None
    return (mount_n, mount_e, mount_d), (ray_n, ray_e, ray_d)


def project_flat_ground(
    pose: AircraftPose, box: PixelBoundingBox, geometry: CameraGeometry,
) -> EstimatedPersonLocation | None:
    # Retained only for comparison diagnostics, not a runtime fallback.
    if pose.relative_altitude_m <= 0:
        return None
    ray = _box_ray(pose, box, geometry)
    if ray is None:
        return None
    (mount_n, mount_e, mount_d), (ray_n, ray_e, ray_d) = ray
    distance_along_ray = (pose.relative_altitude_m - mount_d) / ray_d
    if distance_along_ray <= 0:
        return None
    north = mount_n + distance_along_ray * ray_n
    east = mount_e + distance_along_ray * ray_e
    if math.hypot(north, east) > MAX_GROUND_DISTANCE_M:
        return None
    lat = pose.latitude_deg + math.degrees(north / EARTH_RADIUS_M)
    cos_lat = math.cos(math.radians(pose.latitude_deg))
    if abs(cos_lat) < 1e-6:
        return None
    lon = pose.longitude_deg + math.degrees(east / (EARTH_RADIUS_M * cos_lat))
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    return EstimatedPersonLocation(lat, lon, "FLAT_GROUND_APPROXIMATION", "APPROXIMATE")


def project_terrain(pose: AircraftPose, box: PixelBoundingBox, geometry: CameraGeometry,
                    grid: TerrainGrid) -> EstimatedPersonLocation | None:
    ray = _box_ray(pose, box, geometry)
    if ray is None:
        return None
    (mn, me, md), (rn, re, rd) = ray
    try:
        n, w = grid.geo_to_local(pose.latitude_deg, pose.longitude_deg)
        if pose.relative_altitude_m <= grid.height_local(n, w):
            return None
        origin = (n + mn, w - me, pose.relative_altitude_m - md)
        if origin[2] <= grid.height_local(*origin[:2]):
            return None
        direction = (rn, -re, -rd)
        # Clip to mapped terrain; never extrapolate a surface beyond its edge.
        depth = min(MAX_GROUND_DISTANCE_M / max(math.hypot(rn, re), 1e-8), 1000 / rd)
        for start, component, half in zip(origin[:2], direction[:2],
                                           (grid.width_m / 2, grid.height_m / 2)):
            if abs(component) > 1e-12:
                depth = min(depth, (math.copysign(half, component) - start) / component)
        if depth <= 0:
            return None
        end = tuple(a + depth * d for a, d in zip(origin, direction))
        hit = first_terrain_hit(grid, origin, end)
        if hit is None or hit <= 0:
            return None
        north, west = (a + hit * depth * d for a, d in zip(origin[:2], direction[:2]))
        if math.hypot(north - n, west - w) > MAX_GROUND_DISTANCE_M:
            return None
        lat, lon = grid.local_to_geo(north, west)
        return EstimatedPersonLocation(lat, lon, "TERRAIN_RAYCAST", "TERRAIN_ADJUSTED")
    except ValueError:
        return None


@dataclass(frozen=True, slots=True)
class LocalizationCapture:
    pose: AircraftPose | None
    grid: TerrainGrid | None
    reason: str | None = None


class PersonLocalizer:
    def __init__(self, history: PoseHistory, geometry: CameraGeometry,
                 ready_grid: Callable[[], TerrainGrid | None] = lambda: None, *, debug: bool = False):
        self.history = history
        self.geometry = geometry
        self.ready_grid = ready_grid
        self.debug = debug

    def capture(self, frame: CapturedFrame) -> LocalizationCapture:
        if (frame.source_id != self.geometry.source_id or
                (frame.width, frame.height) != (self.geometry.image_width_px, self.geometry.image_height_px) or
                frame.horizontal_fov_rad is None or
                abs(frame.horizontal_fov_rad - self.geometry.horizontal_fov_rad) > .002):
            return LocalizationCapture(None, None, "camera_calibration_mismatch")
        grid = self.ready_grid()
        pose, reason = self.history.lookup_at_capture(frame.capture_unix_ms, allow_below_home=grid is not None)
        if pose is not None and grid is not None:
            try:
                if pose.relative_altitude_m <= grid.height_geo(pose.latitude_deg, pose.longitude_deg):
                    return LocalizationCapture(None, grid, "aircraft_at_or_below_ground")
            except ValueError:
                # A positive-altitude aircraft marker is still useful outside the DEM.
                if pose.relative_altitude_m <= 0:
                    return LocalizationCapture(None, grid, "pose_outside_terrain")
        return LocalizationCapture(pose, grid, reason)

    def estimate(self, frame: CapturedFrame, box: PixelBoundingBox) -> EstimatedPersonLocation | None:
        return self.estimate_from_capture(frame, box, self.capture(frame))

    def estimate_from_capture(self, frame: CapturedFrame, box: PixelBoundingBox,
                              capture: LocalizationCapture) -> EstimatedPersonLocation | None:
        pose, grid = capture.pose, capture.grid
        location = project_terrain(pose, box, self.geometry, grid) if pose is not None and grid is not None else None
        if self.debug:
            try:
                self._log_comparison(frame, box, capture, location)
            except Exception:
                logging.getLogger("uvicorn.error").exception("Person localization comparison failed")
        return location

    def _log_comparison(self, frame, box, capture, location):
        pose, grid = capture.pose, capture.grid
        flat = project_flat_ground(pose, box, self.geometry) if pose is not None else None

        def coords(loc):
            return (round(loc.latitude_deg, 8), round(loc.longitude_deg, 8)) if loc else None

        def local(loc):
            return grid.geo_to_local(loc.latitude_deg, loc.longitude_deg) if grid is not None and loc else None

        flat_nw, terrain_nw = local(flat), local(location)
        shift = round(math.dist(flat_nw, terrain_nw), 2) if flat_nw and terrain_nw else None
        ground = round(grid.height_local(*terrain_nw), 2) if terrain_nw else None
        logging.getLogger("uvicorn.error").info(
            "Person location frame=%s capture_ms=%s flat=%s terrain=%s flat_NW=%s terrain_NW=%s "
            "shift_m=%s ground_home_m=%s result=%s",
            frame.frame_id, frame.capture_unix_ms, coords(flat), coords(location),
            tuple(round(v, 2) for v in flat_nw) if flat_nw else None,
            tuple(round(v, 2) for v in terrain_nw) if terrain_nw else None,
            shift, ground,
            "terrain" if location else capture.reason or ("terrain_unavailable" if grid is None else "no_valid_ray_hit"),
        )
