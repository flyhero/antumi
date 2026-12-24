import type { PluginInfo, PluginQuota, ProviderPlanUsage } from '@antumi/protocol'
import { translation } from './i18n'
import { pluginOwnerName } from './plugin-owner-name'
import { createPerHostStore } from './per-host-store'
import type { HostKey } from '../../shared/backend-location'

export const PLUGIN_QUOTAS_FEATURE = 'plugin-quotas'
// ProviderPlanUsage.error of one last read for an account it may no longer be on.
export const ACCOUNT_UNCONFIRMED = 'account-unconfirmed'

// The quotas plugins read, as core last sent them: it always sends them all.
export const usePluginQuotas = createPerHostStore<{ quotas: readonly PluginQuota[] }>(() => ({ quotas: [] }))
export const receivePluginQuotas = (host: HostKey, quotas: readonly PluginQuota[]): void => usePluginQuotas.of(host).setState({ quotas })

// key: what hiddenUsagePluginQuotas holds. icon: the quota's own mark, else its plugin's. identity:
// the account it was read for (PluginQuota).
export type ShownPluginQuota = { key: string; plugin: string; id: string; identity?: string; name: string; icon: PluginInfo['icon']; pluginName: string; usage: ProviderPlanUsage }

// Those of the plugins that are on, in the order the plugins and their manifests list them.
export function shownPluginQuotas(quotas: readonly PluginQuota[], plugins: readonly PluginInfo[] | null): ShownPluginQuota[] {
  return (plugins ?? []).filter((plugin) => plugin.enabled && !plugin.problem).flatMap((plugin) => (plugin.quotas ?? []).flatMap((quota) => {
    const read = quotas.find((each) => each.plugin === plugin.id && each.id === quota.id)
    return read ? [{ key: `${plugin.id}/${quota.id}`, plugin: plugin.id, id: quota.id, identity: read.identity, name: translation(quota.translations)?.title ?? quota.title, icon: quota.icon ?? plugin.icon, pluginName: pluginOwnerName(plugins, plugin.id), usage: read.usage }] : []
  }))
}
