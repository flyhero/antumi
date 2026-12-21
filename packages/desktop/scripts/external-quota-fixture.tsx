import { createRoot } from 'react-dom/client'
import { startCoreConnection, useCore } from '../src/renderer/src/core-store'
import { ModelProviderSettings } from '../src/renderer/src/components/ModelProviderSettings'
import { UsageSettings } from '../src/renderer/src/components/UsageSettings'
import { UsageBar } from '../src/renderer/src/components/UsageBar'
import '../src/renderer/src/styles.css'
import '../src/renderer/src/components/settings-page.css'

// Real desktop renderer components over a real core (?port=&token=), for smoke-external-quota.mjs.
startCoreConnection()

function Fixture() {
  const connection = useCore((s) => s.connection)
  const providers = useCore((s) => s.modelProviders)
  const error = useCore((s) => s.error)
  const features = useCore((s) => s.rpc?.features) ?? []
  const usage = useCore((s) => s.usage)
  return (
    <div style={{ padding: 16 }}>
      <div data-testid="connection" data-state={connection}>{connection}</div>
      <div data-testid="providers" data-json={JSON.stringify(providers.map((provider) => ({
        id: provider.id, name: provider.name, hasKey: provider.hasKey, quotaReader: provider.quotaReader,
        quotaReaderAuthorized: provider.quotaReaderAuthorized, planUsage: provider.planUsage
      })))} />
      <div data-testid="features" data-features={features.join(',')} />
      <div data-testid="error">{error ?? ''}</div>
      <div data-testid="usage" data-json={JSON.stringify(usage)} />
      <section data-testid="provider-settings"><ModelProviderSettings /></section>
      <section data-testid="usage-settings"><UsageSettings /></section>
      <footer className="statusbar" data-testid="statusbar"><UsageBar /></footer>
    </div>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
createRoot(root).render(<Fixture />)
