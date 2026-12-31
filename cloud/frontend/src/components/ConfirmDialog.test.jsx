import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import ConfirmDialog from './ConfirmDialog.jsx'

const show = (props) => {
  const onCancel = vi.fn()
  render(<ConfirmDialog open title="T" body="B" confirmLabel="Send" onConfirm={() => {}} onCancel={onCancel} {...props} />)
  return onCancel
}
const backdrop = () => screen.getByRole('dialog').parentElement

describe('ConfirmDialog', () => {
  it('the backdrop and Cancel close it', () => {
    const onCancel = show()
    fireEvent.click(backdrop())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(2)
  })

  it('nothing closes it while its request is pending', () => {
    const onCancel = show({ pending: true })
    fireEvent.click(backdrop())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('a failure is an alert, with the action offered again', () => {
    show({ error: 'boom' })
    expect(screen.getByRole('alert').textContent).toBe("Couldn't send: boom")
    expect(screen.getByRole('button', { name: 'Send again' }).disabled).toBe(false)
  })

  it('a failure is not shown during the next attempt', () => {
    show({ error: 'boom', pending: true })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a reason for being disabled is shown as an error; a note is not', () => {
    show({ confirmDisabled: 'Engine running', note: 'Loading…' })
    expect(screen.getByText('Engine running').className).toContain('msg-err')
    expect(screen.getByText('Loading…').className).not.toContain('msg-err')
    expect(screen.getByRole('button', { name: 'Send' }).disabled).toBe(true)
  })
})
