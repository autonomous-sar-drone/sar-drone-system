import json
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from app.geospatial.terrain_grid import _local_transformers
from app.geospatial.terrain_provider import (
    TerrainPreparationError, TerrainProvider, build_catalog, prepare_simulator_terrain,
)


LAT, LON = 30.3678, -97.5396
SOURCE = {
    "collection_id": "synthetic-test-fixture",
    "metadata_reference": "Synthetic unit test, not a flight dataset",
    "bare_earth": True,
    "vertical_datum": "NAVD88",
    "vertical_units": "metre",
    "geoid_model": "GEOID18",
    "source_resolution_m": 1.0,
    "vertical_rmse_m": 0.10,
}


def write_tile(path, left=-32.5, top=32.5, width=65, height=65, *, spacing=1,
               hole=None, offset=0, crs=None):
    x = left + (np.arange(width) + .5) * spacing
    y = top - (np.arange(height) + .5) * spacing
    # Asymmetric plane catches flipped/transposed axes and nonzero home elevation.
    data = (200 + 2 * y[:, None] - .25 * x[None, :] + offset).astype(np.float32)
    if hole is not None:
        data[hole] = -9999
    with rasterio.open(path, "w", driver="GTiff", height=height, width=width, count=1,
                       dtype="float32", crs=crs or _local_transformers(LAT, LON)[0].target_crs,
                       transform=from_origin(left, top, spacing, spacing), nodata=-9999) as dst:
        dst.write(data, 1)
    return path


def test_local_grid_normalization_and_orientation(tmp_path):
    write_tile(tmp_path / "region.tif")
    provider = TerrainProvider(build_catalog(tmp_path, SOURCE))
    grid = provider.prepare(LAT, LON, 16)
    assert grid.spacing_m == 4
    assert grid.width_m == grid.height_m == 32
    assert len(grid.heights) == len(grid.heights[0]) == 9
    assert grid.origin_ground_elevation_dem_m == pytest.approx(200)
    assert grid.height_local(0, 0) == 0
    for n, w in [(8, 4), (-8, -4), (3, -5), (16, 16)]:
        assert grid.height_local(n, w) == pytest.approx(2 * n + .25 * w, abs=1e-4)
        assert grid.height_geo(*grid.local_to_geo(n, w)) == pytest.approx(2 * n + .25 * w, abs=1e-4)
    assert grid.height_local(-8, 0) < 0


def test_mosaic_across_tile_boundary(tmp_path):
    write_tile(tmp_path / "west.tif", width=33)
    write_tile(tmp_path / "east.tif", left=.5, width=32)
    grid = TerrainProvider(build_catalog(tmp_path, SOURCE)).prepare(LAT, LON, 16)
    assert grid.height_local(0, -8) == pytest.approx(-2)
    assert grid.height_local(0, 8) == pytest.approx(2)


def test_reject_missing_area_and_internal_void_between_grid_nodes(tmp_path):
    path = tmp_path / "region.tif"
    write_tile(path, hole=(33, 33))  # one metre away from home; not a 4 m grid node
    provider = TerrainProvider(build_catalog(tmp_path, SOURCE))
    with pytest.raises(TerrainPreparationError, match="missing elevations"):
        provider.prepare(LAT, LON, 16)
    write_tile(path)
    provider = TerrainProvider(build_catalog(tmp_path, SOURCE))
    with pytest.raises(TerrainPreparationError, match="missing elevations"):
        provider.prepare(LAT, LON, 36)
    with pytest.raises(TerrainPreparationError, match="No installed terrain"):
        provider.prepare(LAT + 1, LON, 16)


def test_unselected_tile_is_not_opened_or_hashed(tmp_path):
    write_tile(tmp_path / "near.tif")
    far = write_tile(tmp_path / "far.tif", left=10000, top=10000)
    catalog = build_catalog(tmp_path, SOURCE)
    far.unlink()
    assert TerrainProvider(catalog).prepare(LAT, LON, 16).height_local(0, 0) == 0


def test_reject_changed_or_missing_selected_tile(tmp_path):
    path = write_tile(tmp_path / "region.tif")
    provider = TerrainProvider(build_catalog(tmp_path, SOURCE))
    write_tile(path, offset=1)
    with pytest.raises(TerrainPreparationError, match="changed since provisioning"):
        provider.prepare(LAT, LON, 16)
    path.unlink()
    with pytest.raises(TerrainPreparationError, match="Cannot prepare"):
        provider.prepare(LAT, LON, 16)


def test_reject_inconsistent_overlap(tmp_path):
    write_tile(tmp_path / "a.tif")
    write_tile(tmp_path / "b.tif", offset=3)
    with pytest.raises(TerrainPreparationError, match="inconsistent elevations"):
        TerrainProvider(build_catalog(tmp_path, SOURCE)).prepare(LAT, LON, 16)


@pytest.mark.parametrize("update", [
    {"vertical_datum": "ellipsoid"}, {"vertical_units": "feet"}, {"geoid_model": ""},
    {"vertical_rmse_m": .5}, {"source_resolution_m": 10}, {"bare_earth": False},
    {"source_resolution_m": float("nan")}, {"vertical_rmse_m": True},
])
def test_reject_unqualified_metadata(tmp_path, update):
    write_tile(tmp_path / "region.tif")
    with pytest.raises(TerrainPreparationError):
        build_catalog(tmp_path, {**SOURCE, **update})


