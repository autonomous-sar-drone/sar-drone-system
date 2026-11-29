import asyncio
from dataclasses import replace
import math
import time
from types import SimpleNamespace

import pytest

from app.coverage.store import CoverageFrame, CoverageStore, TILE_BYTES, build_plan, observed_cells
from app.coverage.worker import CoverageWorker
from app.domain.models.search_area import GeoPoint, SearchArea
from app.vision.camera_footprint import capture_pose, project_footprint, project_footprint_diagnostic
from test_camera_footprint import G, frame_and_history, pose, terrain
from test_route_progress import arrive, endpoints
from test_terrain_mission_flow import create_running


def area(frame, coords, plan_id='plan'):
    return SimpleNamespace(plan_id=plan_id, search_area=SearchArea(tuple(
        GeoPoint(*frame.local_to_geo(n, w)) for n, w in coords)))


def rectangle(frame, n0, w0, n1, w1, plan_id='plan'):
    return area(frame, [(n0,w0),(n1,w0),(n1,w1),(n0,w1)], plan_id)


def test_contract_coordinates_and_bitmap():
    frame = CoverageFrame(31.00584, -98.45218)
    assert frame.address(*frame.geo_to_local(31.005740784, -98.452106700)) == (0,0,643)
    assert frame.address(*frame.geo_to_local(31.005939216, -98.452253300)) == (-1,-1,15740)
    expected = [(-98.452180000,31.005840000),(-98.449499328,31.005839972),
                (-98.449499393,31.003530952),(-98.452180000,31.003530980)]
    for got, want in zip(frame.corners((0,0)), expected):
        assert got == pytest.approx(want, abs=1e-8)
    data = ((1<<0)|(1<<7)|(1<<8)).to_bytes(TILE_BYTES, 'little')
    assert data[:2] == b'\x81\x01' and len(data) == 2048
    assert frame.address(0,0) == (0,0,0)
    assert frame.address(-256,-256) == (1,1,0)
    assert frame.address(.001,.001) == (-1,-1,16383)


def test_unique_cells_history_replan_and_clear():
    store = CoverageStore()
    store.anchor(31.00584,-98.45218)
    frame = store.frame
    session = store.session_id
    store.anchor(31.1,-98.1)
    assert store.frame is frame
    first = build_plan(frame, rectangle(frame,-8,-8,8,8))
    assert first.count == 64
    store.select(first)
    gen = store.generation
    key = (0,0)
    assert store.merge({key: 1 | (1<<10000)},gen) == 1
    assert store.merge({key: 1},gen) == 0
    assert store.coverage_percent == 1.6
    second = build_plan(frame, rectangle(frame,-4,-4,0,0,'new'))
    store.select(second)
    assert store.observed_count == 1 and second.count == 4
    assert store.coverage_percent == 25.0
    assert store.merge({key: 2},gen) == 0
    store.select(None)
    assert store.coverage_percent is None and store.observed_count == 1
    store.select(second)
    gen = store.generation
    store.clear()
    assert store.coverage_percent == 0 and store.session_id == session
    assert store.frame is frame and store.merge({key: 2},gen) == 0


def test_concave_polygon_empty_plan_and_configured_cells():
    frame = CoverageFrame(31.00584,-98.45218,1)
    plan = build_plan(frame,area(frame,[(0,0),(0,4),(2,4),(2,2),(4,2),(4,0)]))
    assert plan.count == 12
    store = CoverageStore(1)
    store.select(build_plan(frame, rectangle(frame,.1,.1,.3,.3)))
    assert store.coverage_percent is None
    with pytest.raises(ValueError):
        CoverageStore(0)


def test_accumulation_uses_visibility_not_corner_polygon_and_supports_other_origin():
    grid = terrain(lambda n,w: 14. if n == 8 else 0.)
    footprint = project_footprint(grid,pose(grid),G)
    for frame in (CoverageFrame(31.00584,-98.45218), CoverageFrame(*grid.local_to_geo(.3,.5))):
        plan = build_plan(frame, rectangle(frame,-5,-5,30,5))
        updates = observed_cells(frame,plan,{},footprint)
        assert updates
        for n,w in ((5,1),(19,1)):
            lat,lon = grid.local_to_geo(n,w)
            tr,tc,i = frame.address(*frame.geo_to_local(lat,lon))
            assert bool(updates.get((tr,tc),0) & (1<<i)) == (n==5)
        assert all(mask & ~plan.masks[key] == 0 for key,mask in updates.items())
        assert observed_cells(frame,plan,updates,footprint) == {}


def test_diagnostics_identify_pose_timing_geometry_and_calibration():
    grid = terrain(lambda n,w: -min(max(n,0),20))
    frame,hist = frame_and_history(grid)
    assert capture_pose(frame,hist,G,None,now_unix_ms=100050)[1] == 'terrain_unavailable'
    assert capture_pose(replace(frame,width=320),hist,G,grid,now_unix_ms=100050)[1] == 'camera_calibration_mismatch'
    assert capture_pose(frame,hist,G,grid,now_unix_ms=102000)[1] == 'frame_age=1995ms'
    assert hist.lookup_at_capture(100300,allow_below_home=True)[1] == 'attitude_age=290ms'
    assert hist.lookup_at_capture(100600,allow_below_home=True)[1] == 'position_age=600ms'
    hist.add_attitude(SimpleNamespace(time_boot_ms=2000,roll=0,pitch=0,yaw=0),at_unix_ms=100005)
    assert hist.lookup_at_capture(100005,allow_below_home=True)[1] == 'pose_boot_skew=1000ms'
    assert project_footprint_diagnostic(grid,pose(grid,pitch=math.radians(80)),G)[1] == 'camera_horizon'


