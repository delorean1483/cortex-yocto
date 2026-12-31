import { apuSilent, heaterExt, unitView } from '../../api/contract.js'

// Why a control on the unit tabs can't be used now, as text, or '' when it can.
// A button and the confirmation it opens ask the same function, so an open
// confirmation can't send what its button would refuse.

// For anything that starts the APU or the heater. A command queued in the
// device shadow is applied whenever the unit reconnects, and a start hours
// later is not what anyone asked for.
export function startBlock(tele, offline) {
  if (!offline) return ''
  return apuSilent(tele)
    ? 'The APU is not answering — starting is unavailable until it does. Stop can still be queued.'
    : 'Unit is offline — starting is unavailable until it reports again. Stop can still be queued.'
}

// Heater commands. `can` is useCan('heater'); `start` is true for turning it on.
// A latched coprocessor fault must be cleared before a start.
export function heaterBlock({ tele, can, isDemo, start = false }) {
  if (isDemo) return 'Demo units cannot be controlled.'
  if (!can.allowed) return can.reason
  if (!start) return ''
  if (heaterExt(tele) && tele.heater_fault) return 'Clear the heater fault (Heater tab) before starting.'
  return startBlock(tele, unitView(tele).stale)
}
