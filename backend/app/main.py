from fastapi import FastAPI

from app.api.routes.missions import router as missions_router
from app.api.routes.terrain import router as terrain_router
from app.api.routes.coverage import router as coverage_router
from app.api.routes.vision import router as vision_router
from app.api.routes.detections import router as detections_router
from app.api.routes.route_planning import router as route_planning_router
from app.api.websockets.events import router as events_router
from app.api.websockets.manual_control import router as manual_control_router
from app.bootstrap import lifespan

app = FastAPI(lifespan=lifespan)

# telemetry and mission changes share one WebSocket, commands use the HTTP routes
app.include_router(events_router)
app.include_router(manual_control_router)
app.include_router(route_planning_router)
app.include_router(missions_router)
app.include_router(terrain_router)
app.include_router(coverage_router)
app.include_router(vision_router)
app.include_router(detections_router)
