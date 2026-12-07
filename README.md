# Autonomous SAR Drone System

**Luis Gomez and Jacqueline Perales · COSC 4380 · St. Edward's University · Fall 2026**

A simulation-first search-and-rescue prototype that enables an operator to define a search area, supervise an autonomous drone mission and review possible person detections. The system combines autonomous flight, terrain-aware navigation, computer vision and a local operator console.

## Demonstration

**Live person detection and review**

![Recorded autonomous search, person detection, map popup and confirmation](docs/images/person-detection.gif)

**Search planning**

![Validated search area and planned route](docs/images/operator-console-plan.webp)

**Completed search**

![Completed mission with estimated coverage and five completed route legs](docs/images/operator-console-completed.webp)

Authentic captures from the December 6 Colorado Bend simulation. The completed mission shows 97.8% estimated coverage, all five search legs flown and the aircraft back on the ground. The basemap was unavailable during these captures; local search overlays remained visible.

## Implemented capabilities

- Draw and validate search areas, generate a back-and-forth route and preview it before flight.
- Execute autonomous takeoff, search, return-to-launch (RTL) and landing; pause, resume, stop and recover interrupted searches.
- Display live telemetry, above-ground altitude (AGL), mission state and actual planned-route progress.
- Detect and track possible people using YOLO11n and BoT-SORT; review snapshots, estimated terrain-aware locations and confirm/dismiss candidates.
- Revisit a detection's historical aircraft viewpoint; take manual control (WASD, Q/E, Shift/Ctrl), return control and explicitly resume the autonomous search.
- Use locally prepared terrain for altitude planning, clearance checks and readiness gating. Accumulate estimated search coverage during autonomous search and retain it across missions within the backend session.
- Request RTL following a sustained camera outage during an active mission.

## Main components

| Component | Responsibility |
| --- | --- |
| React / TypeScript / MapLibre | Operator console: search planning, map layers, mission controls, telemetry, camera and detection review. |
| Python / FastAPI | Authoritative route validation and planning, mission state and commands, telemetry, manual control, terrain calculations, coverage and detection management. Exposes REST and WebSocket interfaces and an MJPEG camera stream. |
| ArduPilot SITL / MAVLink | Simulated autopilot executes flight commands and reports aircraft state. The backend exchanges commands and telemetry with SITL via MAVLink. |
| Webots | Simulates the Iris aircraft, physics, geographic terrain, scenery and RGB camera. A Python controller bridges Webots to SITL and independently publishes camera frames to the backend over TCP. |
| YOLO11n / BoT-SORT | Backend person detection and tracking; the backend associates observations with capture-time aircraft pose and mapped terrain to estimate person locations. |

The operator console does not command the aircraft directly. The backend coordinates mission behavior, while ArduPilot handles low-level aircraft control. Terrain and camera geometry also support coverage estimates and historical viewpoint revisits.

## Repository structure

- `backend/` — FastAPI application, mission, vehicle, vision, geospatial and coverage modules; pytest tests.
- `frontend/` — operator console and Vitest tests.
- `config/` — shared camera calibration.
- `simulator/webots/` — camera adapter, simulator setup, example world, flight parameters and ArduPilot demonstration patch.
- `tools/terrain/` — terrain provisioning and geographic world/scenery generation tools and reference assets.
- `docs/images/` — demonstration media.

## Installation and startup

The tested development arrangement uses Windows for Webots, backend and frontend, and Ubuntu under WSL for ArduPilot SITL. Python 3.11.9, Node.js 24.19.0 and npm 11.17.0 were used for automated verification.

From Windows PowerShell:

```powershell
git clone https://github.com/autonomous-sar-drone/sar-drone-system.git
Set-Location sar-drone-system
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r backend/requirements-vision.txt
Push-Location frontend
npm.cmd ci
Pop-Location
```

For tests without the optional detector, install `backend/requirements.txt` instead. For a full detection demo, obtain the official `yolo11n.pt` weights during setup (see the simulator guide).

**Prepare simulation:** follow the [Webots and ArduPilot setup guide](simulator/webots/README.md) to install the compatible upstream simulator, apply the supplied patch, configure networking and start the example Colorado Bend world and SITL. The guide also explains camera calibration, model preparation and local terrain configuration. To generate a new world, follow the [terrain and scenery guide](tools/terrain/README_SCENERY.md).

With simulation prepared, run the backend from the repository root in PowerShell:

```powershell
$python = (Resolve-Path .\.venv\Scripts\python.exe).Path
Remove-Item Env:SAR_TERRAIN_CATALOG,Env:SAR_TERRAIN_HOME_DATUM -ErrorAction SilentlyContinue
$env:SAR_TERRAIN_JSON = (Resolve-Path simulator/webots/scenarios/colorado_bend/terrain_flatpad.json).Path
Set-Location backend
& $python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

In a separate terminal, from the repository root:

```powershell
Set-Location frontend
npm.cmd run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open <http://localhost:5173>. Verify terrain readiness, live telemetry, camera and detector status before commencing a mission. The exact setup has been demonstrated on the development machine.

## Testing

Run both application suites from the same clean checkout (no running simulator required):

```powershell
& {
    $python = (Resolve-Path .\.venv\Scripts\python.exe).Path
    Push-Location backend
    try { & $python -m pytest tests -q; $backend = $LASTEXITCODE }
    finally { Pop-Location }
    Push-Location frontend
    try { npm.cmd test; $frontend = $LASTEXITCODE }
    finally { Pop-Location }
    if ($backend -ne 0 -or $frontend -ne 0) { throw 'Application tests failed.' }
}
```

Gate 4 results on December 6, 2026, at merged main commit [`e311819`](https://github.com/autonomous-sar-drone/sar-drone-system/commit/e311819ddd64277ad4155fd374c8b24d8161ebc7):

| Suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Backend (including MAVLink tests) | 501 | 0 | 0 |
| Frontend | 592 | 0 | 0 |
| **Total** | **1,093** | **0** | **0** |

All 1,093 automated application tests pass, with zero failures or skips. Live simulated missions were also validated separately.

To create a frontend production build, run `npm.cmd run build` from `frontend/`.

## Limitations and future work

This is an educational simulation prototype, **not an operational SAR system**. No physical-aircraft or real rescue validation has been performed.

- Intermittent simulator/SITL instability, conservative flight speed and limited visual fidelity remain. Future work includes more reliable/faster flight, better detection and more realistic scenery.
- Person locations and coverage are estimates, not guarantees of visibility or detection. Terrain models do not account for trees/buildings as obstacles.
- Terrain can be prepared offline; default visual basemap tiles require internet. Coverage, mission and detection state are session-local, not database-persisted.
- No production authentication, physical safety certification or complete field deployment is provided.

## Project and license

The project was developed across two sprints using feature branches and pull requests. Course backlog, test results, presentation and reflections are maintained separately.

Project-owned code is [MIT-licensed](LICENSE). The [ArduPilot patch](simulator/webots/ardupilot-demo/README.md), upstream simulator software, Ultralytics models/software and third-party assets retain their applicable licenses. Elevation data for the example scenario comes from USGS 3DEP. OpenStreetMap data is attributed to OpenStreetMap contributors (ODbL).
