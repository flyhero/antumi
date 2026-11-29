import { common, bundleManager } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { Session } from '../session/session';
import { Computer } from '../session/computers';
import { say } from '../model/words';
import { sessionFor } from '../common/SessionPage';
import { lockAvailable } from '../platform/AppLock';
import { PALETTE_KEY, Radius, Space, currentColors, showPalette, showThemeMode } from '../common/Theme';
import { PALETTES, PaletteColors, THEME_MODES, paletteColors } from '../model/palettes';
import { TRANSLATE_LANGUAGES, languageName } from '../model/translation';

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

// The look and translating replies, as on the desktop; the app lock; the computer this phone is on
// and what it may do there, and forgetting it.
@Component
struct SettingsPage {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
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
        fontColor: this.colors.danger,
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
        .fontColor(this.colors.text)
        .layoutWeight(1)
      Text(value)
        .fontSize(14)
        .fontColor(this.colors.textMuted)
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
      .fontColor(this.colors.textMuted)
      .padding({ left: Space.xs })
  }

  @Builder
  Security() {
    Row({ space: Space.md }) {
      Column({ space: 2 }) {
        Text($r('app.string.lock_on_open'))
          .fontSize(16)
          .fontColor(this.colors.text)
        if (!this.lockable) {
          Text($r('app.string.lock_unavailable'))
            .fontSize(13)
            .fontColor(this.colors.textMuted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      Toggle({ type: ToggleType.Switch, isOn: this.live().lockOnOpen })
        .enabled(this.lockable)
        .selectedColor(this.colors.accent)
        .accessibilityText($r('app.string.lock_on_open'))
        .onChange((isOn: boolean) => this.live().setLockOnOpen(isOn))
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
  }

  private context(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private pickPalette(palette: string): void {
    this.live().setPalette(palette);
    showPalette(palette);
  }

  private pickThemeMode(mode: string): void {
    this.live().setThemeMode(mode);
    showThemeMode(this.context(), mode);
  }

  private themeModeName(mode: string): string {
    return say(`theme_${mode}`);
  }

  // A palette as a small card split down the middle, its light side and its dark side, each the
  // canvas with the accent on it.
  @Builder
  Swatch(palette: string) {
    Row() {
      Column() {
        Circle()
          .width(10)
          .height(10)
          .fill(paletteColors(palette, false).accent)
      }
      .layoutWeight(1)
      .height('100%')
      .justifyContent(FlexAlign.Center)
      .backgroundColor(paletteColors(palette, false).bg)
      Column() {
        Circle()
          .width(10)
          .height(10)
          .fill(paletteColors(palette, true).accent)
      }
      .layoutWeight(1)
      .height('100%')
      .justifyContent(FlexAlign.Center)
      .backgroundColor(paletteColors(palette, true).bg)
    }
    .width(56)
    .height(36)
    .borderRadius(Radius.sm)
    .clip(true)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  Appearance() {
    Column({ space: Space.sm }) {
      Text($r('app.string.theme'))
        .fontSize(16)
        .fontColor(this.colors.text)
      Row({ space: Space.sm }) {
        ForEach(THEME_MODES, (mode: string) => {
          Text(this.themeModeName(mode))
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(mode === this.live().themeMode ? this.colors.accent : this.colors.text)
            .textAlign(TextAlign.Center)
            .layoutWeight(1)
            .padding({ top: Space.sm, bottom: Space.sm })
            .borderRadius(Radius.pill)
            .backgroundColor(mode === this.live().themeMode ? this.colors.accentSoft : this.colors.raised)
            .accessibilityDescription(mode === this.live().themeMode ? say('current') : '')
            .onClick(() => this.pickThemeMode(mode))
        }, (mode: string) => `${mode}:${mode === this.live().themeMode}`)
      }
      .width('100%')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Column({ space: Space.sm }) {
      Text($r('app.string.palette'))
        .fontSize(16)
        .fontColor(this.colors.text)
      Scroll() {
        Row({ space: Space.md }) {
          ForEach(PALETTES, (palette: string) => {
            Column({ space: Space.xs }) {
              this.Swatch(palette)
              Text(say(`palette_${palette}`))
                .fontSize(12)
                .fontWeight(palette === this.live().palette ? FontWeight.Bold : FontWeight.Normal)
                .fontColor(palette === this.live().palette ? this.colors.accent : this.colors.textMuted)
            }
            .padding(Space.xs)
            .borderRadius(Radius.md)
            .border({ width: 1.5, color: palette === this.live().palette ? this.colors.accent : Color.Transparent })
            .accessibilityGroup(true)
            .accessibilityText(`${say(`palette_${palette}`)}：${say(`palette_${palette}_origin`)}`)
            .accessibilityDescription(palette === this.live().palette ? say('current') : '')
            .onClick(() => this.pickPalette(palette))
          }, (palette: string) => `${palette}:${palette === this.live().palette}`)
        }
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .align(Alignment.Start)
      .width('100%')
      Text(say(`palette_${this.live().palette}_origin`))
        .fontSize(13)
        .fontColor(this.colors.textMuted)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
  }

  @Builder
  Translation() {
    Column({ space: Space.sm }) {
      Text($r('app.string.translate_to'))
        .fontSize(16)
        .fontColor(this.colors.text)
      Scroll() {
        Row({ space: Space.sm }) {
          ForEach(TRANSLATE_LANGUAGES, (language: string) => {
            Text(languageName(language))
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(language === this.live().translateTo ? this.colors.accent : this.colors.text)
              .padding({ left: Space.md, right: Space.md, top: Space.sm, bottom: Space.sm })
              .borderRadius(Radius.pill)
              .backgroundColor(language === this.live().translateTo ? this.colors.accentSoft : this.colors.raised)
              .accessibilityDescription(language === this.live().translateTo ? say('current') : '')
              .onClick(() => this.live().setTranslateTo(language))
          }, (language: string) => `${language}:${language === this.live().translateTo}`)
        }
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .align(Alignment.Start)
      .width('100%')
      Text($r('app.string.translate_to_hint'))
        .fontSize(13)
        .fontColor(this.colors.textMuted)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Row({ space: Space.md }) {
      Column({ space: 2 }) {
        Text($r('app.string.auto_translate'))
          .fontSize(16)
          .fontColor(this.colors.text)
        Text($r('app.string.auto_translate_hint'))
          .fontSize(13)
          .fontColor(this.colors.textMuted)
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      Toggle({ type: ToggleType.Switch, isOn: this.live().autoTranslate })
        .selectedColor(this.colors.accent)
        .accessibilityText($r('app.string.auto_translate'))
        .onChange((isOn: boolean) => this.live().setAutoTranslate(isOn))
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    if (this.live().computer() !== null && !this.live().translateSupported()) {
      Text(this.live().canOperate() ? $r('app.string.translate_unsupported') : $r('app.string.translate_view_only'))
        .fontSize(13)
        .fontColor(this.colors.waiting)
        .width('100%')
        .padding({ left: Space.lg, right: Space.lg, bottom: Space.md })
    }
  }

  @Builder
  ThisComputer() {
    Row() {
      Text(this.live().computer() !== null ? this.live().computer()!.name : '')
        .fontSize(16)
        .fontColor(this.colors.text)
        .layoutWeight(1)
      Text(this.live().computer() !== null ? this.live().computer()!.hosts.join(' · ') : '')
        .fontSize(14)
        .fontColor(this.colors.textMuted)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Row() {
      Text($r('app.string.access'))
        .fontSize(16)
        .fontColor(this.colors.text)
        .layoutWeight(1)
      Text(this.live().access() === 'operate' ? $r('app.string.access_operate') : $r('app.string.access_view'))
        .fontSize(14)
        .fontColor(this.colors.textMuted)
    }
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
    Text($r('app.string.forget'))
      .fontSize(16)
      .fontColor(this.colors.danger)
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
            this.GroupTitle($r('app.string.appearance'))
            Column() {
              this.Appearance()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(this.colors.surface)
          }
          .alignItems(HorizontalAlign.Start)
          Column({ space: Space.sm }) {
            this.GroupTitle($r('app.string.translation'))
            Column() {
              this.Translation()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(this.colors.surface)
          }
          .alignItems(HorizontalAlign.Start)
          Column({ space: Space.sm }) {
            this.GroupTitle($r('app.string.security'))
            Column() {
              this.Security()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(this.colors.surface)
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
              .backgroundColor(this.colors.surface)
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
            .backgroundColor(this.colors.surface)
          }
          .alignItems(HorizontalAlign.Start)
          Text($r('app.string.settings_footer'))
            .fontSize(13)
            .lineHeight(19)
            .fontColor(this.colors.textMuted)
            .textAlign(TextAlign.Center)
            .width('100%')
        }
        .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.xxl })
      }
      .align(Alignment.Top)
      .height('100%')
    }
    .title($r('app.string.settings'))
    .backgroundColor(this.colors.bg)
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
    })
  }
}
