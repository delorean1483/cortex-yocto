import { describe, it, expect, vi, afterEach } from 'vitest'
import { onlineManager, MutationObserver } from '@tanstack/react-query'
import { createQueryClient } from './queryClient.js'

describe('createQueryClient', () => {
  afterEach(() => onlineManager.setOnline(true))

  // A command is never held back and sent later, and its dialog gets an answer.
  it('sends a change at once without a network, so it fails instead of waiting', async () => {
    onlineManager.setOnline(false)
    const mutationFn = vi.fn(() => Promise.reject(new Error('Failed to fetch')))
    const onSettled = vi.fn()
    const m = new MutationObserver(createQueryClient(), { mutationFn, onSettled })
    m.mutate().catch(() => {})
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalled())
    expect(mutationFn).toHaveBeenCalledTimes(1)
  })
})
