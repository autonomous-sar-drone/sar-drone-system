from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import rasterio
from pyproj import CRS
from rasterio.transform import array_bounds, from_origin
from rasterio.warp import Resampling, reproject, transform_bounds
from rasterio.windows import Window, from_bounds

from app.geospatial.terrain_grid import TerrainGrid, _local_transformers


GRID_SPACING_M = 4
DEFAULT_RADIUS_M = 2500
MAX_RADIUS_M = 4000
WARP_BLOCK_PX = 1024
MAX_SOURCE_WINDOW_PIXELS = 8_000_000
CATALOG_FORMAT = "sar-terrain-catalog-v1"


class TerrainPreparationError(ValueError):
    pass


def _sha256(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def _local_file(root: Path, relative: str) -> Path:
    if not isinstance(relative, str) or Path(relative).is_absolute():
        raise TerrainPreparationError("Terrain catalog must reference local GeoTIFF files")
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path.suffix.lower() not in (".tif", ".tiff"):
        raise TerrainPreparationError("Terrain catalog must reference local GeoTIFF files")
    return path


def _validate_source(source: dict) -> None:
    # Source quality is supplied from reviewed product metadata, not inferred from pixels.
    if not isinstance(source, dict) or source.get("bare_earth") is not True:
        raise TerrainPreparationError("Terrain source must be a documented bare-earth DEM")
    for key in ("collection_id", "metadata_reference", "geoid_model"):
        if not isinstance(source.get(key), str) or not source[key].strip():
            raise TerrainPreparationError(f"Terrain source is missing {key}")
    if source.get("vertical_datum") != "NAVD88" or source.get("vertical_units") != "metre":
        raise TerrainPreparationError("Terrain source must use NAVD88 elevations in metres")
    for key, limit in (("source_resolution_m", 1.0), ("vertical_rmse_m", 0.10)):
        value = source.get(key)
        if (isinstance(value, bool) or not isinstance(value, (int, float))
                or not math.isfinite(value) or not 0 < value <= limit):
            raise TerrainPreparationError(f"Terrain source does not meet {key} <= {limit}")


def _validate_raster(dataset) -> None:
    if (dataset.driver != "GTiff" or dataset.count != 1 or dataset.crs is None
            or not dataset.crs.is_projected or dataset.width < 2 or dataset.height < 2):
        raise TerrainPreparationError("Expected a projected single-band elevation GeoTIFF")
    crs = CRS.from_user_input(dataset.crs)
    if crs.is_compound and (len(crs.sub_crs_list) != 2 or crs.sub_crs_list[1].to_epsg() != 5703):
        raise TerrainPreparationError("Embedded vertical CRS is not NAVD88 metres")
    if any(abs(axis.unit_conversion_factor - 1) > 1e-9 for axis in crs.axis_info[:2]):
        raise TerrainPreparationError("DEM horizontal coordinates must use metres")
    transform = dataset.transform
    if (transform.b != 0 or transform.d != 0 or not 0 < transform.a <= 1.01
            or not 0 < -transform.e <= 1.01):
        raise TerrainPreparationError("DEM must have north-up pixels of 1 metre or finer")
    if dataset.scales[0] != 1 or dataset.offsets[0] != 0:
        raise TerrainPreparationError("Scaled elevation bands are not supported")
    if dataset.units[0] and dataset.units[0].lower() not in ("m", "meter", "meters", "metre", "metres"):
        raise TerrainPreparationError("DEM vertical units must be metres")
    if len(dataset.files) != 1:
        raise TerrainPreparationError("DEM must be self-contained; external raster sidecars are unsupported")


def _bounds(bounds) -> tuple[float, float, float, float]:
    values = tuple(float(v) for v in bounds)
    if (len(values) != 4 or not all(math.isfinite(v) for v in values)
            or not -180 <= values[0] < values[2] <= 180
            or not -90 <= values[1] < values[3] <= 90):
        raise TerrainPreparationError("Invalid geographic bounds")
    return values


def _intersects(a, b) -> bool:
    return a[0] < b[2] and a[2] > b[0] and a[1] < b[3] and a[3] > b[1]


def build_catalog(root: Path, source: dict) -> Path:
    """Provision a catalog of one reviewed, vertically compatible collection."""
    _validate_source(source)
    root = root.resolve()
    if not root.is_dir():
        raise TerrainPreparationError("Terrain directory does not exist")
    tiles = []
    try:
        with rasterio.Env(PROJ_NETWORK="OFF"):
            for path in sorted(root.rglob("*")):
                if not path.is_file() or path.suffix.lower() not in (".tif", ".tiff"):
                    continue
                relative = path.relative_to(root).as_posix()
                path = _local_file(root, relative)
                with rasterio.open(path) as dataset:
                    _validate_raster(dataset)
                    bounds = _bounds(transform_bounds(CRS.from_user_input(dataset.crs).to_2d(), "EPSG:4326", *dataset.bounds))
                tiles.append({"path": relative, "bounds_lonlat": bounds, "sha256": _sha256(path)})
    except (OSError, rasterio.errors.RasterioError) as exc:
        raise TerrainPreparationError(f"Cannot index local DEM: {exc}") from exc
    if not tiles:
        raise TerrainPreparationError("No local DEM tiles found")
    destination = root / "terrain_catalog.json"
    temporary = destination.with_suffix(".tmp")
    temporary.write_text(json.dumps({"format": CATALOG_FORMAT, "source": source, "tiles": tiles},
                                    indent=2), encoding="utf-8")
    temporary.replace(destination)
    return destination


@dataclass(frozen=True)
class TerrainTile:
    path: Path
    bounds_lonlat: tuple[float, float, float, float]
    sha256: str


class TerrainProvider:
    def __init__(self, catalog_path: str | Path) -> None:
        path = Path(catalog_path).resolve()
        try:
            catalog = json.loads(path.read_text(encoding="utf-8"))
            if catalog["format"] != CATALOG_FORMAT:
                raise TerrainPreparationError("Unsupported terrain catalog format")
            _validate_source(catalog["source"])
            self.source = catalog["source"]
            self.tiles = tuple(TerrainTile(_local_file(path.parent, item["path"]),
                                           _bounds(item["bounds_lonlat"]), item["sha256"])
                               for item in catalog["tiles"])
            if (not self.tiles or len({tile.path for tile in self.tiles}) != len(self.tiles)
                    or any(not isinstance(tile.sha256, str) or len(tile.sha256) != 64
                           or any(c not in "0123456789abcdef" for c in tile.sha256)
                           for tile in self.tiles)):
                raise TerrainPreparationError("Invalid terrain catalog tile entries")
        except (OSError, KeyError, TypeError, ValueError) as exc:
            if isinstance(exc, TerrainPreparationError):
                raise
            raise TerrainPreparationError(f"Cannot load local terrain catalog: {exc}") from exc

    def prepare(self, latitude_deg: float, longitude_deg: float,
                radius_m: int = DEFAULT_RADIUS_M) -> TerrainGrid:
        if (not math.isfinite(latitude_deg) or not -85 < latitude_deg < 85
                or not math.isfinite(longitude_deg) or not -180 < longitude_deg < 180):
            raise TerrainPreparationError("Invalid home GPS position")
        if (isinstance(radius_m, bool) or not isinstance(radius_m, int)
                or not GRID_SPACING_M <= radius_m <= MAX_RADIUS_M or radius_m % GRID_SPACING_M):
            raise TerrainPreparationError("Terrain radius must be a multiple of 4 m, up to 4000 m")
        # Validate a continuous 1 m mosaic before taking the existing 4 m grid samples.
        # Pixel centres include the home and both edges of the requested square.
        to_local, _ = _local_transformers(latitude_deg, longitude_deg)
        crs = to_local.target_crs
        size = 2 * radius_m + 1
        transform = from_origin(-radius_m - 0.5, radius_m + 0.5, 1, 1)
        local_bounds = array_bounds(size, size, transform)
        try:
            with rasterio.Env(PROJ_NETWORK="OFF"):
                bounds = _bounds(transform_bounds(crs, "EPSG:4326", *local_bounds))
                selected = [tile for tile in self.tiles if _intersects(tile.bounds_lonlat, bounds)]
                if not selected:
                    raise TerrainPreparationError("No installed terrain covers this operating area")
                mosaic = np.full((size, size), np.nan, dtype=np.float32)
                for tile in selected:
                    self._merge_tile(tile, mosaic, crs, transform)
        except (OSError, rasterio.errors.RasterioError) as exc:
            raise TerrainPreparationError(f"Cannot prepare local terrain: {exc}") from exc
        if not np.isfinite(mosaic).all():
            raise TerrainPreparationError("Installed terrain has missing elevations in the operating area")
        home_elevation = float(mosaic[radius_m, radius_m])
        # Raster rows run south, columns east; TerrainGrid rows run west, columns north.
        samples = mosaic[::-GRID_SPACING_M, ::-GRID_SPACING_M].T.astype(np.float64)
        samples -= home_elevation
        grid = TerrainGrid(str(self.source["collection_id"]), latitude_deg, longitude_deg,
                           home_elevation, 2 * radius_m, 2 * radius_m, GRID_SPACING_M,
                           tuple(tuple(row) for row in samples.tolist()))
        grid.validate()
        return grid

    @staticmethod
    def _merge_tile(tile, mosaic, crs, transform) -> None:
        if _sha256(tile.path) != tile.sha256:
            raise TerrainPreparationError(f"Installed DEM changed since provisioning: {tile.path.name}")
        with rasterio.open(tile.path) as dataset:
            _validate_raster(dataset)
            source_crs = CRS.from_user_input(dataset.crs).to_2d()
            tile_bounds = transform_bounds(source_crs, crs, *dataset.bounds)
            dest = from_bounds(*tile_bounds, transform=transform)
            x0 = max(0, math.floor(dest.col_off) - 1)
            y0 = max(0, math.floor(dest.row_off) - 1)
            x1 = min(mosaic.shape[1], math.ceil(dest.col_off + dest.width) + 1)
            y1 = min(mosaic.shape[0], math.ceil(dest.row_off + dest.height) + 1)
            # Bound temporary source/warp memory even when a source tile is much larger than the region.
            for y in range(y0, y1, WARP_BLOCK_PX):
                for x in range(x0, x1, WARP_BLOCK_PX):
                    target = mosaic[y:min(y + WARP_BLOCK_PX, y1), x:min(x + WARP_BLOCK_PX, x1)]
                    target_transform = rasterio.windows.transform(
                        Window(x, y, target.shape[1], target.shape[0]), transform)
                    TerrainProvider._merge_window(dataset, source_crs, target, crs, target_transform)

    @staticmethod
    def _merge_window(dataset, source_crs, target, crs, transform) -> None:
        source_bounds = transform_bounds(crs, source_crs, *array_bounds(*target.shape, transform))
        window = from_bounds(*source_bounds, transform=dataset.transform)
        # Include neighbouring source pixels required by interpolation at the window edge.
        c0 = max(0, math.floor(window.col_off) - 2)
        r0 = max(0, math.floor(window.row_off) - 2)
        c1 = min(dataset.width, math.ceil(window.col_off + window.width) + 2)
        r1 = min(dataset.height, math.ceil(window.row_off + window.height) + 2)
        if c1 <= c0 or r1 <= r0:
            return
        if (c1 - c0) * (r1 - r0) > MAX_SOURCE_WINDOW_PIXELS:
            raise TerrainPreparationError("DEM resolution exceeds bounded preparation window")
        window = Window(c0, r0, c1 - c0, r1 - r0)
        data = dataset.read(1, window=window, masked=True).astype(np.float32)
        valid = (~np.ma.getmaskarray(data) & np.isfinite(data.data)).astype(np.uint8)
        values = np.where(valid, data.data, np.nan).astype(np.float32, copy=False)
        warped = np.full(target.shape, np.nan, dtype=np.float32)
        support = np.zeros(target.shape, dtype=np.uint8)
        kwargs = dict(src_transform=dataset.window_transform(window), src_crs=source_crs,
                      dst_transform=transform, dst_crs=crs)
        reproject(values, warped, src_nodata=np.nan, dst_nodata=np.nan,
                  resampling=Resampling.bilinear, **kwargs)
        # Bilinear interpolation can silently fill voids; separately warp the validity mask.
        reproject(valid, support, dst_nodata=0, resampling=Resampling.min, **kwargs)
        usable = (support == 1) & np.isfinite(warped)
        overlap = usable & np.isfinite(target)
        if np.any(np.abs(target[overlap] - warped[overlap]) > 1.0):
            raise TerrainPreparationError("Overlapping DEM tiles have inconsistent elevations")
        fill = usable & ~np.isfinite(target)
        target[fill] = warped[fill]


def prepare_simulator_terrain(path: str | Path, latitude_deg: float, longitude_deg: float,
                              home_tolerance_m: float = 3.0) -> TerrainGrid:
    """Use the exact simulator grid, never substitute a real-world DEM."""
    try:
        grid = TerrainGrid.load(path)
        north, west = grid.geo_to_local(latitude_deg, longitude_deg)
        if (not math.isfinite(home_tolerance_m) or home_tolerance_m < 0
                or not math.isfinite(north) or not math.isfinite(west)
                or math.hypot(north, west) > home_tolerance_m):
            raise TerrainPreparationError("Simulator GPS does not match the configured terrain origin")
        return grid
    except (OSError, KeyError, TypeError, ValueError) as exc:
        if isinstance(exc, TerrainPreparationError):
            raise
        raise TerrainPreparationError(f"Cannot load simulator terrain: {exc}") from exc
