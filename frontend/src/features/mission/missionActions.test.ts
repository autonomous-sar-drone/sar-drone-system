import { describe, expect, it } from 'vitest';
import { activityDetail, activityLabel, missionActions } from './missionActions';
import type {
  FlightActivity,
  HoldReason,
  MissionState,
  MissionUpdateData,
} from '../../types/mission';

function mission(
  missionState: MissionState,
  flightActivity: FlightActivity | null = null,
  extra: Partial<MissionUpdateData> = {},
): MissionUpdateData {
  return {
    executionId: 'exec-1',
    planId: 'plan-1',
    missionState,
    activeTarget: null,
    interruptionReason: null,
    runtimeError: null,
    timestamp: '2026-11-17T15:00:00.000Z',
    flightActivity,
    holdReason: null,
    activeRevisitCandidateId: null,
    manualControlReady: false,
    routeProgress: null,
    ...extra,
  };
}

const hold = (reason: HoldReason) => mission('PAUSED', 'HOLDING', { holdReason: reason });

describe('activityLabel', () => {
  it('names each activity the way the operator sees it', () => {
    expect(activityLabel('RUNNING', 'SEARCHING', null, null)).toBe('Searching');
    expect(activityLabel('PAUSED', 'MANUAL_CONTROL', null, null)).toBe('Manual control active');
    expect(activityLabel('PAUSED', 'HOLDING', null, null)).toBe('Holding position');
    expect(activityLabel('PAUSED', 'HOLDING', 'OPERATOR_PAUSE', null)).toBe('Holding position');
    expect(activityLabel('PAUSED', 'PREPARING_REJOIN', null, null)).toBe('Preparing to rejoin search');
    expect(activityLabel('PAUSED', 'REJOINING', null, null)).toBe('Rejoining search route');
  });

  it('distinguishes a viewpoint hold from an ordinary one', () => {
    // Same activity, different situations: one can rejoin the route, the other is
    // where a revisit ended.
    expect(activityLabel('PAUSED', 'HOLDING', 'REVISIT_ARRIVAL', null)).toBe('Holding at viewpoint');
  });

  it('shows the candidate number while revisiting', () => {
    expect(activityLabel('PAUSED', 'REVISITING', null, 7)).toBe('Revisiting detection #7');
  });

  it('stays generic rather than printing an opaque id when the number is unknown', () => {
    expect(activityLabel('PAUSED', 'REVISITING', null, null)).toBe('Revisiting a detection');
  });

  it('defers to the existing lifecycle copy where the table says to', () => {
    expect(activityLabel('RETURNING_HOME', null, null, null)).toBeNull();
    expect(activityLabel('PREFLIGHT_CHECK', null, null, null)).toBeNull();
    expect(activityLabel('INTERRUPTED', null, null, null)).toBeNull();
    expect(activityLabel('COMPLETED', null, null, null)).toBeNull();
  });
});

describe('activityDetail', () => {
  it('stops claiming the aircraft is holding when the operator is flying it', () => {
    // The PAUSED lifecycle copy says "Holding position. Resume to carry on from the
    // next waypoint." That is false during manual flight, during a rejoin, and
    // during a revisit, and it is the kind of stale reassurance that matters here.
    expect(activityDetail('PAUSED', 'MANUAL_CONTROL', null)).toBe(
      'You are flying. Give controls back to hold position.',
    );
    expect(activityDetail('PAUSED', 'REVISITING', null)).toBe(
      'Flying to the viewpoint this sighting was captured from.',
    );
    expect(activityDetail('PAUSED', 'REJOINING', null)).toBe('Flying back to the search route.');
    expect(activityDetail('PAUSED', 'PREPARING_REJOIN', null)).toBe(
      'Lining up to rejoin the search route.',
    );
  });

  it('distinguishes a viewpoint hold from an operator pause', () => {
    expect(activityDetail('PAUSED', 'HOLDING', 'REVISIT_ARRIVAL')).toBe(
      'At the stored viewpoint. Resume to carry on from the next waypoint.',
    );
    expect(activityDetail('PAUSED', 'HOLDING', 'OPERATOR_PAUSE')).toBeNull();
  });

  it('leaves every other state to the existing lifecycle copy', () => {
    expect(activityDetail('RUNNING', 'SEARCHING', null)).toBeNull();
    expect(activityDetail('RETURNING_HOME', null, null)).toBeNull();
    expect(activityDetail('COMPLETED', null, null)).toBeNull();
  });

  it('is what missionActions reports as the detail line', () => {
    expect(missionActions(mission('PAUSED', 'MANUAL_CONTROL')).detail).toBe(
      'You are flying. Give controls back to hold position.',
    );
    // Unchanged where no activity applies.
    expect(missionActions(mission('PAUSED')).detail).toBe(
      missionActions(mission('PAUSED', 'HOLDING', { holdReason: 'OPERATOR_PAUSE' })).detail,
    );
  });
});

