import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import ComponentTestTab from './ComponentTestTab.jsx'

describe('ComponentTestTab with no telemetry', () => {
  it('waits for the first answer', () => {
    render(<ComponentTestTab tele={undefined} />)
    expect(screen.getByText('Waiting for telemetry…')).toBeTruthy()
  })
  it.each([
    ['never reported', null], ['only an APU link', { link: { apu: 'ok', heartbeat_ts: Date.now() } }],
  ])('%s: says there is no recent data, not that the outputs are inactive', (_name, tele) => {
    render(<ComponentTestTab tele={tele} />)
    expect(screen.getByText(/^No recent data\b/)).toBeTruthy()
    expect(screen.queryByText(/Waiting/)).toBeNull()
    expect(screen.queryByText('Inactive')).toBeNull()
  })
})
