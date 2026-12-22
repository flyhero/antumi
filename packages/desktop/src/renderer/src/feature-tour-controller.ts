import { create } from 'zustand'
import { openConversationDraft, openOverview, selectSquad, selectTask, useCore } from './core-store'
import { TOUR_STEPS, onTourPage, tourRoute, tourStep, type TourPage } from './feature-tour'
import { modalOverlayOpen } from './panel-shortcuts'
import { setPreference, usePreferences } from './preferences'
import type { SetupProgress } from './setup-progress'

// Which step of the tour is showing, null when none is; and how many steps in a row had no target
// on screen, so a tour that finds nothing ends instead of circling.
export const useFeatureTour = create<{ step: number | null; missing: number }>()(() => ({ step: null, missing: 0 }))

// How each page is opened. The overview is also how every other page is left (tourRoute).
const ENTER_PAGE: Record<TourPage, () => void> = {
  overview: openOverview,
  conversation: () => openConversationDraft(),
  tasks: () => selectTask(null),
  agents: () => {
    selectSquad(null)
    useCore.setState({ agentProfilesTab: 'profiles' })
  }
}

// Which way the user last moved, so a step with nothing to show is passed over in that direction.
let backward = false

function enter(from: number | null, to: number): void {
  for (const page of tourRoute(from, to)) ENTER_PAGE[page]()
}

// Starts at the overview, wherever the user was, as the user guide does.
export function startFeatureTour(): void {
  backward = false
  enter(null, 0)
  useFeatureTour.setState({ step: 0, missing: 0 })
}

// Ends on the overview.
export function endFeatureTour(): void {
  const { step } = useFeatureTour.getState()
  if (step === null) return
  useFeatureTour.setState({ step: null, missing: 0 })
  enter(step, TOUR_STEPS.length)
}

function show(index: number): void {
  const { step } = useFeatureTour.getState()
  if (step === null || index < 0) return
  if (index >= TOUR_STEPS.length) return endFeatureTour()
  backward = index < step
  const page = tourStep(step)?.page
  // The user may have left the step's page meanwhile: then the next one is opened from the overview.
  if (page && onTourPage(page, useCore.getState())) enter(step, index)
  else {
    openOverview()
    enter(null, index)
  }
  useFeatureTour.setState({ step: index })
}

export function nextFeatureTour(): void {
  const { step } = useFeatureTour.getState()
  if (step !== null) show(step + 1)
}

export function previousFeatureTour(): void {
  const { step } = useFeatureTour.getState()
  if (step !== null) show(step - 1)
}

// The step's target never came on screen: a window too narrow, a page this core does not have.
export function passFeatureTourStep(): void {
  const { step, missing } = useFeatureTour.getState()
  if (step === null) return
  useFeatureTour.setState({ missing: missing + 1 })
  if (missing + 1 >= TOUR_STEPS.length) return endFeatureTour()
  // Going back, on past it the same way; before the first step there is nowhere to go but on.
  const to = backward && step > 0 ? step - 1 : step + 1
  show(to)
}

export function featureTourTargetFound(): void {
  if (useFeatureTour.getState().missing !== 0) useFeatureTour.setState({ missing: 0 })
}

export function markFeatureTourSeen(): void {
  if (!usePreferences.getState().featureTourSeen) setPreference('featureTourSeen', true)
}

// To whoever opens Antumi for the first time, before the setup check, which opens once the tour is
// over: the first thing seen is what is where. Not over a dialog that is already open.
export function startFeatureTourIfNew(status: SetupProgress['status'], seen: boolean): void {
  if (status === 'active' && !seen && !modalOverlayOpen()) startFeatureTour()
}
