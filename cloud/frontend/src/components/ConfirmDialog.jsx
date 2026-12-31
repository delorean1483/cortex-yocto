// In-app confirmation modal for write actions (no browser confirm()/alert()).
// `confirmDisabled` is true, or the reason as text, which is then shown.
// `note` is text beside the buttons that isn't an error.
// `error` says why the last attempt failed and offers another.
// While `pending`, only the end of the request closes it.
export default function ConfirmDialog({ open, title, body, confirmLabel = 'Confirm', danger, onConfirm, onCancel, pending, confirmDisabled, note, error }) {
  if (!open) return null
  return (
    <div onClick={pending ? undefined : onCancel} style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50,
    }}>
      <div onClick={(e) => e.stopPropagation()} className="card" role="dialog" aria-modal="true"
        aria-labelledby="confirm-title" style={{ maxWidth: 420, width: '90%', maxHeight: '90vh', overflowY: 'auto', padding: '20px 22px' }}>
        <div id="confirm-title" style={{ fontWeight: 600, fontSize: 17, marginBottom: 8, overflowWrap: 'anywhere' }}>{title}</div>
        <div style={{ fontSize: 15, color: 'var(--color-text-secondary)', marginBottom: 20, lineHeight: 1.5 }}>{body}</div>
        {error && !pending && (
          <div role="alert" className="msg-err" style={{ marginBottom: 14, lineHeight: 1.5 }}>Couldn't send: {error}</div>
        )}
        {typeof confirmDisabled === 'string' && confirmDisabled && !pending && (
          <div role="status" className="msg-err" style={{ marginBottom: 14 }}>{confirmDisabled}</div>
        )}
        {note && !pending && <div role="status" style={{ fontSize: 14, color: 'var(--color-text-secondary)', marginBottom: 14 }}>{note}</div>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel} disabled={pending}>Cancel</button>
          <button className={`btn ${danger ? 'btn-red' : 'btn-primary'}`} onClick={onConfirm} disabled={pending || !!confirmDisabled}>
            {pending ? 'Sending…' : error ? 'Send again' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
