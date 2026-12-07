import { DIRECTIONS, GROUP_OF, Group, Phase, SafetyViolation, Signals } from './types';

export const ALL_RED: Signals = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' };

/** The only place signal colours are derived. Clients never write signals directly. */
export function signalsFor(phase: Phase, group: Group | null): Signals {
  if (phase === 'ALL_RED') return { ...ALL_RED };
  if (!group) throw new SafetyViolation(`${phase} requires a group`);
  const colour = phase === 'GREEN' ? 'GREEN' : 'YELLOW';
  const out = { ...ALL_RED };
  for (const d of DIRECTIONS) if (GROUP_OF[d] === group) out[d] = colour;
  return out;
}

export function isAllRed(s: Signals): boolean {
  return DIRECTIONS.every((d) => s[d] === 'RED');
}

export function sameSignals(a: Signals, b: Signals): boolean {
  return DIRECTIONS.every((d) => a[d] === b[d]);
}

/**
 * Invariant 1 - no conflicting movements.
 * Stricter than "no two greens": a crossing group may not be GREEN *or* YELLOW
 * while the other group is non-red.
 */
export function assertNoConflict(s: Signals): void {
  const nsMoving = s.NORTH !== 'RED' || s.SOUTH !== 'RED';
  const ewMoving = s.EAST !== 'RED' || s.WEST !== 'RED';
  if (nsMoving && ewMoving) {
    throw new SafetyViolation(`conflicting signals ${JSON.stringify(s)}`);
  }
}

/**
 * Invariant 2 - mandatory clearance sequence GREEN -> YELLOW -> ALL_RED -> GREEN.
 * Returns normally for legal transitions, throws otherwise.
 */
export function assertLegalTransition(from: Phase, to: Phase): void {
  const legal: Record<Phase, Phase> = { GREEN: 'YELLOW', YELLOW: 'ALL_RED', ALL_RED: 'GREEN' };
  if (legal[from] !== to) {
    throw new SafetyViolation(`illegal transition ${from} -> ${to}`);
  }
}
