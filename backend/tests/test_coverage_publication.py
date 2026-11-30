import asyncio
import base64
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api.routes.coverage import router as coverage_router
from app.api.websockets.events import router as events_router
from app.coverage.publication import CoverageActionNotAllowed, CoveragePublication
from app.coverage.store import CoverageStore, EligiblePlan, TILE_BYTES
from app.domain.models.mission_state import MissionState
from app.runtime.telemetry_hub import TelemetryHub


def setup():
    store = CoverageStore()
    store.anchor(31.00584, -98.45218)
    mission = SimpleNamespace(state=MissionState.IDLE, proposed_plan=None, window=None)
    mission.coverage_window = lambda: mission.window
    publication = CoveragePublication(store, mission)
    return store, mission, publication


def select(store, mission, masks, plan_id='plan'):
    plan = EligiblePlan(plan_id, masks, sum(mask.bit_count() for mask in masks.values()))
    mission.proposed_plan = plan
    store.select(plan)


def test_snapshot_and_delta_wire_contract():
    store, mission, pub = setup()
    first = pub.snapshot()
    assert first == {'sessionId': store.session_id, 'revision': 0, 'tiles': [],
                     'planId': None, 'coveragePercent': None, 'accumulating': False,
                     'canClear': False, 'clearUnavailableReason': 'There is no coverage to clear.'}
    key, other = (0, 0), (-1, -1)
    mask = 1 | (1 << 7) | (1 << 8)
    select(store, mission, {key: mask | 2, other: 1 << 15740})
    store.merge({key: mask, other: 1 << 15740}, store.generation)
    mission.state = MissionState.RUNNING
    mission.window = ('exec', 'plan', 0, 1)
    store.accumulating = True
    result = pub.snapshot()
    assert result['revision'] == 1 and result['coveragePercent'] == 80.0
    assert result['accumulating'] and not result['canClear']
    assert len(result['tiles']) == 2
    tile = result['tiles'][1]
    raw = base64.b64decode(tile['observedBitmap'])
    assert len(raw) == TILE_BYTES and raw[:2] == b'\x81\x01' and not any(raw[2:])
    assert tile['cornersLonLat'][0] == pytest.approx([-98.45218, 31.00584])
    event = pub._latest
    assert event['type'] == 'coverage_update'
    d = event['data']
    assert not d['reset'] and d['revision'] == result['revision']
    assert d['tileUpdates'][0]['addedCells'] == [15740]
    assert d['tileUpdates'][1] == {k:v for k,v in tile.items() if k != 'observedBitmap'} | {'addedCells':[0,7,8]}
    assert pub.snapshot() == result
    store.merge({key: mask}, store.generation)
    pub.publish()
    assert pub.revision == 1
    store.merge({key: 2}, store.generation)
    pub.publish()
    assert pub._latest['data']['tileUpdates'][0]['addedCells'] == [1]
    assert pub.revision == 2


def test_metadata_only_replan_and_camera_loss():
    store, mission, pub = setup()
    select(store, mission, {(0,0): 3})
    store.merge({(0,0): 1}, store.generation)
    pub.publish()
    tiles = pub.snapshot()['tiles']
    select(store, mission, {(0,0): 1}, 'overlap')
    pub.publish()
    assert pub._latest['data']['coveragePercent'] == 100
    assert pub._latest['data']['tileUpdates'] == []
    assert pub.snapshot()['tiles'] == tiles
    mission.state = MissionState.RUNNING
    mission.window = ('exec','overlap',0,1)
    store.accumulating = True
    pub.publish()
    assert pub._latest['data']['accumulating']
    pub.observation_ready = lambda: False
    pub.publish()
    assert not pub._latest['data']['accumulating']
    assert pub.snapshot()['tiles'] == tiles
    mission.proposed_plan = None
    assert pub.snapshot()['planId'] is None
    assert pub.snapshot()['coveragePercent'] is None


@pytest.mark.parametrize('state', list(MissionState))
def test_clear_state_rules_and_revision(state):
    store, mission, pub = setup()
    mission.state = state
    with pytest.raises(CoverageActionNotAllowed, match='There is no coverage to clear'):
        pub.clear()
    select(store, mission, {(0,0): 3})
    store.merge({(0,0): 1}, store.generation)
    frame, plan, generation = store.frame, store.plan, store.generation
    initial = pub.snapshot()
    if state in (MissionState.RUNNING, MissionState.PREFLIGHT_CHECK, MissionState.RETURNING_HOME):
        assert not initial['canClear']
        with pytest.raises(CoverageActionNotAllowed) as error:
            pub.clear()
        assert str(error.value) == initial['clearUnavailableReason']
        assert pub.snapshot() == initial
        return
    assert initial['canClear'] and initial['clearUnavailableReason'] is None
    pub.observation_ready = lambda: False
    cleared = pub.clear()
    assert cleared['revision'] == initial['revision'] + 1
    assert cleared['sessionId'] == initial['sessionId']
    assert cleared['tiles'] == [] and cleared['coveragePercent'] == 0
    assert cleared['planId'] == initial['planId'] and not cleared['canClear']
    assert store.frame is frame and store.plan is plan
    assert store.merge({(0,0): 2}, generation) == 0
    assert pub._latest['data']['reset'] and pub._latest['data']['tileUpdates'] == []
    assert pub.snapshot() == cleared


