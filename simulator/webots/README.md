# Webots and ArduPilot simulation setup

This guide describes the Windows Webots/backend/frontend + WSL Ubuntu ArduPilot arrangement used in the final demo. Start from a **separate, clean simulator installation**, not an existing working demonstration checkout. The provided assets and patch reproduce the collected source/configuration, but installation and live flight on a fresh machine have not been independently verified.

## 1. Prepare upstream software

Install Webots (the included world uses the R2025a world format; exact installed demo version was not recorded), Git, and the [ArduPilot SITL development environment](https://ardupilot.org/dev/docs/setting-up-sitl-on-linux.html) in WSL Ubuntu. Follow the upstream dependency/build instructions and activate the environment containing the SITL Python tools. Webots must use a Python interpreter with Pillow installed. Webots and the backend run on Windows in this setup.

The demonstrated upstream ArduPilot base was `1511f27194f1dcc3728270883047bdf022b3fd53`. In WSL, set `SAR_REPO` to the absolute path of the cloned SAR repository as seen from Linux (for example `/mnt/c/Users/yourname/sar-drone-system`). Use a new ArduPilot checkout:

```bash
export SAR_REPO=/path/to/sar-drone-system
export AP="$HOME/ardupilot-sar-demo"
git clone https://github.com/ArduPilot/ardupilot.git "$AP"
cd "$AP"
git checkout --detach 1511f27194f1dcc3728270883047bdf022b3fd53
git submodule update --init --recursive
```

Complete the upstream prerequisites for this checkout. Before applying anything, confirm `git status --short` is clean. The supplied [GPL patch](ardupilot-demo/README.md) contains the exact four locally modified upstream files' diffs, including clock-handling changes and the camera bridge. Apply it only at the recorded base; if the check fails, stop and inspect rather than force it:

```bash
cd "$AP"
git apply --check "$SAR_REPO/simulator/webots/ardupilot-demo/ardupilot-local.patch"
git apply "$SAR_REPO/simulator/webots/ardupilot-demo/ardupilot-local.patch"
WB="$AP/libraries/SITL/examples/Webots_Python"
cp "$SAR_REPO/simulator/webots/sar_camera_publisher.py" \
   "$WB/controllers/ardupilot_vehicle_controller/sar_camera_publisher.py"
```

Build SITL using the upstream procedure (for example `./waf configure --board sitl` followed by `./waf copter`). The original `install.py` and camera-only patches remain available for their supported reference installation; **do not run that installer on top of the full demonstration patch**, which already contains the two controller changes. The original installer depends on specific upstream hashes and an original camera-world template.

## 2. Install the provided Colorado Bend scenario

The example contains a 500 × 500 m terrain world (4 m grid spacing), a pedestrian and added vegetation; the paired JSON has identical elevation values and uses USGS 3DEP data. The world includes trees as embedded geometry and uses a local bush PROTO. Upstream Iris PROTO and meshes come from the pinned ArduPilot checkout. Webots fetches the referenced background/light PROTOs from its R2023a assets and the pedestrian PROTO from its R2025a assets; internet access or a populated asset cache is needed for initial preparation. Do not redistribute upstream assets without their applicable terms.

In the same WSL terminal:

```bash
SC="$SAR_REPO/simulator/webots/scenarios/colorado_bend"
WB="$AP/libraries/SITL/examples/Webots_Python"
WIN_IP=$(ip route | awk '/^default / {print $3; exit}')
WSL_IP=$(ip -4 route get "$WIN_IP" | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}')
printf 'Windows host: %s
WSL address: %s
' "$WIN_IP" "$WSL_IP"
```

Check that both addresses are correct for your network before continuing. The repository world uses the placeholder `SAR_WSL_IP`. The commands below substitute your current WSL address in the installed copy only, preserving the repository template. Stop Webots and SITL before copying files.

```bash
cp "$SC/protos/SARLowPolyBush.proto" "$WB/protos/"
cp "$SC/params/iris_fixed.parm" "$WB/params/"
sed "s/SAR_WSL_IP/$WSL_IP/g" \
  "$SC/worlds/colorado_bend_500_aligned_flatpad.wbt" \
  > "$WB/worlds/colorado_bend_500_aligned_flatpad.wbt"
```

Keep the repository's `terrain_flatpad.json` paired with this world. Do not substitute the Manor Prairie reference grid. No developer-specific directories are required. To generate a different site, follow [terrain/scenery generation](../../tools/terrain/README_SCENERY.md), use the generated manifest's home position and matched terrain grid, and separately validate the launch surface and flight behavior. The generator does not guarantee a flat launch pad or obstacle clearance.

## 3. Start the simulator and application

Open the installed world in Windows Webots (for WSL Ubuntu, browse to `\\wsl.localhost\Ubuntu\home\<your-user>\ardupilot-sar-demo\libraries\SITL\examples\Webots_Python\worlds\colorado_bend_500_aligned_flatpad.wbt`). Run in real-time mode. In the prepared ArduPilot environment in WSL:

```bash
cd "$AP"
WIN_IP=$(ip route | awk '/^default / {print $3; exit}')
SC="$SAR_REPO/simulator/webots/scenarios/colorado_bend"
Tools/autotest/sim_vehicle.py -v ArduCopter -w \
  --model webots-python \
  --custom-location=31.0058400,-98.4521800,365.4,0 \
  --add-param-file=Tools/autotest/default_params/copter.parm \
  --add-param-file="$SC/params/iris_fixed.parm" \
  --add-param-file="$SC/params/colorado_bend_rtl_test.parm" \
  --sim-address="$WIN_IP"
```

`-w` resets simulator parameter state. The three experimental parameter files in the original developer launch were empty at collection and are omitted. The final configuration uses native home-relative RTL at 50 m and conservative waypoint speed; search altitude is controlled separately by the backend. The original tuning is simulation-specific, not a physical-aircraft recommendation. The saved world is paired with SITL home latitude/longitude and a 365.4 m launch reference. Confirm SITL and Webots initialize successfully before requesting flight.

### Model preparation

Install the Python requirements and frontend dependencies as described in the [main README](../../README.md). From the repository root in PowerShell, prepare the model while connected to the internet:

```powershell
.\.venv\Scripts\python.exe -c "from ultralytics import YOLO; YOLO('yolo11n.pt')"
$env:VISION_YOLO_MODEL = (Resolve-Path .\yolo11n.pt).Path
```

Use the actual weights location if different. The weights are deliberately not committed. The optional Ultralytics detector and weights have separate licensing; CPU inference is the default. Use the same PowerShell session for backend startup if setting the model variable. Start the backend and frontend using the root README commands. The backend expects MAVLink at `tcp:127.0.0.1:5762` and camera frames on Windows TCP `127.0.0.1:8766`; verify WSL networking/port forwarding and adjust the endpoint if necessary. Do not expose these unauthenticated services to untrusted networks.

### Configuration and checks

| Setting | Meaning / default |
| --- | --- |
| `SAR_TERRAIN_JSON` | Absolute path to the world-matched JSON. Unset `SAR_TERRAIN_CATALOG` and `SAR_TERRAIN_HOME_DATUM` for Webots. |
| `MAVLINK_ENDPOINT` | `tcp:127.0.0.1:5762` |
| `CAMERA_RECEIVER_HOST`, `CAMERA_RECEIVER_PORT` | `127.0.0.1`, `8766` |
| `VISION_YOLO_MODEL`, `VISION_YOLO_DEVICE` | `yolo11n.pt`, `cpu` |
| `SAR_COVERAGE_CELL_SIZE_M` | 2 m |
| `SAR_BACKEND_URL` | Frontend proxy target, `http://localhost:8000` by default |
| `VITE_MAP_STYLE_URL` | Optional alternative map style; default tiles require internet |

The world camera matches `config/camera_geometry.json`: 0.32 m forward, 0.05 m up, 60° downward, 640×360, 1.10 rad horizontal FOV, 10 FPS. Camera TCP transport is separate from MAVLink. The Python controller publishes JPEG frames without performing camera API calls on the network thread. Check telemetry, camera and detector status and `/api/terrain/status` before starting a route. With the normal backend stopped, a camera-only probe can be run from `backend/` with `python -m scripts.capture_camera_sample --seconds 15 --output sample.jpg`. Stop the probe before restarting FastAPI.

The bundled world has matching bare-earth elevation data; vegetation is not represented as an obstacle in the backend terrain grid. Offline terrain preparation is not the same as offline basemap availability or physical obstacle avoidance. See the main README for scope and limitations.

## Provenance and licensing

The world, grid, bush and parameters were collected from the December 6 demonstration environment; the world differs from the captured copy only by replacing its machine-specific SITL address. The grid and world each contain 15,876 identical elevation samples. Source terrain: USGS 3DEP ImageServer, EPSG:4326; scenery includes estimated vegetation, not surveyed obstacle positions. The patch is provided with its upstream GPL license in `ardupilot-demo/`. Project-owned assets and code are covered by the root MIT license; upstream ArduPilot/Webots assets and external model dependencies remain separately licensed. No original upstream meshes, model weights, full ArduPilot checkout or local logs are bundled.
