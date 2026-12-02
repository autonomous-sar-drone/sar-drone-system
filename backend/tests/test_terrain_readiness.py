import asyncio
import json
import time
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.terrain import router as terrain_router
from app.api.websockets.events import events_websocket, router as events_router
from app.domain.models.mission_state import MissionState
from app.domain.models.route import PlanningSettings
from app.domain.models.search_area import GeoPoint, SearchArea
from app.domain.models.vehicle_status import HomePosition
from app.geospatial.terrain_provider import TerrainProvider, build_catalog
from app.mission.errors import MissionExecutionError, MissionPlanningError
from app.mission.mission_service import MissionService
from app.runtime.telemetry_hub import TelemetryHub
from app.runtime.terrain_readiness import TerrainReadiness, PREPARING, READY, mapped_agl
from test_mission_execution import FakeVehicle
from test_terrain_mission_flow import sample, wait_until
from test_terrain_navigation import terrain_grid
from test_terrain_provider import LAT, LON, SOURCE, write_tile


class ReferenceVehicle(FakeVehicle):
    def __init__(self, grid):
        super().__init__()
        self.home = HomePosition(grid.origin_latitude_deg, grid.origin_longitude_deg,
                                 grid.origin_ground_elevation_dem_m, time.monotonic())
        self.gps_ok = True
        self.rtl_settings = []
        self.change_home_on_arm = False

    def request_home(self):
        if self.home is not None:
            self.home = replace(self.home, received_s=time.monotonic())

    async def configure_safe_rtl(self, altitude_m):
        self.rtl_settings.append(altitude_m)

    async def arm(self):
        await super().arm()
        if self.change_home_on_arm:
            self.home = replace(self.home, altitude_msl_m=self.home.altitude_msl_m + 10)


def save_grid(path, grid):
    path.write_text(json.dumps({
        "format": "sar-terrain-grid-v1", "scenario_id": grid.scenario_id,
        "origin_latitude_deg": grid.origin_latitude_deg,
        "origin_longitude_deg": grid.origin_longitude_deg,
        "origin_ground_elevation_dem_m": grid.origin_ground_elevation_dem_m,
        "world_x_is_north": True, "world_y_is_west": True,
        "width_m": grid.width_m, "height_m": grid.height_m, "grid_spacing_m": grid.spacing_m,
        "x_dimension": len(grid.heights[0]), "y_dimension": len(grid.heights),
        "heights_home_relative_m": grid.heights,
    }))
    return str(path)


def make_runtime(tmp_path, *, grid=None, **overrides):
    grid = grid or terrain_grid()
    hub, vehicle = TelemetryHub(), ReferenceVehicle(grid)
    options = dict(get_home=lambda: vehicle.home, get_vehicle_status=vehicle.get_status,
                   request_home=vehicle.request_home, gps_fix_valid=lambda: vehicle.gps_ok,
                   can_prepare=lambda: True, simulator_path=save_grid(tmp_path / "terrain.json", grid),
                   catalog_path=None, home_datum=None, max_age_s=3, rtl_limits=(50, 20, 5))
    options.update(overrides)
    runtime = TerrainReadiness(hub, **options)
    return runtime, hub, vehicle, grid


async def publish_home(hub, grid):
    await hub.publish(sample(1, *grid.local_to_geo(0, 0)))


@pytest.mark.asyncio
async def test_prepares_only_after_home_and_fresh_position(tmp_path):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    home = vehicle.home
    vehicle.home = None
    assert runtime.status == PREPARING
    await publish_home(hub, grid)
    await runtime.refresh()
    assert runtime.ready_grid() is None
    vehicle.home = home
    await runtime.refresh()
    assert runtime.status == READY
    assert runtime.grid == grid
    assert runtime.rtl_altitude_m == 50
    assert runtime.agl(hub.latest) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["missing", "wrong_home", "wrong_altitude", "conflict", "datum", "no_source"])
async def test_bad_configuration_never_produces_a_ready_grid(tmp_path, failure):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    await publish_home(hub, grid)
    if failure == "missing":
        runtime.simulator_path = str(tmp_path / "missing.json")
    elif failure == "wrong_home":
        vehicle.home = replace(vehicle.home, latitude_deg=31)
    elif failure == "wrong_altitude":
        vehicle.home = replace(vehicle.home, altitude_msl_m=500)
    elif failure == "conflict":
        runtime.catalog_path = "other.json"
    elif failure == "datum":
        runtime.simulator_path = None
        runtime.catalog_path = "other.json"
    else:
        runtime.simulator_path = None
    await runtime.refresh()
    assert runtime.status.state == "UNAVAILABLE"
    assert runtime.status.message
    assert runtime.ready_grid() is None
    assert runtime.agl(hub.latest) is None


