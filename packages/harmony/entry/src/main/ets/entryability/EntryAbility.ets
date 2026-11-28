import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { KeyboardAvoidMode, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { appSession, existingSession } from '../platform/HarmonyPlatform';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    appSession(this.context);
  }

  onForeground(): void {
    const session = existingSession();
    if (session !== null) session.setActive(true);
  }

  onBackground(): void {
    const session = existingSession();
    if (session !== null) session.setActive(false);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code) {
        console.error(`[antumi] loadContent failed: ${JSON.stringify(err)}`);
        return;
      }
      // The input stays above the keyboard: the page shrinks rather than slides.
      try {
        windowStage.getMainWindowSync().getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
      } catch (error) {
        console.info(`[antumi] keyboard mode skipped: ${JSON.stringify(error)}`);
      }
    });
  }
}
