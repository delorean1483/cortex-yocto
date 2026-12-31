import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useConfirm } from './useConfirm.js'

// A mutation whose one request is ended by hand.
function setup(present) {
  const mutation = { isPending: false, mutate: vi.fn() }
  const view = renderHook((props) => useConfirm(mutation, props.present), { initialProps: { present } })
  const send = () => { act(() => view.result.current.send('vars')); mutation.isPending = true; view.rerender({ present }) }
  const end = (error) => {
    mutation.isPending = false
    act(() => mutation.mutate.mock.calls.at(-1)[1].onSettled(undefined, error))
  }
  const ask = (what) => act(() => view.result.current.ask(what))
  return { ...view, ask, send, end, asked: () => view.result.current.asked }
}

describe('ask', () => {
  it('opens a dialog only when none is open: unsent, sending or failed', () => {
    const c = setup()
    c.ask('first'); c.ask('second')
    expect(c.asked()).toBe('first')
    c.send(); c.ask('second')
    expect(c.asked()).toBe('first')
    c.end(new Error('boom')); c.ask('second')
    expect(c.asked()).toBe('first')
    expect(c.result.current.dialog.error).toBe('boom')
    act(() => c.result.current.dialog.onCancel())
    c.ask('second')
    expect(c.asked()).toBe('second')
  })

  it('two in one go: the first stays', () => {
    const c = setup()
    act(() => { c.result.current.ask('first'); c.result.current.ask('second') })
    expect(c.asked()).toBe('first')
  })
})

describe('present', () => {
  it('may depend on what was asked, and ends only a dialog that was not sent', () => {
    let here = 'A'
    const present = (asked) => asked === here
    const c = setup(present)
    const leave = () => { here = 'B'; c.rerender({ present }) }
    c.ask('A'); leave()
    expect(c.asked()).toBeNull()
    here = 'A'; c.ask('A'); c.send(); leave()
    expect(c.asked()).toBe('A')
    c.end(new Error('boom')); c.rerender({ present })
    expect(c.asked()).toBe('A')
  })
})