def live_inputs():
    grid = terrain(lambda n,w: -min(max(n,0),20))
    frame,hist = frame_and_history(grid)
    now = time.time_ns()//1_000_000
    p = hist._positions[-1]
    att = hist._attitudes[-1]
    hist._positions[-1] = replace(p,at_unix_ms=now-20)
    hist._attitudes[-1] = replace(att,at_unix_ms=now-10)
    frame = replace(frame,capture_unix_ms=now-15)
    store = CoverageStore()
    store.anchor(grid.origin_latitude_deg,grid.origin_longitude_deg)
    plan = rectangle(store.frame,24,-20,60,20)
    mission = SimpleNamespace(proposed_plan=plan,window=('exec','plan',now-100))
    mission.coverage_window = lambda: mission.window
    receiver = SimpleNamespace(frame=frame)
    receiver.latest = lambda: receiver.frame
    worker = CoverageWorker(store,mission,receiver,hist,G,lambda: None,lambda: grid,lambda: True)
    return store,worker,mission,receiver,frame


@pytest.mark.asyncio
async def test_live_frames_accumulate_and_duplicates_do_not_recredit():
    store,worker,mission,receiver,frame = live_inputs()
    await worker.tick()
    assert store.observed_count == 0
    await worker.tick()
    assert store.observed_count > 0 and store.accumulating
    before = store.observed_count
    await worker.tick()
    assert store.observed_count == before and not store.accumulating
    mission.window = None
    await worker.tick()
    assert store.observed_count == before


@pytest.mark.asyncio
async def test_queued_frame_from_old_interval_or_clear_does_not_count():
    store,worker,mission,receiver,frame = live_inputs()
    await worker.tick()
    mission.window = None
    await worker.tick()
    mission.window = ('exec','plan',frame.capture_unix_ms+1)
    await worker.tick()
    await worker.tick()
    assert store.observed_count == 0
    mission.window = ('exec','plan',frame.capture_unix_ms-1)
    receiver.frame = replace(frame,frame_id=2)
    await worker.tick()
    store.clear()
    await worker.tick()
    assert store.observed_count == 0 and not store.accumulating


@pytest.mark.asyncio
async def test_inflight_calculation_rejected_after_context_change(monkeypatch):
    store,worker,mission,receiver,frame = live_inputs()
    await worker.tick()
    original = asyncio.to_thread
    async def interleave(function,*args):
        result = await original(function,*args)
        mission.window = None
        return result
    monkeypatch.setattr(asyncio,'to_thread',interleave)
    await worker.tick()
    assert store.observed_count == 0 and not store.accumulating


@pytest.mark.asyncio
async def test_mission_window_excludes_initial_transit_manual_rejoin_and_rtl():
    grid,hub,vehicle,service,plan,execution = await create_running()
    try:
        targets = endpoints(service)
        assert service.coverage_window() is None
        await arrive(hub,execution,targets[0],0,3)
        first = service.coverage_window()
        assert first and first[:2] == (execution.execution_id,plan.plan_id)
        await arrive(hub,execution,targets[1],1,4)
        assert service.coverage_window() == first
        await service.take_controls(execution.execution_id)
        assert service.coverage_window() is None
        await service.give_controls(execution.execution_id)
        assert service.coverage_window() is None
        await service.resume(execution.execution_id)
        assert service.coverage_window() is None
        from test_manual_search_rejoin import _finish_rejoin
        await _finish_rejoin(hub,service,execution,20)
        second = service.coverage_window()
        assert second and second[2] >= first[2] and second[3] > first[3]
        for index,target in enumerate(targets[2:],2):
            await arrive(hub,execution,target,index,30+index)
        assert service.coverage_window() is None
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_camera_loss_retains_history_and_rejects_stale_frame():
    store,worker,mission,receiver,frame = live_inputs()
    await worker.tick()
    await worker.tick()
    before = store.observed_count
    assert before > 0
    receiver.frame = replace(frame,frame_id=2)
    worker.camera_ready = lambda: False
    await worker.tick()
    assert not store.accumulating and store.observed_count == before
    worker.camera_ready = lambda: True
    receiver.frame = replace(frame,frame_id=3,capture_unix_ms=frame.capture_unix_ms-2000)
    mission.window = ('exec','plan',frame.capture_unix_ms-3000)
    await worker.tick()
    await worker.tick()
    assert not store.accumulating and store.observed_count == before
    assert worker._rejected['frame_age'] == 1


@pytest.mark.asyncio
async def test_valid_repeated_ground_observations_remain_accumulating():
    store,worker,mission,receiver,frame = live_inputs()
    await worker.tick()
    await worker.tick()
    before = store.observed_count
    receiver.frame = replace(frame,frame_id=2)
    await worker.tick()
    await worker.tick()
    assert store.accumulating and store.observed_count == before
