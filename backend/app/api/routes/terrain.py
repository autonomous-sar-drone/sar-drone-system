from fastapi import APIRouter, Request

from app.runtime.terrain_readiness import TerrainReadiness


router = APIRouter(prefix="/api/terrain", tags=["terrain"])


@router.get("/status")
async def terrain_status(request: Request) -> dict[str, str | None]:
    terrain: TerrainReadiness = request.app.state.terrain_readiness
    return terrain.status.wire()
