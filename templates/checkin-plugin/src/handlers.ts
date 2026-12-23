import type { PluginCheckins, PluginQuotas } from '@antumi/plugin-sdk'
import { readAccount, submitCheckin, text } from './vendor.js'

export function createHandlers(): { quotas: PluginQuotas; checkins: PluginCheckins } {
  return {
    quotas: {
      async points(context) {
        const { account, points } = await readAccount(context)
        // subject lets Antumi tell whose balance this is, and hold the check-in to the same account.
        return { subject: account, wallet: { balance: text(context, `${points} 积分`, `${points} points`) } }
      }
    },
    checkins: {
      daily: {
        // Only reads.
        async inspect(context) {
          const { account, day, checkedIn, streak } = await readAccount(context)
          return { state: checkedIn ? 'done' : 'available', subject: account, serviceDay: day, streakDays: streak }
        },
        async claim({ expectedSubject, expectedDay, attemptId, ...context }) {
          // With the token that will submit: it may be another account's by now, or another day.
          const now = await readAccount(context).catch(() => undefined)
          if (!now) return { state: 'failed', message: text(context, '没有提交：连不上服务', 'Nothing was submitted: the service cannot be reached') }
          if (now.account !== expectedSubject || now.day !== expectedDay) return { state: 'failed', subject: now.account, message: text(context, '没有提交：账号或日期已经变了', 'Nothing was submitted: the account or the day has changed') }
          const subject = now.account
          const submitted = await submitCheckin(context, attemptId)
          switch (submitted.status) {
            case 'claimed': return { state: 'claimed', subject: submitted.result.account, serviceDay: submitted.result.day, streakDays: submitted.result.streak, reward: { amount: submitted.reward, unit: text(context, '积分', 'points') } }
            case 'already': return { state: 'done', subject: submitted.result.account, serviceDay: submitted.result.day }
            case 'captcha': return { state: 'captcha', subject, message: text(context, '服务要求验证，请到它的网站上签到', 'The service asks for a verification. Check in on its website') }
            case 'refused': return { state: 'failed', subject, message: text(context, '服务拒绝了这次签到', 'The service refused the check-in') }
            case 'unknown': return { state: 'unconfirmed', subject }
          }
        }
      }
    }
  }
}
