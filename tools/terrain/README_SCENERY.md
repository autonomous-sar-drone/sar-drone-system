# Manor terrain tools

Python 3 is required.

Install dependencies:
python -m pip install -r tools/terrain/requirements.txt pytest

Run tests:
python -m pytest -q tools/terrain/tests

Generate the Manor world:
python tools/terrain/osm_scenery.py --fetch-osm --output tools/terrain/generated/manor_prairie_240/manor_prairie_240_roads_buildings_v4.wbt

The generator uses the saved V2 world and matching terrain grid as its starting point.
The validated V4 world is stored separately in tools/terrain/worlds.

OSM data: OpenStreetMap contributors, ODbL.

## Local field DEM library (provisioning only)

Download reviewed USGS 3DEP 1 m bare-earth GeoTIFFs and their metadata before
operating: https://apps.nationalmap.gov/downloader/. Keep the DEMs outside Git.
Use one vertically compatible collection per catalog. The initial filter is
projected metre pixels <=1 m, NAVD88 metre heights, documented geoid, and
source vertical RMSE <=0.10 m. These are screening limits, not flight clearance.

Install backend/requirements.txt, then from backend/ run:

    python -m scripts.prepare_terrain index <DEM-directory> --source <reviewed-source.json>
    python -m scripts.prepare_terrain probe <DEM-directory>/terrain_catalog.json <home-lat> <home-lon>

The source JSON must contain collection_id, metadata_reference, bare_earth
(true), vertical_datum (NAVD88), vertical_units (metre), geoid_model,
source_resolution_m, and vertical_rmse_m, taken from actual product metadata.
Do not assign guessed values. The index records each tile's geographic bounds
and SHA-256. Probe selects local tiles and prepares a home-relative 4 m grid
for a 5 km square by default (adjust with --radius-m). Missing data rejects
preparation. The installed files must remain unchanged; re-index when updated.
Simulator grids remain separate and must match the selected Webots world.
Probe is not a flight authorization or a measured physical-altitude/obstacle
clearance check.

For field configuration, set SAR_TERRAIN_CATALOG to the installed catalog's
absolute path and remove SAR_TERRAIN_JSON. Set SAR_TERRAIN_HOME_DATUM to NAVD88
only if the vehicle's home altitude reference has been independently verified
as compatible. On connection, the backend waits for fresh GPS and reported
home, prepares terrain locally, and exposes GET /api/terrain/status. Flight
requires valid terrain and a mapped launch surface; native RTL remains available.
For Webots, unset SAR_TERRAIN_CATALOG and keep SAR_TERRAIN_JSON pointing to the
exact terrain grid for the active world. AGL is mapped bare-earth clearance,
not measured obstacle clearance. Field operation has not been flight-validated.

## Generate a new geographic Webots world

Install the terrain dependencies above and set up a working Webots/ArduPilot
camera simulator (see ../../simulator/webots/README.md) before flight testing.
Run the following commands from the repository root.

Copy tools/terrain/scenarios/manor_prairie_240.json to my_site.json in the
same directory. Change scenario_id to my_site, latitude_deg, longitude_deg,
width_m, height_m and the pedestrian offsets (metres north/west of home).
Keep the pedestrian inside the world. Dimensions must be 60–800 m and
multiples of grid_spacing_m (1–10 m; normally 4 m). Choose a level takeoff
location within the supported Texas-area region.

Find the current WSL IPv4 address with wsl.exe -- hostname -I, then replace
WSL_IP with the correct address in this command (internet needed for USGS):

    python tools/terrain/terrain_builder.py --config tools/terrain/scenarios/my_site.json --fetch-usgs --sitl-ip WSL_IP

Alternatively replace --fetch-usgs with --dem "path/to/elevation.tif" for a
local georeferenced DEM covering the entire world plus an interpolation margin.
Use a new scenario_id for a new site; an existing USGS export may be cached.

    python tools/terrain/check_scenario.py tools/terrain/generated/my_site

Copy the generated my_site.wbt into the installed ArduPilot Webots_Python/worlds
folder without overwriting a working world. Keep its sibling protos and
controllers available. Webots may need internet to fetch referenced assets.
Use the manifest's sitl_custom_location with the working SITL launch command,
and set SAR_TERRAIN_JSON to the absolute path of the generated terrain.json
before starting the backend. Keep that JSON paired with its world.
Inspect the launch surface and test in simulation; the generator does not
flatten the launch pad or validate flight behavior automatically.
