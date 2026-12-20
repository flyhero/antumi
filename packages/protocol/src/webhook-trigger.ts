import { z } from 'zod'

export const MAX_WEBHOOK_TRIGGERS = 5
// The most bytes one delivery may carry; a bigger body is refused before it is read on.
export const MAX_WEBHOOK_TRIGGER_BODY = 1024 * 1024
// Deliveries one trigger accepts within a minute; the rest are told to slow down.
export const MAX_WEBHOOK_TRIGGER_DELIVERIES = 20

export const WebhookTriggerResult = z.object({
  at: z.number(),
  reason: z.enum(['triggered', 'duplicate', 'rejected', 'error']),
  // The status the caller saw, when the delivery was turned away before its action ran.
  status: z.number().int().optional()
})
export type WebhookTriggerResult = z.infer<typeof WebhookTriggerResult>

// `{{field.path}}` names a field of the delivery's JSON body; a missing one renders empty.
const Template = z.string().trim().min(1).max(12_000)

const fields = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('task'), title: z.string().trim().min(1).max(200), details: Template.optional() }),
    z.object({ kind: z.literal('conversation'), conversationId: z.string().uuid(), text: Template })
  ])
})
export const WebhookTriggerId = z.object({ id: z.string().uuid() })
export const WebhookTriggerSave = fields.extend({
  id: WebhookTriggerId.shape.id.optional(),
  // HMAC-SHA256 key over the raw body; callers send hex, GitHub sends `sha256=` hex.
  secret: z.string().trim().min(1).max(512).nullable().optional()
})
export type WebhookTriggerSave = z.infer<typeof WebhookTriggerSave>
export const WebhookTrigger = fields.extend({
  ...WebhookTriggerId.shape,
  hasSecret: z.boolean(),
  last: WebhookTriggerResult.nullable()
})
export type WebhookTrigger = z.infer<typeof WebhookTrigger>
export const WebhookTriggerList = z.object({
  // The port the inbound listener holds, null while no trigger is enabled.
  port: z.number().int().nullable(),
  triggers: z.array(WebhookTrigger).max(MAX_WEBHOOK_TRIGGERS)
})
export type WebhookTriggerList = z.infer<typeof WebhookTriggerList>