@pytest.mark.asyncio
async def test_field_catalog_is_selected_using_aircraft_home(tmp_path, monkeypatch):
    write_tile(tmp_path / "region.tif")
    catalog = build_catalog(tmp_path, SOURCE)
    prepare = TerrainProvider.prepare
    monkeypatch.setattr(TerrainProvider, "prepare", lambda self, lat, lon: prepare(self, lat, lon, 32))
    runtime, hub, vehicle, grid = make_runtime(tmp_path, simulator_path=None,
                                               catalog_path=str(catalog), home_datum="NAVD88")
    vehicle.home = HomePosition(LAT, LON, 200, time.monotonic())
    await hub.publish(sample(1, LAT, LON))
    await runtime.refresh()
    assert runtime.status == READY
    assert runtime.grid.scenario_id == SOURCE["collection_id"]
    assert runtime.grid.origin_ground_elevation_dem_m == pytest.approx(200)
    assert runtime.grid.width_m == 64
    assert runtime.rtl_altitude_m >= 50


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["stale_home", "gps", "disconnected", "stale_position", "outside", "changed_home"])
async def test_prepared_grid_is_not_authority_when_reference_is_lost(tmp_path, fault):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    await publish_home(hub, grid)
    await runtime.refresh()
    cached = runtime.grid
    assert runtime.status == READY
    vehicle.armed = True
    if fault == "stale_home":
        vehicle.home = replace(vehicle.home, received_s=time.monotonic() - 7)
    elif fault == "gps":
        vehicle.gps_ok = False
    elif fault == "disconnected":
        vehicle.connected = False
    elif fault == "stale_position":
        await hub.publish(replace(hub.latest, timestamp_utc=datetime.now(timezone.utc) - timedelta(seconds=4)))
    elif fault == "outside":
        await hub.publish(sample(2, *grid.local_to_geo(200, 0), 20))
    else:
        vehicle.home = replace(vehicle.home, latitude_deg=31)
    await runtime.refresh()
    assert runtime.status.state == "UNAVAILABLE"
    assert runtime.grid is cached  # no grid swap while armed
    assert runtime.ready_grid() is None
    assert runtime.agl(hub.latest) is None


@pytest.mark.asyncio
async def test_readiness_recovers_after_short_gps_gap_without_reloading(tmp_path):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    await publish_home(hub, grid)
    await runtime.refresh()
    cached = runtime.grid
    vehicle.gps_ok = False
    assert runtime.status.state == "UNAVAILABLE"
    vehicle.gps_ok = True
    assert runtime.status == READY
    assert runtime.ready_grid() is cached


def test_agl_uses_ground_not_takeoff_height_and_handles_invalid_samples():
    grid = terrain_grid()
    valley = replace(grid, heights=tuple(tuple(-.25 * (i - 30) * 4 for i in range(61)) for _ in range(61)))
    position = valley.local_to_geo(100, 0)
    assert mapped_agl(valley, sample(1, *position, -7), 3) == pytest.approx(18)
    assert mapped_agl(valley, sample(1, *position, -25.3), 3) == 0
    assert mapped_agl(valley, sample(1, *position, -28), 3) is None
    assert mapped_agl(valley, sample(1, *position, float("nan")), 3) is None
    assert mapped_agl(valley, sample(1, *valley.local_to_geo(200, 0), 5), 3) is None
    assert mapped_agl(valley, replace(sample(1, *position, -7),
                      timestamp_utc=datetime.now(timezone.utc) - timedelta(seconds=4)), 3) is None
    assert mapped_agl(None, sample(1, *position, -7), 3) is None


