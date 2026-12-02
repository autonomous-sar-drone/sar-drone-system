import asyncio

import pytest

from app.domain.models.mission_execution import RouteProgress
from app.domain.models.mission_state import FlightActivity, MissionState
from app.domain.models.route import Waypoint
from app.mission.route_progress import RouteProgressTracker
from app.vision.candidate_store import CandidateStore
from test_historical_detection_revisit import candidate, run_to_arrival
from test_manual_search_rejoin import _finish_rejoin
from test_mission_execution import FakeVehicle, commence_running, make_service, prepare_plan
from test_terrain_mission_flow import create_running, sample, wait_until
from test_terrain_navigation import terrain_grid
from app.runtime.telemetry_hub import TelemetryHub


def endpoints(service):
    return [command.target for command in service._navigation_commands if command.completes_visible]


async def arrive(hub, execution, target, index, sequence):
    await hub.publish(sample(sequence, target.latitude_deg, target.longitude_deg, target.altitude_m))
    await wait_until(lambda: len(execution.completed_targets) == index + 1)


@pytest.mark.asyncio
async def test_terrain_progress_excludes_transit_and_internal_targets_resets_for_new_execution():
    grid, hub, vehicle, service, plan, execution = await create_running()
    try:
        total = len(plan.route.waypoints) - 1
        assert execution.route_progress == RouteProgress((), None, total)
        first_internal = service._navigation_commands[0].target
        await hub.publish(sample(3, first_internal.latitude_deg, first_internal.longitude_deg,
                                 first_internal.altitude_m))
        await asyncio.sleep(0.02)
        assert execution.route_progress == RouteProgress((), None, total)
        for index, target in enumerate(endpoints(service)):
            await arrive(hub, execution, target, index, index + 4)
            assert execution.route_progress == RouteProgress(
                tuple(range(index)), index if index < total else None, total,
            )
        assert execution.state == MissionState.RETURNING_HOME
        vehicle.armed = False
        await hub.publish(sample(100, *grid.local_to_geo(0, 0)))
        await wait_until(lambda: execution.state == MissionState.COMPLETED)
        assert execution.route_progress == RouteProgress(tuple(range(total)), None, total)
        new_plan = await service.preview_route(plan.search_area)
        task = asyncio.create_task(service.commence(new_plan.plan_id))
        await wait_until(lambda: len(vehicle.takeoff_calls) == 2)
        await hub.publish(sample(101, *grid.local_to_geo(0, 0), vehicle.takeoff_calls[-1]))
        new = await task
        assert new.execution_id != execution.execution_id
        assert new.plan_id == new_plan.plan_id
        assert new.route_progress == RouteProgress((), None, len(new_plan.route.waypoints) - 1)
        assert execution.route_progress.completed_segment_indices == tuple(range(total))
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_revisit_and_manual_diversion_keep_completed_progress_and_rejoin_same_leg():
    grid, hub, vehicle, service, plan, execution = await create_running()
    try:
        targets = endpoints(service)
        total = len(targets) - 1
        assert total >= 2
        await arrive(hub, execution, targets[0], 0, 3)
        await arrive(hub, execution, targets[1], 1, 4)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        store = CandidateStore('s')
        service._candidate_store = store
        north, west = grid.geo_to_local(targets[2].latitude_deg, targets[2].longitude_deg)
        record = candidate(store, execution.execution_id, grid, north, west, targets[2].altitude_m)
        await service.revisit(execution.execution_id, record.candidate_id)
        assert execution.route_progress == RouteProgress((0,), None, total)
        await run_to_arrival(hub, service, execution, start_seq=5)
        assert execution.route_progress == RouteProgress((0,), None, total)
        await service.take_controls(execution.execution_id)
        assert execution.flight_activity == FlightActivity.MANUAL_CONTROL
        assert execution.route_progress == RouteProgress((0,), None, total)
        await service.give_controls(execution.execution_id)
        assert execution.route_progress == RouteProgress((0,), None, total)
        await service.resume(execution.execution_id)
        assert execution.flight_activity == FlightActivity.REJOINING
        assert execution.route_progress == RouteProgress((0,), None, total)
        await _finish_rejoin(hub, service, execution, 20)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        await arrive(hub, execution, targets[2], 2, 30)
        assert execution.route_progress.completed_segment_indices == (0, 1)
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_checkpoint_continuation_preserves_route_progress():
    hub, vehicle = TelemetryHub(), FakeVehicle()
    service = make_service(hub, vehicle)
    try:
        plan = await prepare_plan(service, hub)
        execution = await commence_running(service, hub, plan.plan_id)
        targets = plan.route.waypoints
        total = len(targets) - 1
        await arrive(hub, execution, targets[0], 0, 3)
        await arrive(hub, execution, targets[1], 1, 4)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        await service.pause(execution.execution_id)
        assert execution.route_progress == RouteProgress((0,), None, total)
        await service.resume(execution.execution_id)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        await service.stop(execution.execution_id)
        assert execution.route_progress == RouteProgress((0,), None, total)
        vehicle.armed = False
        await hub.publish(sample(5, 30.2672, -97.7431))
        await wait_until(lambda: execution.state == MissionState.INTERRUPTED)
        task = asyncio.create_task(service.continue_mission(execution.execution_id))
        await wait_until(lambda: len(vehicle.takeoff_calls) == 2)
        await hub.publish(sample(6, 30.2672, -97.7431, vehicle.takeoff_calls[-1]))
        assert await task is execution
        assert execution.route_progress == RouteProgress((0,), None, total)
        checkpoint = execution.active_target
        await hub.publish(sample(7, checkpoint.latitude_deg, checkpoint.longitude_deg, checkpoint.altitude_m))
        await wait_until(lambda: not service._resuming_to_checkpoint)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        await arrive(hub, execution, targets[2], 2, 8)
        assert execution.route_progress.completed_segment_indices == (0, 1)
    finally:
        await service.shutdown()


