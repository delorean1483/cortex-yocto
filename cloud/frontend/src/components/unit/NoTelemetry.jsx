// In place of a tab's values: the first answer is still pending, or it came
// and holds none.
export default function NoTelemetry({ pending }) {
  return (
    <div className="notice">
      {pending ? 'Waiting for telemetry…' : 'No recent data. No telemetry has been received from this unit recently.'}
    </div>
  )
}
