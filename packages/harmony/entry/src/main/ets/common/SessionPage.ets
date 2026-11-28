import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { appSession } from '../platform/HarmonyPlatform';

// The app's session for a page, made on first use from the page's own context.
export function sessionFor(context: common.UIAbilityContext): Session {
  return appSession(context);
}

// What a status reads as on the list's header.
export function statusText(status: string): string {
  if (status === 'online') return '已连接';
  if (status === 'connecting') return '正在连接…';
  if (status === 'revoked') return '已被电脑撤销';
  if (status === 'idle') return '未连接';
  return '电脑离线';
}

export const OFFLINE_HINT: string = '确认电脑开着、Antumi 在运行。在家时手机和电脑连同一个 Wi‑Fi；在外面要用电脑上 设置 → 手机 → 连接方式 里设好的方式。电脑休眠时连不上。';
export const REVOKED_HINT: string = '这台电脑已经撤销了这部手机，需要重新扫码配对。';
export const VIEW_ONLY: string = '这部手机只能查看。在电脑上的 设置 → 手机 里可以改成「操作」。';
