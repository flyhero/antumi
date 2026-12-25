import { PLAN_RUN_MODES, type Preferences } from './preferences'

export type PlanRunMode = Preferences['planRunMode']

// The mode a plan is carried out in: the one picked last, which may have been on another computer,
// where this plan's agent offers it; else auto, else the first it does offer.
export function planRunMode(picked: PlanRunMode, offered: readonly string[]): { modes: PlanRunMode[]; mode: PlanRunMode } {
  const modes = PLAN_RUN_MODES.filter((mode) => offered.includes(mode))
  return { modes, mode: modes.includes(picked) ? picked : modes.includes('auto') ? 'auto' : modes[0] ?? 'ask' }
}
