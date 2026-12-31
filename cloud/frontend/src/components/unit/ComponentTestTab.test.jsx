import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import ComponentTestTab from './ComponentTestTab.jsx'

describe('ComponentTestTab with no telemetry', () => {
  it('waits, rather than showing the outputs as inactive', () => {
    render(<ComponentTestTab tele={{ link: { apu: 'ok', heartbeat_ts: Date.now() } }} />)
    expect(screen.getByText('Waiting for telemetry…')).toBeTruthy()
    expect(screen.queryByText('Inactive')).toBeNull()
  })
})