@pytest.mark.asyncio
async def test_status_api_and_socket_reconnect(tmp_path):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    app = FastAPI()
    app.state.terrain_readiness = runtime
    app.state.telemetry_hub = hub
    app.include_router(terrain_router)
    app.include_router(events_router)

    class Socket:
        def __init__(self):
            self.app = app
            self.incoming = asyncio.Queue()
            self.outgoing = asyncio.Queue()

        async def accept(self):
            pass

        async def receive(self):
            return await self.incoming.get()

        async def send_json(self, payload):
            await self.outgoing.put(payload)

        async def next_event(self):
            return await asyncio.wait_for(self.outgoing.get(), 2)

        async def disconnect(self, task):
            await self.incoming.put({"type": "websocket.disconnect"})
            await asyncio.wait_for(task, 2)

    with TestClient(app) as client:
        assert client.get("/api/terrain/status").json() == PREPARING.wire()
    ws = Socket()
    task = asyncio.create_task(events_websocket(ws))
    try:
        assert await ws.next_event() == {"type": "terrain_status", "data": PREPARING.wire()}
        await publish_home(hub, grid)
        await runtime.refresh()
        await hub.publish(sample(2, *grid.local_to_geo(35, 0), 22))
        seen_ready = seen_agl = False
        while not (seen_ready and seen_agl):
            event = await ws.next_event()
            if event["type"] == "terrain_status":
                seen_ready = event["data"] == READY.wire()
            elif event["data"]["altitudeAglM"] == pytest.approx(18):
                assert event["data"]["relativeAltitudeM"] == 22
                seen_agl = True
    finally:
        await ws.disconnect(task)
    with TestClient(app) as client:
        assert client.get("/api/terrain/status").json() == READY.wire()
    ws = Socket()
    task = asyncio.create_task(events_websocket(ws))
    try:
        assert (await ws.next_event())["data"] == READY.wire()
        assert (await ws.next_event())["data"]["altitudeAglM"] == pytest.approx(18)
        vehicle.gps_ok = False
        event = await ws.next_event()
        assert event["type"] == "terrain_status"
        assert event["data"]["state"] == "UNAVAILABLE"
    finally:
        await ws.disconnect(task)
    ws = Socket()
    task = asyncio.create_task(events_websocket(ws))
    try:
        assert (await ws.next_event())["data"]["state"] == "UNAVAILABLE"
        assert (await ws.next_event())["data"]["altitudeAglM"] is None
    finally:
        await ws.disconnect(task)


async def mission_setup(tmp_path):
    runtime, hub, vehicle, grid = make_runtime(tmp_path)
    service = MissionService(hub, PlanningSettings(18, 10), 3, 2000, 10000,
                             vehicle=vehicle, terrain_readiness=runtime, takeoff_timeout_s=.5)
    runtime.can_prepare = lambda: service.state in (MissionState.IDLE, MissionState.PLANNING, MissionState.COMPLETED)
    await publish_home(hub, grid)
    await runtime.refresh()
    area = SearchArea(tuple(GeoPoint(*grid.local_to_geo(n, w)) for n, w in (
        (18, -10), (35, -10), (35, 10), (18, 10),
    )))
    plan = await service.preview_route(area)
    return runtime, hub, vehicle, grid, service, plan


@pytest.mark.asyncio
async def test_preview_rejects_polygon_outside_safety_margin(tmp_path):
    runtime, hub, vehicle, grid, service, _ = await mission_setup(tmp_path)
    area = SearchArea(tuple(GeoPoint(*grid.local_to_geo(n, w)) for n, w in (
        (100, -10), (115, -10), (115, 10), (100, 10),
    )))
    with pytest.raises(MissionPlanningError, match="safety margin"):
        await service.preview_route(area)
    assert service.proposed_plan is None
    assert vehicle.arm_calls == 0


@pytest.mark.asyncio
async def test_commence_revalidates_readiness_before_any_flight_command(tmp_path):
    runtime, hub, vehicle, grid, service, plan = await mission_setup(tmp_path)
    vehicle.gps_ok = False
    with pytest.raises(MissionExecutionError) as error:
        await service.commence(plan.plan_id)
    assert error.value.details["reason"] == "TERRAIN_UNAVAILABLE"
    assert vehicle.guided_calls == vehicle.arm_calls == 0
    assert vehicle.rtl_settings == []
    assert service.current_execution is None


