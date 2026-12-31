import { it, expect, vi } from 'vitest'
import { act } from '@testing-library/react'

const seen = vi.hoisted(() => ({}))
vi.mock('./App.jsx', async () => {
  const { useQueryClient } = await import('@tanstack/react-query')
  return { default: () => { seen.client = useQueryClient(); return null } }
})
vi.mock('./data/queryClient.js', async (original) => {
  const { createQueryClient } = await original()
  return { createQueryClient: () => (seen.created = createQueryClient()) }
})

it('the app runs on the client from createQueryClient', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = document.body.appendChild(document.createElement('div'))
  root.id = 'root'
  await act(() => import('./main.jsx'))
  expect(seen.client).toBeTruthy()
  expect(seen.client).toBe(seen.created)
})
