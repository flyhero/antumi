import { common, bundleManager } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { Session } from '../session/session';
import { Computer } from '../session/computers';
import { say } from '../model/words';
import { sessionFor } from '../common/SessionPage';
import { lockAvailable } from '../platform/AppLock';
import { Palette, Radius, Space } from '../common/Theme';

@Builder
export function SettingsBuilder(name: string, param: Object) {
  SettingsPage()
}

function appVersion(): string {
  try {
    return bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT).versionName;
  } catch {
    return '';
  }
}

// The app lock, the computer this phone is on and what it may do there, and forgetting it.
@Component
struct SettingsPage {
  @State version: number = 0;
  @State lockable: boolean = false;
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  private pathStack: NavPathStack | null = null;

  aboutToAppear(): void {
    const session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    this.session = session;
    this.unsubscribe = session.subscribe(() => {
      this.version = session.version;
    });
    this.lockable = lockAvailable();
  }

  aboutToDisappear(): void {
    if (this.unsubscribe !== null) this.unsubscribe();
  }

  private live(): Session {
    if (this.version < 0 || this.session === null) {
      this.session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    }
    return this.session;
  }

  private forget(computer: Computer): void {
    this.getUIContext().showAlertDialog({
      title: $r('app.string.forget'),
      message: say('forget_confirm', computer.name),
      primaryButton: { value: $r('app.string.back'), action: () => {} },
      secondaryButton: {
        value: $r('app.string.forget'),
        fontColor: Palette.danger,
        action: () => {
          this.live().forget(computer.key);
          if (this.pathStack !== null) this.pathStack.clear();
        }
      }
    });
  }

  @Builder
  Row(title: ResourceStr, value: ResourceStr) {
    Row() {
      Text(title)
        .fontSize(16)
        .fontColor(Palette.text)
        .layoutWeight(1)
      Text(value)
        .fontSize(14)
        .fontColor(Palette.textMuted)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
  }

  @Builder
  GroupTitle(title: ResourceStr) {
    Text(title)
      .fontSize(13)
      .fontWeight(FontWeight.Medium)
      .fontColor(Palette.textMuted)
      .padding({ left: Space.xs })
  }

  @Builder
  Security() {
    Row({ space: Space.md }) {
      Column({ space: 2 }) {
        Text($r('app.string.lock_on_open'))
          .fontSize(16)
          .fontColor(Palette.text)
        if (!this.lockable) {
          Text($r('app.string.lock_unavailable'))
            .fontSize(13)
            .fontColor(Palette.textMuted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      Toggle({ type: ToggleType.Switch, isOn: this.live().lockOnOpen })
        .enabled(this.lockable)
        .selectedColor(Palette.accent)
        .accessibilityText($r('app.string.lock_on_open'))
        .onChange((isOn: boolean) => this.live().setLockOnOpen(isOn))
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
  }

  @Builder
  ThisComputer() {
    Row() {
      Text(this.live().computer() !== null ? this.live().computer()!.name : '')
        .fontSize(16)
        .fontColor(Palette.text)
        .layoutWeight(1)
      Text(this.live().computer() !== null ? this.live().computer()!.hosts.join(' · ') : '')
        .fontSize(14)
        .fontColor(Palette.textMuted)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Row() {
      Text($r('app.string.access'))
        .fontSize(16)
        .fontColor(Palette.text)
        .layoutWeight(1)
      Text(this.live().access() === 'operate' ? $r('app.string.access_operate') : $r('app.string.access_view'))
        .fontSize(14)
        .fontColor(Palette.textMuted)
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Text($r('app.string.forget'))
      .fontSize(16)
      .fontColor(Palette.danger)
      .width('100%')
      .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
      .onClick(() => {
        const computer = this.live().computer();
        if (computer !== null) this.forget(computer);
      })
  }

  @Builder
  About() {
    this.Row($r('app.string.app_name'), appVersion())
  }

  build() {
    NavDestination() {
      Scroll() {
        Column({ space: Space.xl }) {
          Column({ space: Space.sm }) {
            this.GroupTitle($r('app.string.security'))
            Column() {
              this.Security()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(Palette.surface)
          }
          .alignItems(HorizontalAlign.Start)
          if (this.live().computer() !== null) {
            Column({ space: Space.sm }) {
              this.GroupTitle($r('app.string.this_computer'))
              Column() {
                this.ThisComputer()
              }
              .width('100%')
              .borderRadius(Radius.lg)
              .backgroundColor(Palette.surface)
            }
            .alignItems(HorizontalAlign.Start)
          }
          Column({ space: Space.sm }) {
            this.GroupTitle($r('app.string.about'))
            Column() {
              this.About()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(Palette.surface)
          }
          .alignItems(HorizontalAlign.Start)
          Text($r('app.string.settings_footer'))
            .fontSize(13)
            .lineHeight(19)
            .fontColor(Palette.textMuted)
            .textAlign(TextAlign.Center)
            .width('100%')
        }
        .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.xxl })
      }
      .align(Alignment.Top)
      .height('100%')
    }
    .title($r('app.string.settings'))
    .backgroundColor(Palette.bg)
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
    })
  }
}
