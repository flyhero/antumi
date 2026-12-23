import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { appSession } from '../platform/HarmonyPlatform';

// The app's session for a page, made on first use from the page's own context.
export function sessionFor(context: common.UIAbilityContext): Session {
  return appSession(context);
}

// A conversation's page over the tabs: its group chat's for a member of one the phone knows.
export function openConversation(stack: NavPathStack, session: Session, id: string, animated: boolean = true): void {
  const group = session.groupOf(id);
  if (group !== null) stack.pushPathByName('discussion', group.id, animated);
  else stack.pushPathByName('chat', id, animated);
}

// What a status reads as under the computer's name.
export function statusText(status: string): Resource {
  if (status === 'online') return $r('app.string.status_online');
  if (status === 'connecting') return $r('app.string.status_connecting');
  if (status === 'revoked') return $r('app.string.status_revoked');
  if (status === 'idle') return $r('app.string.status_idle');
  return $r('app.string.status_offline');
}
