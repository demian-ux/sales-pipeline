import SettingsClient from '@/components/settings/SettingsClient'
import ManualSources from '@/components/settings/ManualSources'

// The manual-sources panel reads the database on every visit.
export const dynamic = 'force-dynamic'

export default function SettingsPage() {
  return (
    <div className="page" style={{ maxWidth: 1180 }}>
      <div className="page-head">
        <div>
          <div className="page-eyebrow">Tools</div>
          <div className="page-title">Settings</div>
          <div className="page-sub">Connections, preferences, scoring weights. Engineering-first.</div>
        </div>
      </div>
      <SettingsClient />
      <ManualSources />
    </div>
  )
}
