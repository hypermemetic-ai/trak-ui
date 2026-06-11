// One-shot cross-view section request (TE-19) — module singleton, same
// pattern as dag-depth.ts. A surface that navigates INTO a dossier (the
// inbox row's "full thread" link → the Notes section) records the target
// section here; DossierView consumes it once the document has rendered
// and scrolls its pane (never the window — TE-18).

import { createSignal, type Accessor } from 'solid-js'

const [pending, setPending] = createSignal<string | null>(null)

/** Ask the next dossier render to scroll to this section element id
 *  (e.g. 'dossier-sec-notes'). */
export const requestSectionJump = (sectionId: string): void => {
  setPending(sectionId)
}

export const pendingSectionJump: Accessor<string | null> = pending

export const clearSectionJump = (): void => {
  setPending(null)
}
