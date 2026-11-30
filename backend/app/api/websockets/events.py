import asyncio

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.api.schemas.telemetry import telemetry_event_from_sample
from app.api.schemas.mission_execution import mission_update_event_from_snapshot
from app.runtime.mission_hub import MissionHub
from app.coverage.publication import CoveragePublication
from app.runtime.telemetry_hub import TelemetryHub
from app.runtime.terrain_readiness import TerrainReadiness
from app.vision.vision_runtime import VisionRuntime
from app.vision.candidate_store import CandidateStore
from app.api.schemas.detections import candidate_event


router = APIRouter()


@router.websocket("/ws/events")
async def events_websocket(websocket: WebSocket) -> None:
    coverage: CoveragePublication | None = getattr(websocket.app.state, "coverage_publication", None)
    coverage_revision = coverage.revision if coverage is not None else 0

    await websocket.accept()

    telemetry_hub: TelemetryHub = websocket.app.state.telemetry_hub
    mission_hub: MissionHub | None = getattr(
        websocket.app.state, "mission_hub", None
    )
    # the mission hub may be absent in older telemetry-only test setups
    mission_queue = None
    if mission_hub is not None:
        mission_queue, mission_latest = mission_hub.subscribe()
    else:
        mission_latest = None

    vision_runtime: VisionRuntime | None = getattr(
        websocket.app.state, "vision_runtime", None
    )
    vision_queue = None
    if vision_runtime is not None:
        vision_queue, vision_latest = vision_runtime.subscribe()
    else:
        vision_latest = None

    candidate_store: CandidateStore | None = getattr(
        websocket.app.state, "candidate_store", None
    )
    candidate_queue = candidate_store.subscribe() if candidate_store is not None else None

    terrain: TerrainReadiness | None = getattr(websocket.app.state, "terrain_readiness", None)
    terrain_latest = terrain.status if terrain is not None else None

    async def send_telemetry(sample):
        agl = terrain.agl(sample) if terrain is not None else None
        event = telemetry_event_from_sample(sample, agl)
        payload = event.model_dump(mode="json", by_alias=True, exclude_none=True)
        payload["data"]["altitudeAglM"] = agl
        await websocket.send_json(payload)

    pending: set[asyncio.Task] = set()
    disconnect_wait: asyncio.Task | None = None
    try:
        # send the latest known data first, so reconnecting clients catch up
        telemetry_version, telemetry_latest = await telemetry_hub.get_latest()
        if terrain_latest is not None:
            await websocket.send_json({"type": "terrain_status", "data": terrain_latest.wire()})
        if telemetry_latest is not None:
            await send_telemetry(telemetry_latest)

        if mission_latest is not None:
            event = mission_update_event_from_snapshot(mission_latest)
            await websocket.send_json(event.model_dump(mode="json", by_alias=True, exclude_none=True))

        if vision_latest is not None:
            await websocket.send_json({
                "type": "vision_status",
                "data": vision_latest.model_dump(mode="json", by_alias=True),
            })

        # incoming messages are only used to detect disconnects
        # mission commands still go through the HTTP API
        disconnect_wait = asyncio.create_task(websocket.receive())

        while True:
            telemetry_wait = asyncio.create_task(
                telemetry_hub.wait_for_update(telemetry_version)
            )
            pending = {telemetry_wait}
            mission_wait = None
            if mission_queue is not None:
                mission_wait = asyncio.create_task(mission_queue.get())
                pending.add(mission_wait)

            vision_wait = None
            if vision_queue is not None:
                vision_wait = asyncio.create_task(vision_queue.get())
                pending.add(vision_wait)

            candidate_wait = None
            if candidate_queue is not None:
                candidate_wait = asyncio.create_task(candidate_queue.get())
                pending.add(candidate_wait)

            terrain_wait = None
            if terrain is not None:
                terrain_wait = asyncio.create_task(terrain.wait_for_change(terrain_latest))
                pending.add(terrain_wait)

            coverage_wait = None
            if coverage is not None:
                coverage_wait = asyncio.create_task(coverage.wait_for_update(coverage_revision))
                pending.add(coverage_wait)

            # one socket carries telemetry, mission, vision health and coverage updates
            done, remaining = await asyncio.wait(
                pending | {disconnect_wait},
                return_when=asyncio.FIRST_COMPLETED,
            )
            pending = remaining - {disconnect_wait}
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            pending = set()

            if disconnect_wait in done:
                message = disconnect_wait.result()
                if message["type"] == "websocket.disconnect":
                    break
                disconnect_wait = asyncio.create_task(websocket.receive())

            if terrain_wait is not None and terrain_wait in done:
                terrain_latest = terrain.status
                await websocket.send_json({"type": "terrain_status", "data": terrain_latest.wire()})

            if coverage_wait is not None and coverage_wait in done:
                event = coverage_wait.result()
                coverage_revision = event["data"]["revision"]
                await websocket.send_json(event)

            if telemetry_wait in done:
                telemetry_version, sample = telemetry_wait.result()
                if sample is not None:
                    await send_telemetry(sample)

            if mission_wait is not None and mission_wait in done:
                event = mission_update_event_from_snapshot(mission_wait.result())
                await websocket.send_json(
                    event.model_dump(mode="json", by_alias=True, exclude_none=True)
                )

            if vision_wait is not None and vision_wait in done:
                await websocket.send_json({
                    "type": "vision_status",
                    "data": vision_wait.result().model_dump(mode="json", by_alias=True),
                })

            if candidate_wait is not None and candidate_wait in done:
                event = candidate_event(candidate_wait.result())
                await websocket.send_json(event.model_dump(mode="json", by_alias=True))

    except WebSocketDisconnect:
        pass
    finally:
        # cancel outstanding waits and drop the subscription on disconnect
        for task in pending:
            task.cancel()
        if disconnect_wait is not None and not disconnect_wait.done():
            disconnect_wait.cancel()
        await asyncio.gather(
            *pending,
            *([disconnect_wait] if disconnect_wait is not None else []),
            return_exceptions=True,
        )
        if mission_hub is not None and mission_queue is not None:
            mission_hub.unsubscribe(mission_queue)
        if vision_runtime is not None and vision_queue is not None:
            vision_runtime.unsubscribe(vision_queue)
        if candidate_store is not None and candidate_queue is not None:
            candidate_store.unsubscribe(candidate_queue)
