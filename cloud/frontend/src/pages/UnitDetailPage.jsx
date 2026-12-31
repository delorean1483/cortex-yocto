import { Suspense, useState, useEffect } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { IconAlertCircle } from '@tabler/icons-react'
import { useUnits, useUnitLatest } from '../data/hooks.js'
import { unitView, fleetLabel, isUnitNotFound } from '../api/contract.js'
import EmptyState from '../components/EmptyState.jsx'
import StatusBadge from '../components/StatusBadge.jsx'
import OverviewTab from '../components/unit/OverviewTab.jsx'
import HeaterTab from '../components/unit/HeaterTab.jsx'
import ComponentTestTab from '../components/unit/ComponentTestTab.jsx'
import HistoryTab from '../components/unit/HistoryTab.jsx'
import RemoteControlTab from '../components/unit/RemoteControlTab.jsx'
import FirmwareTab from '../components/unit/FirmwareTab.jsx'
import { lazyPage } from '../components/lazyPage.js'

// recharts is the heaviest dependency; only fetch it when the Telemetry tab opens.
const TelemetryTab = lazyPage(() => import('../components/unit/TelemetryTab.jsx'))

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'telemetry', label: 'Telemetry' },
  { id: 'heater', label: 'Heater' },
  { id: 'diag', label: 'Component Test' },
  { id: 'remote', label: 'Remote' },
  { id: 'firmware', label: 'Firmware' },
  { id: 'history', label: 'History' },
]

// One instance per unit: dialogs, drafts and sent states belong to the unit they
// were opened for, and end with it.
export default function UnitDetailPage() {
  const { id } = useParams()
  return <UnitDetail key={id} id={id} />
}

function UnitDetail({ id }) {
  const [params, setParams] = useSearchParams()
  const wanted = params.get('tab')
  const tab = TABS.some((t) => t.id === wanted) ? wanted : 'overview'
  const setTab = (next) => {
    const p = new URLSearchParams(params)
    if (next === 'overview') p.delete('tab'); else p.set('tab', next)
    setParams(p, { replace: true })
  }
  const { data: tele, error } = useUnitLatest(id)
  const { data: units } = useUnits()
  const isDemo = (id || '').startsWith('APU-DEMO-')
  const [now, setNow] = useState(() => Date.now())
  // "Reported 6s ago" and the offline cut-over need a moving clock.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(t)
  }, [])
  // undefined: no answer yet; null: a unit that never reported (Offline).
  const view = tele === undefined ? null : unitView(tele, now)
  const about = [fleetLabel(units?.find((u) => u.unit === id)), tele && view.seen].filter(Boolean).join(' · ')

  // Ahead of any data still held from when the person could see the unit.
  if (isUnitNotFound(error)) {
    return (
      <div role="alert">
        <EmptyState icon={IconAlertCircle} title="Unit not found" action={<Link to="/" className="btn">Dashboard</Link>} />
      </div>
    )
  }

  return (
    <>
      {/* Header */}
      <div className="unit-head">
        <span className="unit-id">{id}</span>
        {view && <StatusBadge view={view} />}
        {isDemo && <span className="badge badge-sm t-off">demo</span>}
        {about && <span className="unit-seen">{about}</span>}
      </div>

      {/* Tab bar */}
      <div className="tabbar" role="tablist" aria-label="Unit sections">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' on' : ''}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {/* Panel */}
      {tab === 'overview' && <OverviewTab tele={tele} unit={id} isDemo={isDemo} onOpenTab={setTab} />}
      {tab === 'telemetry' && <Suspense fallback={null}><TelemetryTab unit={id} /></Suspense>}
      {tab === 'heater' && <HeaterTab tele={tele} unit={id} isDemo={isDemo} />}
      {tab === 'diag' && <ComponentTestTab tele={tele} />}
      {tab === 'remote' && <RemoteControlTab tele={tele} unit={id} isDemo={isDemo} />}
      {tab === 'firmware' && <FirmwareTab tele={tele} unit={id} isDemo={isDemo} />}
      {tab === 'history' && <HistoryTab unit={id} />}
    </>
  )
}
