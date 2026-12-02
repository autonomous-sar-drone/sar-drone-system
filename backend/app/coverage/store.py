"""Session-local observed cell bitmaps. All mutations belong to the event loop."""
from dataclasses import dataclass
import math
from uuid import uuid4

import numpy as np
from shapely import intersects_xy
from shapely.geometry import Polygon

from app.domain.models.mission_plan import MissionPlan
from app.geospatial.terrain_grid import _local_transformers
from app.vision.camera_footprint import TerrainCameraFootprint

TILE_SIZE = 128
TILE_BYTES = TILE_SIZE ** 2 // 8
TileKey = tuple[int, int]


@dataclass(frozen=True, slots=True)
class CoverageFrame:
    latitude: float
    longitude: float
    cell_size_m: float = 2.0

    def __post_init__(self):
        if (not all(map(math.isfinite, (self.latitude, self.longitude, self.cell_size_m))) or
                not -85 < self.latitude < 85 or not -180 < self.longitude < 180 or
                not 0.5 <= self.cell_size_m <= 20):
            raise ValueError('Invalid coverage frame or cell size (0.5–20 m)')

    def address(self, north: float, west: float) -> tuple[int, int, int]:
        row, col = math.floor(-north / self.cell_size_m), math.floor(-west / self.cell_size_m)
        tr, r = divmod(row, TILE_SIZE)
        tc, c = divmod(col, TILE_SIZE)
        return tr, tc, r * TILE_SIZE + c

    def geo_to_local(self, lat, lon):
        forward, _ = _local_transformers(self.latitude, self.longitude)
        east, north = forward.transform(lon, lat)
        return north, -east

    def local_to_geo(self, north, west):
        _, inverse = _local_transformers(self.latitude, self.longitude)
        lon, lat = inverse.transform(-west, north)
        return lat, lon

    def corners(self, key: TileKey) -> tuple[tuple[float, float], ...]:
        row, col = key
        span = TILE_SIZE * self.cell_size_m
        return tuple(tuple(reversed(self.local_to_geo(-r * span, -c * span)))
                     for r, c in ((row, col), (row, col+1), (row+1, col+1), (row+1, col)))


@dataclass(frozen=True)
class EligiblePlan:
    plan_id: str
    masks: dict[TileKey, int]
    count: int


def build_plan(frame: CoverageFrame, plan: MissionPlan) -> EligiblePlan:
    polygon = Polygon([frame.geo_to_local(p.latitude_deg, p.longitude_deg)
                       for p in plan.search_area.vertices])
    n0, w0, n1, w1 = polygon.bounds
    r0, c0, _ = frame.address(n1, w1)
    r1, c1, _ = frame.address(n0, w0)
    offsets = np.arange(TILE_SIZE) + .5
    masks = {}
    for r in range(r0, r1+1):
        for c in range(c0, c1+1):
            n = -(r*TILE_SIZE + offsets) * frame.cell_size_m
            w = -(c*TILE_SIZE + offsets) * frame.cell_size_m
            inside = intersects_xy(polygon, n[:, None], w[None, :])
            mask = int.from_bytes(np.packbits(inside.ravel(), bitorder='little').tobytes(), 'little')
            if mask:
                masks[r, c] = mask
    return EligiblePlan(plan.plan_id, masks, sum(mask.bit_count() for mask in masks.values()))


def observed_cells(frame: CoverageFrame, plan: EligiblePlan, history: dict[TileKey, int],
                   footprint: TerrainCameraFootprint) -> dict[TileKey, int]:
    grid = footprint.grid
    same_frame = (frame.latitude, frame.longitude) == (grid.origin_latitude_deg, grid.origin_longitude_deg)
    n0, w0, n1, w1 = footprint.bounds
    result = {}
    # Bounds only prune candidates. The actual observation test includes FOV and occlusion.
    for key, eligible in plan.masks.items():
        unseen = eligible & ~history.get(key, 0)
        if not unseen:
            continue
        r, c = key
        if same_frame:
            span = TILE_SIZE * frame.cell_size_m
            if (-r*span < n0 or -(r+1)*span > n1 or -c*span < w0 or -(c+1)*span > w1):
                continue
        bits = np.unpackbits(np.frombuffer(unseen.to_bytes(TILE_BYTES, 'little'), dtype=np.uint8), bitorder='little')
        indices = np.flatnonzero(bits)
        north = -(r*TILE_SIZE + indices//TILE_SIZE + .5) * frame.cell_size_m
        west = -(c*TILE_SIZE + indices%TILE_SIZE + .5) * frame.cell_size_m
        if not same_frame:
            lat, lon = frame.local_to_geo(north, west)
            forward, _ = _local_transformers(grid.origin_latitude_deg, grid.origin_longitude_deg)
            east, north = forward.transform(lon, lat)
            west = -east
        inside = (north >= n0) & (north <= n1) & (west >= w0) & (west <= w1)
        mask = 0
        for index, n, w in zip(indices[inside], north[inside], west[inside]):
            if footprint.observes(float(n), float(w)):
                mask |= 1 << int(index)
        if mask:
            result[key] = mask
    return result


class CoverageStore:
    def __init__(self, cell_size_m: float = 2.0):
        if not math.isfinite(cell_size_m) or not .5 <= cell_size_m <= 20:
            raise ValueError('SAR_COVERAGE_CELL_SIZE_M must be between 0.5 and 20')
        self.cell_size_m = cell_size_m
        self.session_id = str(uuid4())
        self.frame: CoverageFrame | None = None
        self.plan: EligiblePlan | None = None
        self.tiles: dict[TileKey, int] = {}
        self.generation = 0  # invalidates in-flight work when plan/history changes
        self.accumulating = False

    def anchor(self, latitude: float, longitude: float) -> None:
        if self.frame is None:
            self.frame = CoverageFrame(latitude, longitude, self.cell_size_m)

    def select(self, plan: EligiblePlan | None) -> None:
        if self.plan is plan:
            return
        self.plan = plan
        self.generation += 1
        self.accumulating = False

    @property
    def observed_count(self) -> int:
        return sum(mask.bit_count() for mask in self.tiles.values())

    @property
    def coverage_percent(self) -> float | None:
        if self.plan is None or not self.plan.count:
            return None
        count = sum((mask & self.tiles.get(key, 0)).bit_count() for key, mask in self.plan.masks.items())
        return round(100 * count / self.plan.count, 1)

    def merge(self, updates: dict[TileKey, int], generation: int) -> int:
        if generation != self.generation or self.plan is None:
            return 0
        added = 0
        for key, mask in updates.items():
            old = self.tiles.get(key, 0)
            new = mask & self.plan.masks.get(key, 0) & ~old
            if new:
                self.tiles[key] = old | new
                added += new.bit_count()
        return added

    def clear(self) -> None:
        self.tiles.clear()
        self.generation += 1
        self.accumulating = False
