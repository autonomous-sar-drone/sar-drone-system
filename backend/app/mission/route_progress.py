import logging
import math

from app.domain.models.mission_execution import RouteProgress
from app.domain.models.route import Waypoint
from app.domain.models.search_area import GeoPoint
from app.domain.models.telemetry import TelemetrySample
from app.geospatial.distance import geodesic_distance_m


logger = logging.getLogger(__name__)


class RouteProgressTracker:
    """Credit planned legs, independently of intermediate navigation commands."""

    def __init__(self, waypoints: tuple[Waypoint, ...], rejoin_tolerance_m: float):
        self._points = tuple(GeoPoint(p.latitude_deg, p.longitude_deg) for p in waypoints)
        self._tolerance = rejoin_tolerance_m
        self._completed: list[int] = []
        self._last_search_position: GeoPoint | None = None
        self._interrupted = False
        self._skipped = False

    def suspend(self) -> None:
        self._interrupted = True

    def _along_m(self, index: int, point: GeoPoint) -> float:
        start, end = self._points[index - 1:index + 1]
        length = geodesic_distance_m(start, end)
        if length <= 0:
            return 0.0
        a = geodesic_distance_m(start, point)
        b = geodesic_distance_m(end, point)
        along = (a * a + length * length - b * b) / (2 * length)
        return min(length, max(0.0, along)) if math.isfinite(along) else math.nan

    def observe(self, sample: TelemetrySample, waypoint_index: int, *,
                rejoin_target: Waypoint | None = None) -> None:
        point = GeoPoint(sample.latitude_deg, sample.longitude_deg)
        if self._interrupted and 0 < waypoint_index < len(self._points):
            # Recovery may finish ahead of the last searched position. Do not
            # turn that bypassed leg green just because its endpoint is reached.
            before = self._last_search_position
            if before is None:
                self._skipped = True
            else:
                # A confirmed terrain recovery may arrive within the normal
                # waypoint radius, rather than exactly at its intended target.
                # Compare the actual recovery destination, not that arrival error.
                destination = (GeoPoint(rejoin_target.latitude_deg, rejoin_target.longitude_deg)
                               if rejoin_target is not None else point)
                advance = self._along_m(waypoint_index, destination) - self._along_m(waypoint_index, before)
                if not math.isfinite(advance) or advance > self._tolerance:
                    self._skipped = True
                    logger.info("Route leg %s not credited: recovery advanced %.2f m",
                                waypoint_index, advance)
        self._interrupted = False
        self._last_search_position = point

    def reached(self, waypoint_index: int, sample: TelemetrySample) -> None:
        self.observe(sample, waypoint_index)
        if 0 < waypoint_index < len(self._points) and not self._skipped:
            self._completed.append(waypoint_index - 1)
        self._skipped = False

    def snapshot(self, waypoint_index: int, searching: bool) -> RouteProgress:
        total = max(0, len(self._points) - 1)
        active = waypoint_index - 1 if searching and 0 < waypoint_index <= total else None
        return RouteProgress(tuple(self._completed), active, total)
