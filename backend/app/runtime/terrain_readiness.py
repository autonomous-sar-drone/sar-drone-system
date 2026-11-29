import asyncio
import logging
import math
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal, Protocol

from app.domain.models.telemetry import TelemetrySample
from app.domain.models.vehicle_status import HomePosition, VehicleStatus
from app.geospatial.terrain_grid import TerrainGrid
from app.geospatial.terrain_provider import TerrainProvider, prepare_simulator_terrain
from app.mission.rtl_safety import safe_home_relative_rtl_altitude
from app.runtime.telemetry_hub import TelemetryHub

logger = logging.getLogger(__name__)
HOME_TIMEOUT_S = 6.0
HOME_HORIZONTAL_TOLERANCE_M = 3.0
HOME_VERTICAL_TOLERANCE_M = 1.0
PLAN_MARGIN_M = 10.0


@dataclass(frozen=True)
class TerrainStatus:
    state: Literal['PREPARING', 'READY', 'UNAVAILABLE']
    message: str | None = None

    def wire(self) -> dict[str, str | None]:
        return {"state": self.state, "message": self.message}


PREPARING = TerrainStatus('PREPARING')
READY = TerrainStatus('READY')


def unavailable(message: str) -> TerrainStatus:
    return TerrainStatus('UNAVAILABLE', message)


def fresh(sample: TelemetrySample | None, max_age_s: float) -> bool:
    if sample is None or sample.timestamp_utc.tzinfo is None:
        return False
    age = (datetime.now(timezone.utc) - sample.timestamp_utc).total_seconds()
    return (0 <= age <= max_age_s and
            all(map(math.isfinite, (sample.latitude_deg, sample.longitude_deg,
                                    sample.relative_altitude_m))) and
            -90 < sample.latitude_deg < 90 and -180 < sample.longitude_deg < 180 and
            (sample.latitude_deg != 0 or sample.longitude_deg != 0))


def mapped_agl(grid: TerrainGrid | None, sample: TelemetrySample,
               max_age_s: float) -> float | None:
    if grid is None or not fresh(sample, max_age_s):
        return None
    try:
        altitude = sample.relative_altitude_m - grid.height_geo(sample.latitude_deg, sample.longitude_deg)
    except ValueError:
        return None
    # Small negative readings at touchdown are measurement noise, not negative AGL.
    return max(0.0, altitude) if math.isfinite(altitude) and altitude >= -0.5 else None


class GeographicPoint(Protocol):
    latitude_deg: float
    longitude_deg: float


def validate_envelope(grid: TerrainGrid, points: Iterable[GeographicPoint],
                      margin_m: float = PLAN_MARGIN_M) -> None:
    # The prepared grid is a completely validated rectangle. Its inset is convex,
    # so all polygon interiors and straight local flight/RTL segments stay inside it.
    for point in points:
        north, west = grid.geo_to_local(point.latitude_deg, point.longitude_deg)
        if not (abs(north) <= grid.width_m / 2 - margin_m and
                abs(west) <= grid.height_m / 2 - margin_m):
            raise ValueError('Search area or flight path exceeds the prepared terrain safety margin')


