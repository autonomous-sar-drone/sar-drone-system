import argparse
import json
from pathlib import Path

from app.geospatial.terrain_provider import DEFAULT_RADIUS_M, TerrainPreparationError, TerrainProvider, build_catalog


def main() -> None:
    parser = argparse.ArgumentParser(description="Provision or check preinstalled offline DEM terrain")
    commands = parser.add_subparsers(dest="command", required=True)
    index = commands.add_parser("index", help="Index a reviewed collection of local GeoTIFFs")
    index.add_argument("directory", type=Path)
    index.add_argument("--source", required=True, type=Path, help="Reviewed source metadata JSON")
    probe = commands.add_parser("probe", help="Prepare a local grid around a representative home GPS")
    probe.add_argument("catalog", type=Path)
    probe.add_argument("latitude", type=float)
    probe.add_argument("longitude", type=float)
    probe.add_argument("--radius-m", type=int, default=DEFAULT_RADIUS_M)
    args = parser.parse_args()
    try:
        if args.command == "index":
            source = json.loads(args.source.read_text(encoding="utf-8"))
            print(build_catalog(args.directory, source))
        else:
            grid = TerrainProvider(args.catalog).prepare(args.latitude, args.longitude, args.radius_m)
            print(f"Prepared {grid.width_m:g} x {grid.height_m:g} m at {grid.spacing_m:g} m spacing; "
                  f"home elevation {grid.origin_ground_elevation_dem_m:.2f} m; "
                  f"collection {grid.scenario_id}. Data preparation only, not flight authorization.")
    except (TerrainPreparationError, OSError, ValueError) as exc:
        parser.exit(1, f"Terrain preparation failed: {exc}\n")


if __name__ == "__main__":
    main()