def test_rejoin_bypassing_leg_is_not_credited_even_when_search_reaches_endpoint():
    grid = terrain_grid()
    points = tuple(Waypoint(*grid.local_to_geo(n, 0), 19) for n in (0, 20, 40, 60))
    tracker = RouteProgressTracker(points, 3)
    def position(n):
        return sample(n, *grid.local_to_geo(n, 0), 19)
    tracker.reached(0, position(0))
    tracker.observe(position(2), 1)
    tracker.suspend()
    tracker.observe(position(20), 1)  # relocation, not search progress
    assert tracker.snapshot(1, True) == RouteProgress((), 0, 3)
    tracker.reached(1, position(20))  # subsequent stationary endpoint sample
    assert tracker.snapshot(2, True) == RouteProgress((), 1, 3)
    tracker.reached(2, position(40))
    assert tracker.snapshot(3, True) == RouteProgress((1,), 2, 3)
    tracker.suspend()
    tracker.observe(position(40), 3)  # rejoin at original departure
    tracker.reached(3, position(60))
    assert tracker.snapshot(4, False) == RouteProgress((1, 2), None, 3)


def test_zero_segment_route():
    tracker = RouteProgressTracker((Waypoint(30, -97, 19),), 3)
    assert tracker.snapshot(0, True) == RouteProgress((), None, 0)
    tracker.reached(0, sample(1, 30, -97, 19))
    assert tracker.snapshot(1, False) == RouteProgress((), None, 0)


@pytest.mark.asyncio
async def test_pause_recovery_returns_to_original_leg_instead_of_advancing():
    grid, hub, vehicle, service, plan, execution = await create_running()
    try:
        targets = endpoints(service)
        total = len(targets) - 1
        await arrive(hub, execution, targets[0], 0, 3)
        assert execution.route_progress == RouteProgress((), 0, total)
        # Fresh sample after the first leg was dispatched; pause before the
        # monitor needs to consume it. The departure must not be lost.
        await hub.publish(sample(4, targets[0].latitude_deg, targets[0].longitude_deg,
                                 targets[0].altitude_m))
        await service.pause(execution.execution_id)
        anchor = service._route_departure_anchor
        assert anchor is not None
        assert execution.route_progress == RouteProgress((), None, total)
        await service.resume(execution.execution_id)
        assert execution.route_progress == RouteProgress((), None, total)
        assert service._recovery_commands[-1].latitude_deg == anchor.position.latitude_deg
        assert service._recovery_commands[-1].longitude_deg == anchor.position.longitude_deg
        await _finish_rejoin(hub, service, execution, 5)
        assert execution.route_progress == RouteProgress((), 0, total)
        await arrive(hub, execution, targets[1], 1, 15)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        await arrive(hub, execution, targets[2], 2, 16)
        assert execution.route_progress == RouteProgress((0, 1), 2, total)
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_route_progress_clears_active_leg_after_guidance_failure():
    grid, hub, vehicle, service, plan, execution = await create_running()
    try:
        targets = endpoints(service)
        total = len(targets) - 1
        await arrive(hub, execution, targets[0], 0, 3)
        await arrive(hub, execution, targets[1], 1, 4)
        assert execution.route_progress == RouteProgress((0,), 1, total)
        vehicle.armed = False
        await hub.publish(sample(5, targets[1].latitude_deg, targets[1].longitude_deg, targets[1].altitude_m))
        await wait_until(lambda: service.background_execution_error is not None)
        assert execution.route_progress == RouteProgress((0,), None, total)
    finally:
        await service.shutdown()


