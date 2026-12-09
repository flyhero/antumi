import { t } from '../i18n'
import type { ChatCatalog } from '@antumi/protocol'
import { resolveModel, type ModelChoice } from '../agent-models'
import { ChatModelPicker, ChatPicker, modelMeta, type PickerSize } from './ChatPicker'
import { effortLabel } from './ChatOptionsBar'
import { RefreshIcon } from './icons'

// An agent's model and effort, picked the way the composer picks them: one picker for both, the
// default model shown by name so it always says what will run. While the agent's models are on
// their way, or it lists none, it says so and takes nothing.
export function AgentModelPicker({ catalog, choice, onChange, size, placement = 'below', align = 'start', disabled = false, onRefresh, refreshing = false, refreshFailed = false }: {
  catalog: ChatCatalog | null | undefined
  choice: ModelChoice
  onChange: (next: ModelChoice) => void
  size?: PickerSize
  placement?: 'above' | 'below'
  align?: 'start' | 'end'
  disabled?: boolean
  onRefresh?: () => void
  refreshing?: boolean
  refreshFailed?: boolean
}) {
  const { defaultModel, modelId, effort } = resolveModel(catalog, choice)
  const picker = !catalog?.models.length
    ? <ChatPicker label={t('AgentModelPicker.model')} value="" placeholder={catalog === undefined || refreshing ? t('AgentModelPicker.loadingModels') : t('AgentModelPicker.agentDefaultModel')} options={[]} disabled size={size} onChange={() => {}} />
    : (() => {
      // A model saved before that the agent no longer lists (an alias such as haiku, a retired id) still
      // starts as saved: name it rather than show the default, which would look picked and picking it
      // would change nothing.
      const saved = choice.model && !modelId ? choice.model : null
      const current = saved ?? modelId ?? defaultModel?.id
      const listed = catalog.models.map((each) => ({ value: each.id, label: each.label, description: each.description, suffix: modelMeta(each), efforts: each.efforts.map((one) => ({ value: one, label: effortLabel(one) })) }))
      return (
        <ChatModelPicker
          models={saved ? [{ value: saved, label: saved, description: t('AgentModelPicker.unlisted'), efforts: choice.effort ? [{ value: choice.effort, label: effortLabel(choice.effort) }] : [] }, ...listed] : listed}
          model={current ?? null}
          effort={(saved ? choice.effort : effort) ?? null}
          size={size}
          placement={placement}
          align={align}
          disabled={disabled}
          onModel={(model) => {
            const efforts = catalog.models.find((each) => each.id === model)?.efforts ?? []
            onChange({ model, ...(choice.effort && efforts.includes(choice.effort) ? { effort: choice.effort } : {}) })
          }}
          onEffort={(next) => onChange({ ...(current ? { model: current } : {}), effort: next })}
        />
      )
    })()
  if (!onRefresh || disabled) return picker
  const refreshLabel = t(refreshing ? 'AgentModelPicker.refreshingModels' : refreshFailed ? 'AgentModelPicker.refreshFailed' : 'AgentModelPicker.refreshModels')
  return (
    <div className="agent-model-picker-row">
      {picker}
      <button
        type="button"
        className="tool-button"
        disabled={refreshing}
        aria-busy={refreshing || undefined}
        data-tone={refreshFailed && !refreshing ? 'warning' : undefined}
        aria-label={refreshLabel}
        title={refreshLabel}
        onClick={onRefresh}
      >
        <RefreshIcon />
      </button>
    </div>
  )
}
