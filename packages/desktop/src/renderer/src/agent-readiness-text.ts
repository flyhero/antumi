import { agentDescriptor, type AgentKind, type AgentReadiness } from '@antumi/protocol'
import { HERE } from './host-place'
import { t } from './i18n'

export function agentReadinessText(readiness: AgentReadiness, agent?: AgentKind, at = HERE): string {
  if (readiness.state === 'ready') {
    if (readiness.via === 'provider') return t('Readiness.providerReady')
    if (readiness.authSource === 'native-provider') return t('Readiness.nativeProviderReady', at)
    if (readiness.authSource === 'account') return t('Readiness.signedInReady')
    return t('Readiness.accountReady')
  }
  if (readiness.state === 'provider-failed') return t('SetupGuide.providerFailed')
  if (readiness.state === 'unknown-auth' && agent && agentDescriptor(agent).setup === 'provider') return t('Readiness.unknownProvider')
  return t(`Readiness.state.${readiness.state}`)
}
