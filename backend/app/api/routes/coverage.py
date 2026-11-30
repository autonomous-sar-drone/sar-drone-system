from fastapi import APIRouter, HTTPException, Request

from app.coverage.publication import CoverageActionNotAllowed, CoveragePublication

router = APIRouter(prefix='/api/coverage', tags=['coverage'])


@router.get('')
async def coverage_snapshot(request: Request):
    publication: CoveragePublication = request.app.state.coverage_publication
    await request.app.state.coverage_worker.prepare_plan()
    return publication.snapshot()


@router.post('/clear')
async def clear_coverage(request: Request):
    publication: CoveragePublication = request.app.state.coverage_publication
    # Prepare any new valid plan before calculating its reset percentage.
    await request.app.state.coverage_worker.prepare_plan()
    try:
        return publication.clear()
    except CoverageActionNotAllowed as error:
        raise HTTPException(status_code=409, detail={
            'code': 'COVERAGE_ACTION_NOT_ALLOWED', 'message': str(error), 'details': {},
        }) from error
