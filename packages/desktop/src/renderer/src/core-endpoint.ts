import { CoreEndpoint, coreUrl, PROTOCOL_VERSION, type RpcTarget } from '@antumi/protocol'

// Inside Electron the preload bridge reads core.json, and in a browser signed in to the web gateway the
// page asks that; in a plain browser (UI preview) the endpoint comes from ?port=&token=.
export async function resolveCoreEndpoint(): Promise<CoreEndpoint | null> {
  if (window.antumi) {
    const parsed = CoreEndpoint.nullable().safeParse(await window.antumi.getCoreEndpoint())
    return parsed.success ? parsed.data : null
  }
  const query = new URLSearchParams(window.location.search)
  const port = Number(query.get('port'))
  const token = query.get('token')
  return port && token ? { port, token, pid: 0, protocolVersion: PROTOCOL_VERSION } : null
}

export function rpcTarget(endpoint: CoreEndpoint): RpcTarget {
  return window.antumi?.web?.rpcTarget(endpoint.token) ?? coreUrl(endpoint)
}