@pytest.mark.asyncio
async def test_changed_home_after_arm_prevents_takeoff_and_allows_recovery(tmp_path):
    runtime, hub, vehicle, grid, service, plan = await mission_setup(tmp_path)
    vehicle.change_home_on_arm = True
    try:
        with pytest.raises(MissionExecutionError):
            await service.commence(plan.plan_id)
        assert vehicle.arm_calls == 1
        assert vehicle.takeoff_calls == []
        assert vehicle.rtl_calls == 1
        assert service.state == MissionState.RETURNING_HOME
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_runtime_uses_prepared_grid_and_blocks_resume_but_not_stop(tmp_path):
    runtime, hub, vehicle, grid, service, plan = await mission_setup(tmp_path)
    task = asyncio.create_task(service.commence(plan.plan_id))
    try:
        await wait_until(lambda: bool(vehicle.takeoff_calls))
        await hub.publish(sample(2, *grid.local_to_geo(0, 0), vehicle.takeoff_calls[-1]))
        execution = await task
        assert vehicle.rtl_settings == [runtime.rtl_altitude_m]
        assert service._terrain_grid is runtime.grid
        assert execution.state == MissionState.RUNNING
        await service.pause(execution.execution_id)
        vehicle.gps_ok = False
        with pytest.raises(MissionExecutionError):
            await service.resume(execution.execution_id)
        with pytest.raises(MissionExecutionError):
            await service.take_controls(execution.execution_id)
        await hub.publish(replace(hub.latest, timestamp_utc=datetime.now(timezone.utc) - timedelta(seconds=4)))
        await service.stop(execution.execution_id)
        assert vehicle.rtl_calls == 1
        assert execution.state == MissionState.RETURNING_HOME
        assert execution.resume_checkpoint is None
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await service.shutdown()


@pytest.mark.asyncio
async def test_live_terrain_loss_neutralizes_manual_input_and_requires_release(tmp_path):
    from test_manual_control_integration import service_with_running, input_frame
    from app.domain.models.mission_state import FlightActivity

    service, hub, vehicle, _, execution = await service_with_running()
    grid = service._terrain_grid
    runtime, _, reference, _ = make_runtime(tmp_path, grid=grid)
    runtime.hub = hub
    runtime.get_vehicle_status = vehicle.get_status
    runtime.grid, runtime._prepared_home, runtime._result = grid, reference.home, READY
    service._terrain_readiness = runtime
    await service.take_controls("exec-1")
    reference.gps_ok = False
    with pytest.raises(MissionExecutionError):
        await service.open_manual_channel()
    reference.gps_ok = True
    epoch = (await service.open_manual_channel())["controlEpoch"]
    await service.manual_channel_input(epoch, input_frame(epoch, 1))
    await service.manual_channel_input(epoch, input_frame(epoch, 2, forward=1))
    assert vehicle.commands[-1][1] == 2.0
    reference.gps_ok = False
    assert not (await service.manual_channel_input(epoch, input_frame(epoch, 3, forward=1)))["accepted"]
    assert vehicle.commands[-1] == ("velocity", 0.0, 0.0, 0.0, 0.0)
    reference.gps_ok = True
    await service.manual_channel_input(epoch, input_frame(epoch, 4, forward=1))
    assert vehicle.commands[-1] == ("velocity", 0.0, 0.0, 0.0, 0.0)
    await service.manual_channel_input(epoch, input_frame(epoch, 5))
    await service.manual_channel_input(epoch, input_frame(epoch, 6, forward=1))
    assert vehicle.commands[-1][1] == 2.0
    reference.gps_ok = False
    await service.give_controls("exec-1")
    assert execution.flight_activity == FlightActivity.HOLDING
    assert vehicle.flight_mode == "BRAKE"


@pytest.mark.asyncio
async def test_revisit_and_continue_cannot_bypass_readiness(tmp_path):
    from app.vision.candidate_store import CandidateStore
    from test_historical_detection_revisit import candidate

    runtime, hub, vehicle, grid, service, plan = await mission_setup(tmp_path)
    task = asyncio.create_task(service.commence(plan.plan_id))
    try:
        await wait_until(lambda: bool(vehicle.takeoff_calls))
        await hub.publish(sample(2, *grid.local_to_geo(0, 0), vehicle.takeoff_calls[-1]))
        execution = await task
        service._candidate_store = CandidateStore("test")
        record = candidate(service._candidate_store, execution.execution_id, grid)
        await service.pause(execution.execution_id)
        vehicle.gps_ok = False
        with pytest.raises(MissionExecutionError) as error:
            await service.revisit(execution.execution_id, record.candidate_id)
        assert error.value.details["reason"] == "TERRAIN_UNAVAILABLE"
        await service.stop(execution.execution_id)
        vehicle.armed = False
        await publish_home(hub, grid)
        await wait_until(lambda: execution.state == MissionState.INTERRUPTED)
        with pytest.raises(MissionExecutionError) as error:
            await service.continue_mission(execution.execution_id)
        assert error.value.details["reason"] == "TERRAIN_UNAVAILABLE"
        assert vehicle.arm_calls == 1
        assert len(vehicle.takeoff_calls) == 1
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await service.shutdown()