describe('availability table', () => {
  it('RUNNING + SEARCHING offers take, pause, stop and revisit', () => {
    const a = missionActions(mission('RUNNING', 'SEARCHING'));
    expect(a.label).toBe('Searching');
    expect(a.takeControls.available).toBe(true);
    expect(a.pause.available).toBe(true);
    expect(a.stop.available).toBe(true);
    expect(a.revisit.available).toBe(true);
    expect(a.giveControls.available).toBe(false);
    expect(a.cancelRevisit.available).toBe(false);
    expect(a.manualActive).toBe(false);
  });

  it('PAUSED + MANUAL_CONTROL offers give and stop only', () => {
    const a = missionActions(mission('PAUSED', 'MANUAL_CONTROL'));
    expect(a.label).toBe('Manual control active');
    expect(a.giveControls.available).toBe(true);
    expect(a.stop.available).toBe(true);
    expect(a.manualActive).toBe(true);
    expect(a.takeControls.available).toBe(false);
    expect(a.resumeSearch.available).toBe(false);
    expect(a.revisit.available).toBe(false);
  });

  it('will not resume the search straight out of manual control', () => {
    // Rejoining from a hand-flown position is a backend manoeuvre that starts from a
    // confirmed hold, so control comes back first.
    const a = missionActions(mission('PAUSED', 'MANUAL_CONTROL'));
    expect(a.resumeSearch.reason).toBe('Give control back before resuming the search.');
  });

  it('PAUSED + HOLDING offers resume, take, stop and revisit', () => {
    const a = missionActions(hold('OPERATOR_PAUSE'));
    expect(a.label).toBe('Holding position');
    expect(a.resumeSearch.available).toBe(true);
    expect(a.takeControls.available).toBe(true);
    expect(a.stop.available).toBe(true);
    expect(a.revisit.available).toBe(true);
  });

  it('PAUSED + HOLDING at a viewpoint allows another revisit as well as resume, take and stop', () => {
    const a = missionActions(hold('REVISIT_ARRIVAL'));
    expect(a.label).toBe('Holding at viewpoint');
    expect(a.resumeSearch.available).toBe(true);
    expect(a.takeControls.available).toBe(true);
    expect(a.stop.available).toBe(true);
    expect(a.revisit.available).toBe(true);
    expect(a.revisit.reason).toBeNull();
  });

  it('PAUSED + PREPARING_REJOIN blocks takeover even with a stale manual ready flag', () => {
    const blocked = missionActions(mission('PAUSED', 'PREPARING_REJOIN'));
    expect(blocked.takeControls.available).toBe(false);
    expect(blocked.takeControls.reason).toMatch(/preparing to rejoin/);
    expect(blocked.stop.available).toBe(true);

    const staleReady = missionActions(
      mission('PAUSED', 'PREPARING_REJOIN', { manualControlReady: true }),
    );
    expect(staleReady.takeControls.available).toBe(false);
  });

  it('explains why revisits are unavailable during manual flight and relocations', () => {
    expect(missionActions(mission('PAUSED', 'MANUAL_CONTROL')).revisit.reason)
      .toBe('Give controls back before revisiting a detection.');
    for (const activity of ['PREPARING_REJOIN', 'REJOINING'] as const) {
      expect(missionActions(mission('PAUSED', activity)).revisit.reason).toMatch(/rejoin the search route/);
    }
    expect(missionActions(mission('PAUSED', 'REVISITING')).revisit.reason).toMatch(/current revisit/);
  });

  it('RUNNING + REJOINING describes relocation without claiming search has resumed', () => {
    const a = missionActions(mission('RUNNING', 'REJOINING'));
    expect(a.label).toBe('Rejoining search route');
    expect(a.detail).toBe('Flying back to the search route.');
    expect(a.revisit.available).toBe(false);
    expect(a.revisit.reason).toMatch(/rejoin the search route/);
    expect(a.takeControls.available).toBe(false);
    expect(a.pause.available).toBe(false);
    expect(a.stop.available).toBe(true);
  });

  it('PAUSED + REJOINING offers stop and take', () => {
    const a = missionActions(mission('PAUSED', 'REJOINING'));
    expect(a.label).toBe('Rejoining search route');
    expect(a.stop.available).toBe(true);
    expect(a.takeControls.available).toBe(true);
    expect(a.resumeSearch.available).toBe(false);
  });

  it('PAUSED + REVISITING offers cancel, stop and take', () => {
    const a = missionActions(
      mission('PAUSED', 'REVISITING', { activeRevisitCandidateId: 'cand-4' }),
      4,
    );
    expect(a.label).toBe('Revisiting detection #4');
    expect(a.cancelRevisit.available).toBe(true);
    expect(a.stop.available).toBe(true);
    expect(a.takeControls.available).toBe(true);
    expect(a.resumeSearch.available).toBe(false);
  });

  it('offers no manual keyboard control while taking off or returning home', () => {
    for (const state of ['PREFLIGHT_CHECK', 'RETURNING_HOME'] as const) {
      const a = missionActions(mission(state, null));
      expect(a.takeControls.available).toBe(false);
      expect(a.giveControls.available).toBe(false);
      expect(a.manualActive).toBe(false);
      expect(a.revisit.available).toBe(false);
    }
  });

  it('offers no takeover while returning home even when an activity is reported', () => {
    // The Phase 1 case above short-circuits before the activity rules, so this is
    // the one that actually pins the lifecycle guard.
    const a = missionActions(mission('RETURNING_HOME', 'SEARCHING'));
    expect(a.takeControls.available).toBe(false);
    expect(a.revisit.available).toBe(false);
    expect(a.pause.available).toBe(false);

    const b = missionActions(mission('PREFLIGHT_CHECK', 'SEARCHING'));
    expect(b.takeControls.available).toBe(false);
    expect(b.revisit.available).toBe(false);
  });

  it('keeps stop to the states the backend accepts it in', () => {
    expect(missionActions(mission('RUNNING', 'SEARCHING')).stop.available).toBe(true);
    expect(missionActions(hold('OPERATOR_PAUSE')).stop.available).toBe(true);
    // The aircraft has already landed in INTERRUPTED, and Stop would 409.
    expect(missionActions(mission('INTERRUPTED')).stop.available).toBe(false);
    expect(missionActions(mission('COMPLETED')).stop.available).toBe(false);
    expect(missionActions(mission('RETURNING_HOME')).stop.available).toBe(false);
  });

  it('explains inactive missions without mistaking missing activity for an outdated system', () => {
    for (const state of ['IDLE', 'PLANNING', 'INTERRUPTED', 'COMPLETED'] as const) {
      for (const activity of [null, 'SEARCHING'] as const) {
        const a = missionActions(mission(state, activity));
        expect(a.revisit).toEqual({ available: false, reason: 'Revisiting is only available during an active mission.' });
        expect(a.takeControls).toEqual({ available: false, reason: 'Manual control is only available during an active mission.' });
      }
    }
  });

  it('keeps revisits available during normal search and holds, with no disabled reason', () => {
    for (const m of [mission('RUNNING', 'SEARCHING'), hold('OPERATOR_PAUSE'), hold('REVISIT_ARRIVAL')]) {
      expect(missionActions(m).revisit).toEqual({ available: true, reason: null });
    }
    for (const state of ['RUNNING', 'PAUSED'] as const) {
      expect(missionActions(mission(state)).revisit).toEqual({ available: false, reason: 'Waiting for aircraft flight status.' });
    }
    for (const state of ['PREFLIGHT_CHECK', 'RETURNING_HOME'] as const) {
      expect(missionActions(mission(state)).revisit.reason).toMatch(/taking off or returning home/);
    }
  });

  it('gives a reason on every action it disables', () => {
    const a = missionActions(mission('RETURNING_HOME'));
    for (const action of [a.pause, a.resumeSearch, a.stop, a.takeControls, a.giveControls, a.cancelRevisit, a.revisit]) {
      expect(action.available).toBe(false);
      expect(action.reason).toBeTruthy();
    }
  });
});

