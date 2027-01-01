import type { AcpDialect } from '../acp/acp-dialect'
import { hermesDialect } from '../hermes/hermes-dialect'

// 联通元景数字员工（UniWork）自带的 Hermes 运行时说的还是 Hermes Agent 的 ACP：模式、会话模式和
// 只读模式都一样，只是请求 id 用它自己的前缀。
export const uniworkDialect: AcpDialect = { ...hermesDialect, name: '联通元景数字员工', idPrefix: 'uniwork' }
