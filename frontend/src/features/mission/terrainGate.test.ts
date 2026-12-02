import { describe, expect, it } from 'vitest';
import type { TerrainStatus } from '../../types/coverage';
import type { MissionActions } from './missionActions';
import { canCommence, gateMissionActions, hasTerrainMessage, terrainGate } from './terrainGate';

const status = (over: Partial<TerrainStatus> = {}): TerrainStatus => ({
  state: 'READY',
  message: null,
  ...over,
});

const YES = { available: true, reason: null };
const actions = (): MissionActions => ({
  label: 'Searching',
  detail: 'The search is running.',
  pause: { ...YES },
  resumeSearch: { ...YES },
  stop: { ...YES },
  takeControls: { ...YES },
  giveControls: { ...YES },
  cancelRevisit: { ...YES },
  revisit: { ...YES },
  manualActive: false,
});

describe('terrainGate', () => {
  it('allows flight when terrain is ready', () => {
    const gate = terrainGate(status({ state: 'READY' }));
    expect(gate.ready).toBe(true);
    expect(gate.reason).toBeNull();
    expect(hasTerrainMessage(gate)).toBe(false);
  });

  it('stays quiet while terrain is preparing, but does not authorize flight', () => {
    // Loading finishes on its own, so raising a banner would decorate the console
    // with something the operator cannot act on.
    const gate = terrainGate(status({ state: 'PREPARING' }));
    expect(gate.ready).toBe(false);
    expect(gate.reason).toMatch(/prepared/i);
    expect(hasTerrainMessage(gate)).toBe(false);
  });

  it('shows the backend message on a genuine failure', () => {
    const gate = terrainGate(
      status({ state: 'UNAVAILABLE', message: 'No terrain for this operating area.' }),
    );
    expect(gate.ready).toBe(false);
    expect(gate.message).toBe('No terrain for this operating area.');
    expect(gate.reason).toBe('No terrain for this operating area.');
  });

  it('still says something useful when UNAVAILABLE carries no message', () => {
    const gate = terrainGate(status({ state: 'UNAVAILABLE', message: null }));
    expect(gate.message).toMatch(/unavailable/i);
    expect(gate.ready).toBe(false);
  });

  it('treats an absent status as not ready', () => {
    // Before the first terrain_status arrives there is no authority to grant.
    const gate = terrainGate(null);
    expect(gate.ready).toBe(false);
    expect(hasTerrainMessage(gate)).toBe(false);
  });

  it('treats an unrecognized state as not ready and stays quiet about it', () => {
    // Parsing resolves an unknown state to null. A newer backend adding a state
    // must not make this build enable launch on a word it does not understand.
    const gate = terrainGate({ state: null, message: null });
    expect(gate.ready).toBe(false);
    expect(hasTerrainMessage(gate)).toBe(false);
  });
});

describe('gating the action table', () => {
  it('leaves everything alone when terrain is ready', () => {
    const before = actions();
    expect(gateMissionActions(before, terrainGate(status()))).toBe(before);
  });

  it('blocks the actions that authorize terrain-dependent flight', () => {
    const gated = gateMissionActions(actions(), terrainGate(status({ state: 'PREPARING' })));
    expect(gated.resumeSearch.available).toBe(false);
    expect(gated.takeControls.available).toBe(false);
    expect(gated.revisit.available).toBe(false);
  });

  it('never blocks recovery', () => {
    // The moment terrain is broken is exactly when the operator may need to stop
    // the aircraft or take their hands off it, so these stay available.
    const gated = gateMissionActions(
      actions(),
      terrainGate(status({ state: 'UNAVAILABLE', message: 'No terrain.' })),
    );
    expect(gated.stop.available).toBe(true);
    expect(gated.giveControls.available).toBe(true);
    expect(gated.cancelRevisit.available).toBe(true);
    expect(gated.pause.available).toBe(true);
  });

  it('keeps a more specific existing reason instead of blaming terrain', () => {
    // "Not available while the aircraft is taking off" tells the operator to wait.
    // Replacing it with a terrain message would send them after the wrong problem.
    const before = actions();
    before.takeControls = { available: false, reason: 'Not available while taking off.' };
    const gated = gateMissionActions(before, terrainGate(status({ state: 'PREPARING' })));
    expect(gated.takeControls.reason).toBe('Not available while taking off.');
  });

  it('explains itself on the controls it does block', () => {
    const gated = gateMissionActions(
      actions(),
      terrainGate(status({ state: 'UNAVAILABLE', message: 'No terrain here.' })),
    );
    expect(gated.takeControls.reason).toBe('No terrain here.');
  });
});

describe('canCommence', () => {
  it('allows a mission to start only when terrain is ready', () => {
    expect(canCommence(terrainGate(status())).available).toBe(true);
    expect(canCommence(terrainGate(status({ state: 'PREPARING' }))).available).toBe(false);
    expect(canCommence(terrainGate(null)).available).toBe(false);
  });

  it('carries the reason onto the disabled button', () => {
    const state = canCommence(terrainGate(status({ state: 'UNAVAILABLE', message: 'Nope.' })));
    expect(state.reason).toBe('Nope.');
  });
});