def test_recovery_arrival_tolerance_does_not_make_a_valid_leg_look_skipped():
    grid = terrain_grid()
    points = tuple(Waypoint(*grid.local_to_geo(n, 0), 19) for n in (0, 20))
    tracker = RouteProgressTracker(points, 3)
    def position(n):
        return sample(n, *grid.local_to_geo(n, 0), 19)
    tracker.reached(0, position(0))
    tracker.observe(position(5), 1)
    tracker.suspend()
    tracker.observe(position(8.8), 1, rejoin_target=Waypoint(*grid.local_to_geo(7.5, 0), 19))
    tracker.reached(1, position(20))
    assert tracker.snapshot(2, False) == RouteProgress((0,), None, 1)


def test_confirmed_recovery_target_that_bypasses_search_still_does_not_count():
    grid = terrain_grid()
    points = tuple(Waypoint(*grid.local_to_geo(n, 0), 19) for n in (0, 20))
    tracker = RouteProgressTracker(points, 3)
    tracker.reached(0, sample(1, *grid.local_to_geo(0, 0), 19))
    tracker.observe(sample(2, *grid.local_to_geo(5, 0), 19), 1)
    tracker.suspend()
    tracker.observe(sample(3, *grid.local_to_geo(8, 0), 19), 1,
                    rejoin_target=Waypoint(*grid.local_to_geo(9, 0), 19))
    tracker.reached(1, sample(4, *grid.local_to_geo(20, 0), 19))
    assert tracker.snapshot(2, False) == RouteProgress((), None, 1)


@pytest.mark.asyncio
async def test_pause_manual_revisit_preserves_original_leg_even_after_hold_drift():
    grid, hub, vehicle, service, plan, execution = await create_running()
    try:
        targets = endpoints(service)
        await arrive(hub, execution, targets[0], 0, 3)
        start = grid.geo_to_local(targets[0].latitude_deg, targets[0].longitude_deg)
        end = grid.geo_to_local(targets[1].latitude_deg, targets[1].longitude_deg)
        def along(fraction):
            return grid.local_to_geo(*(a + (b-a)*fraction for a,b in zip(start,end)))
        departure = along(0.2)
        await hub.publish(sample(4, *departure, targets[0].altitude_m))
        await service.pause(execution.execution_id)
        anchor = service._route_departure_anchor
        assert anchor is not None
        assert (anchor.position.latitude_deg, anchor.position.longitude_deg) == departure
        # The vehicle is now holding farther along the same leg. Do not replace
        # the original autonomous departure with this or the later diversion.
        await hub.publish(sample(5, *along(0.8), targets[1].altitude_m))
        await service.take_controls(execution.execution_id)
        assert service._route_departure_anchor is anchor
        await service.give_controls(execution.execution_id)
        store = CandidateStore('s')
        service._candidate_store = store
        record = candidate(store, execution.execution_id, grid, *start, targets[0].altitude_m)
        await service.revisit(execution.execution_id, record.candidate_id)
        await run_to_arrival(hub, service, execution, start_seq=6)
        assert service._route_departure_anchor is anchor
        assert execution.route_progress.completed_segment_indices == ()
        await service.resume(execution.execution_id)
        await _finish_rejoin(hub, service, execution, 20)
        await arrive(hub, execution, targets[1], 1, 30)
        assert execution.route_progress.completed_segment_indices == (0,)
    finally:
        await service.shutdown()