def test_reject_coarse_raster_even_with_claimed_good_metadata(tmp_path):
    write_tile(tmp_path / "coarse.tif", spacing=10)
    with pytest.raises(TerrainPreparationError, match="1 metre"):
        build_catalog(tmp_path, SOURCE)


def test_reject_geographic_raster(tmp_path):
    write_tile(tmp_path / "geographic.tif", crs="EPSG:4326")
    with pytest.raises(TerrainPreparationError, match="projected"):
        build_catalog(tmp_path, SOURCE)


def test_catalog_rejects_paths_outside_local_directory(tmp_path):
    write_tile(tmp_path / "region.tif")
    catalog = build_catalog(tmp_path, SOURCE)
    data = json.loads(catalog.read_text())
    data["tiles"][0]["path"] = "../external.tif"
    catalog.write_text(json.dumps(data))
    with pytest.raises(TerrainPreparationError, match="local GeoTIFF"):
        TerrainProvider(catalog)


@pytest.mark.parametrize("lat,lon,radius", [(float("nan"), LON, 16), (LAT, 999, 16),
                                           (LAT, LON, 0), (LAT, LON, 15), (LAT, LON, 5000)])
def test_invalid_operating_region(tmp_path, lat, lon, radius):
    write_tile(tmp_path / "region.tif")
    provider = TerrainProvider(build_catalog(tmp_path, SOURCE))
    with pytest.raises(TerrainPreparationError):
        provider.prepare(lat, lon, radius)


def test_simulator_uses_exact_grid_and_rejects_other_location():
    path = (Path(__file__).resolve().parents[2] / "tools/terrain/reference/"
            "manor_prairie_240_flight_v2_terrain.json")
    grid = prepare_simulator_terrain(path, LAT, LON)
    assert grid.scenario_id == "manor_prairie_240_flight_v2"
    assert grid.width_m == 240
    with pytest.raises(TerrainPreparationError, match="does not match"):
        prepare_simulator_terrain(path, LAT + .001, LON)


def test_windowed_warp_preserves_heights_at_internal_block_edges(tmp_path, monkeypatch):
    from app.geospatial import terrain_provider

    monkeypatch.setattr(terrain_provider, "WARP_BLOCK_PX", 9)
    write_tile(tmp_path / "region.tif")
    grid = TerrainProvider(build_catalog(tmp_path, SOURCE)).prepare(LAT, LON, 24)
    for n in range(-24, 25, 4):
        for w in range(-24, 25, 4):
            assert grid.height_local(n, w) == pytest.approx(2 * n + .25 * w, abs=1e-4)


def test_reproject_utm_source_and_detect_void(tmp_path):
    from pyproj import Transformer

    to_utm = Transformer.from_crs("EPSG:4326", "EPSG:26914", always_xy=True)
    east, north = to_utm.transform(LON, LAT)
    path = tmp_path / "utm.tif"
    transform = from_origin(east - 32.5, north + 32.5, 1, 1)
    offsets = np.arange(-32, 33)
    data = (200 + .5 * offsets[::-1, None] + .1 * offsets[None, :]).astype(np.float32)
    with rasterio.open(path, "w", driver="GTiff", height=65, width=65, count=1,
                       dtype="float32", crs="EPSG:26914", transform=transform, nodata=-9999) as dst:
        dst.write(data, 1)
    grid = TerrainProvider(build_catalog(tmp_path, SOURCE)).prepare(LAT, LON, 16)
    assert grid.origin_ground_elevation_dem_m == pytest.approx(200, abs=.01)
    for n, w in [(12, 4), (-12, 8), (4, -8)]:
        lat, lon = grid.local_to_geo(n, w)
        x, y = to_utm.transform(lon, lat)
        assert grid.height_local(n, w) == pytest.approx(.5 * (y-north) + .1 * (x-east), abs=.01)
    data[33, 33] = -9999
    with rasterio.open(path, "r+") as dst:
        dst.write(data, 1)
    with pytest.raises(TerrainPreparationError, match="missing elevations"):
        TerrainProvider(build_catalog(tmp_path, SOURCE)).prepare(LAT, LON, 16)


def test_provisioning_cli_index_and_probe(tmp_path, capsys, monkeypatch):
    import sys
    from scripts.prepare_terrain import main

    write_tile(tmp_path / "region.tif")
    metadata = tmp_path / "source.json"
    metadata.write_text(json.dumps(SOURCE))
    monkeypatch.setattr(sys, "argv", ["prepare_terrain", "index", str(tmp_path), "--source", str(metadata)])
    main()
    catalog = tmp_path / "terrain_catalog.json"
    assert catalog.is_file()
    monkeypatch.setattr(sys, "argv", ["prepare_terrain", "probe", str(catalog), str(LAT), str(LON), "--radius-m", "16"])
    main()
    assert "Prepared 32 x 32 m at 4 m spacing" in capsys.readouterr().out