class TerrainReadiness:
    def __init__(self, hub: TelemetryHub, *, get_home: Callable[[], HomePosition | None],
                 get_vehicle_status: Callable[[], VehicleStatus], request_home: Callable[[], None],
                 gps_fix_valid: Callable[[], bool],
                 can_prepare: Callable[[], bool], simulator_path: str | None,
                 catalog_path: str | None, home_datum: str | None, max_age_s: float,
                 rtl_limits: tuple[float, float, float]):
        self.hub = hub
        self.get_home = get_home
        self.get_vehicle_status = get_vehicle_status
        self.request_home = request_home
        self.gps_fix_valid = gps_fix_valid
        self.can_prepare = can_prepare
        self.simulator_path = simulator_path
        self.catalog_path = catalog_path
        self.home_datum = home_datum
        self.max_age_s = max_age_s
        self.rtl_limits = rtl_limits
        self.grid: TerrainGrid | None = None
        self.rtl_altitude_m: float | None = None
        self._prepared_home: HomePosition | None = None
        self._attempted_home: HomePosition | None = None
        self._result = PREPARING
        self._started_s = time.monotonic()
        self._task: asyncio.Task | None = None

    def _home_matches(self, grid: TerrainGrid, home: HomePosition, original: HomePosition | None) -> bool:
        if original is None:
            return False
        try:
            north, west = grid.geo_to_local(home.latitude_deg, home.longitude_deg)
            return (math.hypot(north, west) <= HOME_HORIZONTAL_TOLERANCE_M and
                    abs(home.altitude_msl_m - original.altitude_msl_m) <= HOME_VERTICAL_TOLERANCE_M and
                    abs(grid.height_local(north, west)) <= HOME_VERTICAL_TOLERANCE_M)
        except ValueError:
            return False

    def _valid_home(self) -> HomePosition | None:
        status = self.get_vehicle_status()
        home = self.get_home()
        if (status is None or not status.connected or not self.gps_fix_valid() or home is None or
                not 0 <= time.monotonic() - home.received_s <= HOME_TIMEOUT_S or
                not all(map(math.isfinite, (home.latitude_deg, home.longitude_deg, home.altitude_msl_m))) or
                not -85 < home.latitude_deg < 85 or not -180 < home.longitude_deg < 180 or
                (home.latitude_deg == 0 and home.longitude_deg == 0)):
            return None
        return home

    def valid_home(self) -> HomePosition | None:
        return self._valid_home()

    @property
    def status(self) -> TerrainStatus:
        if self._result.state == 'UNAVAILABLE':
            return self._result
        home = self._valid_home()
        sample = self.hub.latest
        if home is None or not fresh(sample, self.max_age_s):
            if self.grid is None and time.monotonic() - self._started_s < 10:
                return PREPARING
            return unavailable('Waiting for a valid aircraft home position and GPS. Flight cannot start.')
        if self.grid is None:
            if self.get_vehicle_status().armed:
                return unavailable("Terrain must be prepared before the aircraft is armed.")
            return self._result
        if not self._home_matches(self.grid, home, self._prepared_home):
            return unavailable('Aircraft home no longer matches the prepared terrain. Flight cannot start.')
        try:
            self.grid.height_geo(sample.latitude_deg, sample.longitude_deg)
        except ValueError:
            return unavailable('Aircraft position is outside the prepared terrain. Flight cannot start.')
        return READY

    def ready_grid(self) -> TerrainGrid | None:
        return self.grid if self.status == READY else None

    def agl(self, sample: TelemetrySample) -> float | None:
        return mapped_agl(self.ready_grid(), sample, self.max_age_s)

    async def wait_for_change(self, previous: TerrainStatus) -> TerrainStatus:
        while self.status == previous:
            await asyncio.sleep(0.2)
        return self.status

    def _prepare(self, home: HomePosition) -> tuple[TerrainGrid, float]:
        if self.simulator_path and self.catalog_path:
            raise ValueError('Configure either simulator terrain or a local DEM catalog, not both')
        if self.catalog_path:
            if self.home_datum != 'NAVD88':
                raise ValueError('Field home altitude datum must be verified as NAVD88 before deployment')
            grid = TerrainProvider(self.catalog_path).prepare(home.latitude_deg, home.longitude_deg)
        elif self.simulator_path:
            grid = prepare_simulator_terrain(self.simulator_path, home.latitude_deg, home.longitude_deg)
        else:
            raise ValueError('No local terrain catalog or simulator grid configured')
        if abs(grid.origin_ground_elevation_dem_m - home.altitude_msl_m) > 2:
            raise ValueError('Aircraft home elevation does not agree with the mapped ground elevation')
        if not self._home_matches(grid, home, home):
            raise ValueError('Aircraft home does not align with the mapped launch surface')
        return grid, safe_home_relative_rtl_altitude(grid, *self.rtl_limits)

    async def refresh(self) -> None:
        home = self._valid_home()
        sample = self.hub.latest
        if home is None or not fresh(sample, self.max_age_s):
            return
        if self.grid is not None and self._home_matches(self.grid, home, self._prepared_home):
            return
        status = self.get_vehicle_status()
        if status.armed or not self.can_prepare():
            return
        # Do not repeatedly parse an invalid catalog or hash gigabytes after a failure.
        attempted = self._attempted_home
        if (attempted is not None and self._result.state == 'UNAVAILABLE' and
                abs(home.latitude_deg - attempted.latitude_deg) < 0.00002 and
                abs(home.longitude_deg - attempted.longitude_deg) < 0.00002 and
                abs(home.altitude_msl_m - attempted.altitude_msl_m) <= 1):
            return
        self.grid = None
        self.rtl_altitude_m = None
        self._result = PREPARING
        self._attempted_home = home
        try:
            preparation = asyncio.create_task(asyncio.to_thread(self._prepare, home))
            try:
                while not preparation.done():
                    await asyncio.wait({preparation}, timeout=1)
                    if not preparation.done() and self.get_vehicle_status().connected:
                        self.request_home()
                grid, rtl = preparation.result()
            finally:
                if not preparation.done():
                    preparation.cancel()
                    await asyncio.gather(preparation, return_exceptions=True)
        except Exception as exc:
            logger.warning('Terrain preparation failed: %s', exc)
            self._result = unavailable(f'Terrain data is unavailable: {exc}. Check local terrain configuration and restart.')
            return
        current = self._valid_home()
        if (current is None or self.get_vehicle_status().armed or not self.can_prepare() or
                not self._home_matches(grid, current, home)):
            # Never replace the coordinate reference underneath an active execution.
            self._result = PREPARING
            return
        self.grid, self.rtl_altitude_m, self._prepared_home = grid, rtl, home
        self._result = READY
        logger.info('Terrain ready: %s, %.0f x %.0f m', grid.scenario_id, grid.width_m, grid.height_m)

    async def confirm_after_arm(self) -> bool:
        # ArduPilot can update home when arming. Confirm a newly received home before takeoff.
        requested = time.monotonic()
        try:
            self.request_home()
        except Exception:
            logger.exception("Could not confirm aircraft home after arming")
            return False
        deadline = requested + 3
        while time.monotonic() < deadline:
            home = self._valid_home()
            if home is not None and home.received_s >= requested:
                if self.grid is None or not self._home_matches(self.grid, home, self._prepared_home):
                    return False
                if self.ready_grid() is not None:
                    return True
            await asyncio.sleep(0.1)
        return False

    async def _run(self) -> None:
        while True:
            if self.get_vehicle_status() is not None and self.get_vehicle_status().connected:
                try:
                    self.request_home()
                    await self.refresh()
                except Exception:
                    logger.exception('Terrain readiness update failed')
            await asyncio.sleep(1)

    def start(self) -> None:
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
