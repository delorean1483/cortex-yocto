import { useEffect, useState } from 'react'

const CLOSED = { asked: null, error: '' }

// The state of one ConfirmDialog whose request is sent by `mutation`.
//   asked            what the dialog was opened with, or null; it never changes
//                    while the dialog is open
//   ask(what)        opens it
//   send(vars, ok)   sends. On success it closes and calls ok(); on failure it
//                    stays open and shows the error until the next attempt
//   dialog           props for the ConfirmDialog
// A request that ends affects only the dialog it was sent from. `present` false
// (the control is gone) closes the dialog, but not one whose request is running
// or has failed.
export function useConfirm(mutation, present = true) {
  const [state, setState] = useState(CLOSED)
  const { asked, error } = state
  const pending = mutation.isPending

  useEffect(() => {
    if (!present && !pending) setState((s) => (s.error ? s : CLOSED))
  }, [present, pending])

  const send = (vars, ok) => {
    const ifOpen = (next) => setState((s) => (s.asked === asked ? next : s))
    ifOpen({ asked, error: '' })
    mutation.mutate(vars, {
      onSuccess: () => ok?.(),
      onSettled: (_data, e) => ifOpen(e ? { asked, error: e.message || 'Unknown error' } : CLOSED),
    })
  }

  return {
    asked,
    ask: (what) => setState({ asked: what, error: '' }),
    send,
    dialog: { open: !!asked, error, pending, onCancel: () => setState(CLOSED) },
  }
}
