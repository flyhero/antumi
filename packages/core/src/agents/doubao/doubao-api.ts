// Read-only Doubao web requests: the balance and today's check-in status need only the CLI's own
// device id and cookies, with static protocol parameters. No signing, no desktop app SDK and no
// device identity or fingerprint from another program.

export const DOUBAO_ORIGIN = 'https://www.doubao.com'
export const DOUBAO_AID = '582478'

// Non-identifying static protocol parameters shared by Doubao desktop web requests.
const STATIC_PARAMS: Readonly<Record<string, string>> = {
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  aid: DOUBAO_AID,
  os: 'windows',
  real_aid: DOUBAO_AID,
  pkg_type: 'release_version',
  region: 'CN',
  sys_region: 'CN',
  samantha_web: '1',
  web_platform: 'desktop',
  'use-olympus-account': '1',
  runtime: 'web',
  client_platform: 'pc_client',
  channel: 'win'
}

export type DoubaoRequestContext = {
  params: Record<string, string>
}

// The CLI's own registered device id identifies the request; extra carries only static client
// protocol versions where an endpoint requires them (check-in status), never device identity.
export function buildDoubaoRequestContext(cliDeviceId: string, extra: Record<string, string> = {}): DoubaoRequestContext {
  return { params: { ...STATIC_PARAMS, ...extra, device_id: cliDeviceId } }
}

export function buildDoubaoHeaders(cookieHeader: string): Record<string, string> {
  return {
    Cookie: cookieHeader,
    'User-Agent': 'Mozilla/5.0',
    Referer: `${DOUBAO_ORIGIN}/`,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Content-Type': 'application/json',
    'Agw-Js-Conv': 'str'
  }
}
