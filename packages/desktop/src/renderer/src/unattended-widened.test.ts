import { describe, expect, it } from 'vitest'
import { createRpcClient, RpcRequest, type ChatSettings, type RpcConnection } from '@antumi/protocol'
import { useConfirmDialog } from './confirm-dialog'
import { startUnattendedWidenedNotice } from './unattended-widened'
import { TEST_HOST, testCore } from './test-host'

const settings = (unattendedWidened: boolean): ChatSettings => ({ promptSuggestions: true, unattendedMode: 'bypass', unattendedWidened })

function connect(): Array<ReturnType<typeof RpcRequest.parse>> {
  const sent: Array<ReturnType<typeof RpcRequest.parse>> = []
  const client = createRpcClient((frame) => sent.push(RpcRequest.parse(JSON.parse(frame))))
  const rpc: RpcConnection = { ...client, features: ['unattended-allowed'], close() {}, closed: new Promise(() => {}) }
  testCore.setState({ rpc, chatSettings: null })
  return sent
}

describe('startUnattendedWidenedNotice', () => {
  it('tells a home that kept unattended runs careful once, and has core forget it when the user has seen it', async () => {
    const sent = connect()
    startUnattendedWidenedNotice(TEST_HOST)
    testCore.setState({ chatSettings: settings(false) })
    expect(useConfirmDialog.getState().asking).toBeNull()
    testCore.setState({ chatSettings: settings(true) })
    const asking = useConfirmDialog.getState().asking
    expect(asking?.title).toBeTruthy()
    // Asked once, however often the settings come.
    testCore.setState({ chatSettings: settings(true) })
    expect(useConfirmDialog.getState().asking).toBe(asking)
    asking?.answer(true)
    await expect.poll(() => sent.map((frame) => frame.params)).toEqual([{ unattendedWidened: false }])
  })

  it('leaves it for the next start when the user puts it off', async () => {
    const sent = connect()
    startUnattendedWidenedNotice(TEST_HOST)
    testCore.setState({ chatSettings: settings(true) })
    useConfirmDialog.getState().asking?.answer(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toEqual([])
    expect(useConfirmDialog.getState().asking).toBeNull()
  })
})
