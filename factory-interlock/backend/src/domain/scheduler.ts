import { Direction, GROUP_DIRECTIONS, GROUPS, Group, JunctionConfig, JunctionState, VehicleType, opposite } from './types';

/**
 * Scoring formula (documented in README):
 *
 *   score(group) = 2.0 * queueSize
 *                + Σ priorityWeight(vehicle)
 *                + 0.5 * maxWaitSeconds
 *                + starvationBonus
 *
 *   priorityWeight: EMERGENCY=100, TRUCK=4, FORKLIFT=2, EMPLOYEE_VEHICLE=1
 *   starvationBonus = 1000 if the oldest waiting vehicle in the group has waited >= starvationMs
 *
 * Emergencies do not rely on the score: they switch the junction to EMERGENCY mode.
 * The weight is still included so an emergency is never out-scored in edge cases.
 */
export const PRIORITY_WEIGHT: Record<VehicleType, number> = {
  EMERGENCY: 100,
  TRUCK: 4,
  FORKLIFT: 2,
  EMPLOYEE_VEHICLE: 1,
};
export const QUEUE_WEIGHT = 2;
export const WAIT_WEIGHT_PER_SECOND = 0.5;
export const STARVATION_BONUS = 1000;

export interface GroupScore {
  group: Group;
  queueSize: number;
  priority: number;
  maxWaitSeconds: number;
  starvation: number;
  total: number;
}

export function scoreGroup(state: JunctionState, group: Group, now: number, cfg: JunctionConfig): GroupScore {
  const vehicles = GROUP_DIRECTIONS[group].flatMap((d: Direction) => state.queues[d]);
  const queueSize = vehicles.length;
  const priority = vehicles.reduce((sum, v) => sum + PRIORITY_WEIGHT[v.vehicleType], 0);
  const maxWaitMs = vehicles.reduce((m, v) => Math.max(m, now - v.arrivedAt), 0);
  const maxWaitSeconds = Math.round(maxWaitMs / 100) / 10;
  const starvation = queueSize > 0 && maxWaitMs >= cfg.starvationMs ? STARVATION_BONUS : 0;
  const total = QUEUE_WEIGHT * queueSize + priority + WAIT_WEIGHT_PER_SECOND * maxWaitSeconds + starvation;
  return { group, queueSize, priority, maxWaitSeconds, starvation, total: Math.round(total * 10) / 10 };
}

export function scoreAll(state: JunctionState, now: number, cfg: JunctionConfig): Record<Group, GroupScore> {
  return { NS: scoreGroup(state, 'NS', now, cfg), EW: scoreGroup(state, 'EW', now, cfg) };
}

/**
 * While `current` is GREEN in AUTOMATIC mode and min-green has elapsed:
 * should we start the clearance sequence towards the other group?
 */
export function shouldSwitch(state: JunctionState, current: Group, now: number, cfg: JunctionConfig): { switch: boolean; reason: string } {
  const other = opposite(current);
  const s = scoreAll(state, now, cfg);
  if (s[other].queueSize === 0) return { switch: false, reason: 'no demand on other group' };
  if (now - state.phaseStartedAt >= cfg.maxGreenMs) return { switch: true, reason: 'max green reached' };
  if (s[other].total > s[current].total) {
    return { switch: true, reason: `score ${other}=${s[other].total} > ${current}=${s[current].total}` };
  }
  return { switch: false, reason: 'current group still has higher score' };
}

/**
 * Choose which group gets GREEN after ALL_RED in AUTOMATIC mode.
 * Rule 1: the group that was just served never gets a second consecutive green while
 *         the other group has demand (otherwise max-green could be bypassed).
 * Rule 2: higher score, then the group that has waited longer since its last green, then NS.
 */
export function pickNextGroup(state: JunctionState, now: number, cfg: JunctionConfig): Group {
  const s = scoreAll(state, now, cfg);
  const [a, b] = GROUPS;
  const lastServed: Group | null =
    state.lastGreenAt.NS === state.lastGreenAt.EW ? null : state.lastGreenAt.NS > state.lastGreenAt.EW ? 'NS' : 'EW';
  if (lastServed && s[opposite(lastServed)].queueSize > 0) return opposite(lastServed);
  if (s[a].total !== s[b].total) return s[a].total > s[b].total ? a : b;
  if (state.lastGreenAt[a] !== state.lastGreenAt[b]) {
    return state.lastGreenAt[a] < state.lastGreenAt[b] ? a : b;
  }
  return 'NS';
}
