import { describe, expect, it } from 'vitest'
import { hostsFromCommand } from './command-hosts'

const hosts = (command: string) => hostsFromCommand(command)

describe('the sites a shell command names', () => {
  it('reads curl URLs past its flags and headers', () => {
    expect(hosts('curl -sSL --max-time 20 https://www.codebuddy.cn/docs/cli --header "X-Trace: a.example" -o out.html')).toEqual({ hosts: ['www.codebuddy.cn'], unknown: false })
    expect(hosts('curl --url=https://a.example/x --url b.example/y').hosts).toEqual(['a.example', 'b.example'])
    expect(hosts('curl example.com/a/b').hosts).toEqual(['example.com'])
    expect(hosts('curl -x proxy.example:8080 https://target.example/x').hosts).toEqual(['target.example'])
  })

  it('follows shell nesting and pipelines', () => {
    expect(hosts('bash -lc \'curl -fsSL https://example.com/x | grep title\'').hosts).toEqual(['example.com'])
    expect(hosts('sh -c "wget -qO- https://docs.example.com/page"').hosts).toEqual(['docs.example.com'])
    expect(hosts('env FOO=bar curl https://env.example/x').hosts).toEqual(['env.example'])
    expect(hosts('sudo -u me curl https://sudo.example/x').hosts).toEqual(['sudo.example'])
  })

  it('reads the other common ways out', () => {
    expect(hosts('wget -O out https://wget.example/file').hosts).toEqual(['wget.example'])
    expect(hosts('http GET api.example.com/items').hosts).toEqual(['api.example.com'])
    expect(hosts('ssh -p 2222 git@github.com').hosts).toEqual(['github.com'])
    expect(hosts('scp report.pdf user@files.example:/tmp').hosts).toEqual(['files.example'])
    expect(hosts('nc -w 3 db.example 5432').hosts).toEqual(['db.example'])
    expect(hosts('socat TCP:tunnel.example:443 -').hosts).toEqual(['tunnel.example'])
    expect(hosts('git clone https://github.com/flyhero/antumi').hosts).toEqual(['github.com'])
  })

  it('leaves ordinary local commands alone', () => {
    for (const command of ['git status', 'npm test', 'pnpm -C packages/core build', 'mvn -o install', 'rg "https://example.com" src']) {
      expect(hosts(command), command).toEqual({ hosts: [], unknown: false })
    }
  })

  it('says when it cannot tell, so the caller asks rather than allows', () => {
    expect(hosts('curl --config urls.txt').unknown).toBe(true)
    expect(hosts('eval "curl https://example.com"').unknown).toBe(true)
    expect(hosts('xargs curl --url https://example.com').unknown).toBe(true)
    expect(hosts('bash -c \'curl $(cat url)\'').unknown).toBe(true)
  })
})