describe('a backend without the Phase 2 fields', () => {
  it('keeps the existing pause, resume and stop behaviour', () => {
    expect(missionActions(mission('RUNNING')).pause.available).toBe(true);
    expect(missionActions(mission('PAUSED')).resumeSearch.available).toBe(true);
    expect(missionActions(mission('RUNNING')).stop.available).toBe(true);
    expect(missionActions(mission('PAUSED')).stop.available).toBe(true);
  });

  it('offers none of the Phase 2 actions, and says why', () => {
    const a = missionActions(mission('RUNNING'));
    expect(a.takeControls.available).toBe(false);
    expect(a.takeControls.reason).toBe('Waiting for aircraft flight status.');
    expect(a.revisit.available).toBe(false);
    expect(a.revisit.reason).toBe('Waiting for aircraft flight status.');
    expect(a.manualActive).toBe(false);
  });

  it('falls back to the lifecycle label', () => {
    expect(missionActions(mission('RUNNING')).label).toBe('Searching');
    expect(missionActions(mission('PAUSED')).label).toBe('Paused');
  });

  it('handles no mission at all', () => {
    const a = missionActions(null);
    expect(a.label).toBe('Not started');
    expect(a.stop.available).toBe(false);
    expect(a.takeControls.available).toBe(false);
  });
});

