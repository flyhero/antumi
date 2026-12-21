import type { ModelProviderPreset } from '@antumi/protocol'
import { readDeepSeekBalance } from './deepseek-balance'
import { readGlmPlanUsage } from './glm-plan-usage'
import { readMiniMaxPlanUsage } from './minimax-plan-usage'
import type { PlanUsageReader } from './plan-usage-reader'

export type { PlanUsageReader } from './plan-usage-reader'
export {
  EXTERNAL_QUOTA_OUTPUT_LIMIT, EXTERNAL_QUOTA_TIMEOUT_MS, externalPlanUsageReader, parseExternalQuotaOutput,
  readExternalQuota, runExternalQuotaProgram, type ExternalQuotaProcessResult, type ExternalQuotaRunOptions
} from './external-quota'
export { PlanUsageService, type PlanUsageTarget } from './plan-usage-service'

// The presets whose plan quota core reads, with the key saved under the provider. To add one, write
// a reader (see plan-usage-reader.ts) in its own file and add a line here; the poller, the protocol
// and the UI need no change.
export const PLAN_USAGE_READERS: Partial<Record<ModelProviderPreset, PlanUsageReader>> = {
  deepseek: readDeepSeekBalance,
  'minimax-cn': readMiniMaxPlanUsage,
  minimax: readMiniMaxPlanUsage,
  'zhipu-glm-coding': readGlmPlanUsage,
  'zai-glm-coding': readGlmPlanUsage
}
