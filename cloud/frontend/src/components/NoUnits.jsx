import { useAuth } from '../contexts/AuthContext.jsx'
import { noUnitsText } from '../api/contract.js'

// In place of the units: why there are none to show. With `error` the list
// couldn't be read; without, it is empty for this role.
export default function NoUnits({ error }) {
  const { role } = useAuth()
  if (error) return <div className="notice" style={{ color: 'var(--err)' }}>{`Couldn't load the unit list: ${error.message}`}</div>
  return <div className="notice">{noUnitsText(role)}</div>
}