describe('activityDetail', () => {
  it('tells the operator they are flying, not holding', () => {
    // The lifecycle copy for PAUSED says "Holding position. Resume to carry on
    // from the next waypoint." Showing that during manual flight tells the
    // operator the aircraft is holding while they are the ones flying it.
    const detail = activityDetail('PAUSED', 'MANUAL_CONTROL', null);
    expect(detail).not.toBeNull();
    expect(detail).toMatch(/you are flying/i);
    expect(detail).not.toMatch(/holding position/i);
  });

  it('distinguishes the holds that are not a plain pause', () => {
    // A viewpoint hold ended a revisit, a canceled one stopped part-way to the
    // sighting, and the operator needs to know which of the two they are in.
    expect(activityDetail('PAUSED', 'HOLDING', 'REVISIT_ARRIVAL')).toMatch(/viewpoint/i);
    expect(activityDetail('PAUSED', 'HOLDING', 'REVISIT_CANCELED')).toMatch(/part-way/i);
    expect(activityDetail('PAUSED', 'HOLDING', 'REVISIT_CANCELED')).not.toMatch(/viewpoint/i);
  });

  it('falls back for a hold after releasing the controls', () => {
    // The aircraft really is holding where it was left, so the lifecycle copy is
    // accurate and there is nothing to replace.
    expect(activityDetail('PAUSED', 'HOLDING', 'MANUAL_RELEASE')).toBeNull();
  });

  it('falls back to the lifecycle copy for an operator pause', () => {
    // A plain pause is exactly what the existing sentence describes, so there is
    // nothing to replace.
    expect(activityDetail('PAUSED', 'HOLDING', 'OPERATOR_PAUSE')).toBeNull();
  });

  it('names the rejoin stages rather than calling them a hold', () => {
    for (const activity of ['PREPARING_REJOIN', 'REJOINING'] as const) {
      const detail = activityDetail('PAUSED', activity, null);
      expect(detail, activity).toMatch(/rejoin|route/i);
      expect(detail, activity).not.toMatch(/holding/i);
    }
  });

  it('says where the aircraft is going during a revisit', () => {
    const detail = activityDetail('PAUSED', 'REVISITING', null);
    expect(detail).toMatch(/viewpoint/i);
    expect(detail).not.toMatch(/holding/i);
  });

  it('leaves every other lifecycle state alone', () => {
    for (const state of ['IDLE', 'PLANNING', 'PREFLIGHT_CHECK', 'RUNNING', 'RETURNING_HOME', 'INTERRUPTED', 'COMPLETED'] as const) {
      expect(activityDetail(state, 'SEARCHING', null), state).toBeNull();
    }
  });

  it('keeps the lifecycle copy for a Phase 1 backend', () => {
    // No flightActivity means the backend predates Phase 2, so there is no
    // activity to describe and the existing sentence is still correct.
    expect(activityDetail('PAUSED', null, null)).toBeNull();
    expect(missionActions(mission('PAUSED')).detail).toBe(
      'Holding position. Resume to carry on from the next waypoint.',
    );
  });

  it('is what missionActions reports', () => {
    const manual = missionActions(mission('PAUSED', 'MANUAL_CONTROL'));
    expect(manual.detail).toMatch(/you are flying/i);
    expect(missionActions(hold('REVISIT_CANCELED')).detail).toMatch(/part-way/i);
  });
});

describe('a canceled revisit', () => {
  it('is labelled as neither the route nor the viewpoint', () => {
    // The aircraft stopped on the way to a detection, so "Holding position" would
    // suggest it is somewhere it is not.
    expect(activityLabel('PAUSED', 'HOLDING', 'REVISIT_CANCELED', null))
      .toBe('Holding, revisit canceled');
  });

  it('can rejoin the search like any other hold', () => {
    expect(missionActions(hold('REVISIT_CANCELED')).resumeSearch.available).toBe(true);
  });

  it('offers the controls back', () => {
    expect(missionActions(hold('REVISIT_CANCELED')).takeControls.available).toBe(true);
  });
});