def test_clear_without_plan_preserves_frame_and_null_percentage():
    store, mission, pub = setup()
    select(store, mission, {(0,0): 3})
    store.merge({(0,0): 1}, store.generation)
    mission.proposed_plan = None
    cleared = pub.clear()
    assert cleared['planId'] is None and cleared['coveragePercent'] is None
    assert store.frame is not None
    assert CoverageStore().session_id != store.session_id


@pytest.mark.asyncio
async def test_cancelled_wait_and_gap_recover_from_snapshot():
    store, mission, pub = setup()
    wait = asyncio.create_task(pub.wait_for_update(0))
    await asyncio.sleep(0)
    wait.cancel()
    await asyncio.gather(wait, return_exceptions=True)
    select(store, mission, {(0,0): 3})
    store.merge({(0,0): 1}, store.generation)
    pub.publish()
    store.merge({(0,0): 2}, store.generation)
    pub.publish()
    event = await asyncio.wait_for(pub.wait_for_update(0), 1)
    assert event['data']['revision'] == 2
    assert event['data']['tileUpdates'][0]['addedCells'] == [1]
    assert base64.b64decode(pub.snapshot()['tiles'][0]['observedBitmap'])[0] == 3


@pytest.mark.asyncio
async def test_rest_websocket_reset_and_reconnect():
    store, mission, pub = setup()
    select(store, mission, {(0,0): 3})
    store.merge({(0,0): 1}, store.generation)

    async def prepare_plan():
        pass

    app = FastAPI()
    app.state.coverage_worker = SimpleNamespace(prepare_plan=prepare_plan)
    app.state.coverage_publication = pub
    app.state.telemetry_hub = TelemetryHub()
    app.include_router(coverage_router)
    app.include_router(events_router)
    pub.publish()

    async def connect():
        # Exercise the actual ASGI WebSocket route with an orderly disconnect,
        # independent of TestClient's cancellation-on-exit race.
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()
        incoming.put_nowait({'type': 'websocket.connect'})
        scope = {'type': 'websocket', 'path': '/ws/events', 'root_path': '',
                 'headers': [], 'query_string': b'', 'scheme': 'ws',
                 'client': ('test', 1234), 'server': ('test', 80), 'subprotocols': []}
        task = asyncio.create_task(app(scope, incoming.get, outgoing.put))
        assert (await asyncio.wait_for(outgoing.get(), 1))['type'] == 'websocket.accept'
        return incoming, outgoing, task

    async def disconnect(incoming, task):
        incoming.put_nowait({'type': 'websocket.disconnect', 'code': 1000})
        await asyncio.wait_for(task, 1)

    async with AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
        initial = (await client.get('/api/coverage')).json()
        assert initial['coveragePercent'] == 50
        incoming, outgoing, task = await connect()
        try:
            mission.state = MissionState.RUNNING
            response = await client.post('/api/coverage/clear')
            assert response.status_code == 409
            assert response.json()['detail']['message'] == 'Stop or pause the search before clearing coverage.'
            pub.publish()
            message = await asyncio.wait_for(outgoing.get(), 1)
            assert not json.loads(message['text'])['data']['canClear']
            mission.state = MissionState.PAUSED
            response = await client.post('/api/coverage/clear')
            assert response.status_code == 200
            cleared = response.json()
            message = await asyncio.wait_for(outgoing.get(), 1)
            event = json.loads(message['text'])
            assert event['type'] == 'coverage_update'
            assert event['data']['reset'] and event['data']['revision'] == cleared['revision']
        finally:
            await disconnect(incoming, task)
        incoming, outgoing, task = await connect()
        try:
            assert (await client.get('/api/coverage')).json() == cleared
            response = await client.post('/api/coverage/clear')
            assert response.status_code == 409
            assert response.json() == {'detail': {'code': 'COVERAGE_ACTION_NOT_ALLOWED',
                'message': 'There is no coverage to clear.', 'details': {}}}
        finally:
            await disconnect(incoming, task)


@pytest.mark.asyncio
async def test_periodic_publication_batches_new_cells():
    store, mission, pub = setup()
    select(store, mission, {(0,0): 7})
    pub.start()
    try:
        initial = await asyncio.wait_for(pub.wait_for_update(0), 1)
        assert initial['data']['tileUpdates'] == []
        store.merge({(0,0): 1}, store.generation)
        store.merge({(0,0): 2}, store.generation)
        update = await asyncio.wait_for(pub.wait_for_update(initial['data']['revision']), 2)
        assert update['data']['revision'] == initial['data']['revision'] + 1
        assert update['data']['tileUpdates'][0]['addedCells'] == [0,1]
    finally:
        await pub.stop()
