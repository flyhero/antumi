import { common, bundleManager } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { Session } from '../session/session';
import { Computer } from '../session/computers';
import { say } from '../model/words';
import { sessionFor } from '../common/SessionPage';
import { lockAvailable } from '../platform/AppLock';
import { MARKDOWN_KEY, MarkdownLook, PALETTE_KEY, Radius, Space, currentColors, currentMarkdown, showBackdrop, showMarkdownTheme, showPalette,
  showThemeMode } from '../common/Theme';
import { PALETTES, PaletteColors, THEME_MODES, paletteColors } from '../model/palettes';
import { BACKDROPS, BACKDROP_FITS, BACKDROP_MODES, BackdropPainting, BackdropSettings, backdropPainting } from '../model/backdrops';
import { MARKDOWN_SAMPLE, MARKDOWN_THEMES, markdownColors } from '../model/markdown-themes';
import { MarkdownView } from '../common/MarkdownView';
import { clearBackdrops, pickBackdrop } from '../platform/PhotoPicker';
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
  @StorageProp(MARKDOWN_KEY) look: MarkdownLook = currentMarkdown();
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

  // A change to one background setting, kept and shown at once.
  private changeBackdrop(change: (settings: BackdropSettings) => void): void {
    const next: BackdropSettings = {
      mode: this.live().backdrop.mode, preset: this.live().backdrop.preset, opacity: this.live().backdrop.opacity,
      blur: this.live().backdrop.blur, surfaceOpacity: this.live().backdrop.surfaceOpacity, fit: this.live().backdrop.fit
    };
    change(next);
    this.live().setBackdrop(next);
    showBackdrop(this.live().backdrop, this.live().backdropImage);
  }

  private async choosePicture(): Promise<void> {
    const path = await pickBackdrop(this.context().filesDir);
    if (path === null) return;
    this.live().setBackdropImage(path);
    this.changeBackdrop((settings: BackdropSettings) => {
      settings.mode = 'image';
    });
  }

  private clearPicture(): void {
    clearBackdrops(this.context().filesDir, '');
    this.live().setBackdropImage('');
    this.changeBackdrop((settings: BackdropSettings) => {
      if (settings.mode === 'image') settings.mode = 'none';
    });
  }

  private pickMarkdownTheme(theme: string): void {
    this.live().setMarkdownTheme(theme);
    showMarkdownTheme(theme);
  }

  // A gradient as a small card, as the palette swatches: its light side and its dark side.
  @Builder
  BackdropSwatch(preset: string) {
    Row() {
      Column()
        .layoutWeight(1)
        .height('100%')
        .linearGradient({ angle: backdropPainting(preset, false).angle, colors: this.paintingStops(backdropPainting(preset, false)) })
      Column()
        .layoutWeight(1)
        .height('100%')
        .linearGradient({ angle: backdropPainting(preset, true).angle, colors: this.paintingStops(backdropPainting(preset, true)) })
    }
    .width(56)
    .height(36)
    .borderRadius(Radius.sm)
    .clip(true)
    .border({ width: 1, color: this.colors.border })
  }

  // The swatch's wash: the painting's spots over its base, as stops along its angle.
  private paintingStops(painting: BackdropPainting): Array<[ResourceColor, number]> {
    const out: Array<[ResourceColor, number]> = [];
    out.push([painting.spots.length > 0 ? painting.spots[0].color : painting.base[0], 0]);
    out.push([painting.base[1], 0.5]);
    out.push([painting.spots.length > 1 ? painting.spots[1].color : painting.base[2], 1]);
    return out;
  }

  // The background's strength settings, by name: opacity, blur or surface.
  private sliderValue(kind: string): number {
    const backdrop = this.live().backdrop;
    return kind === 'blur' ? backdrop.blur : kind === 'surface' ? backdrop.surfaceOpacity : backdrop.opacity;
  }

  private sliderShown(kind: string): string {
    return kind === 'blur' ? `${this.sliderValue(kind)} vp` : `${this.sliderValue(kind)}%`;
  }

  private slide(kind: string, value: number): void {
    this.changeBackdrop((settings: BackdropSettings) => {
      if (kind === 'blur') settings.blur = value;
      else if (kind === 'surface') settings.surfaceOpacity = value;
      else settings.opacity = value;
    });
  }

  // A slider row; it reads its value itself, since a builder's arguments are taken once.
  @Builder
  SliderRow(kind: string, title: string, low: number, high: number) {
    Column({ space: 2 }) {
      Row() {
        Text(title)
          .fontSize(15)
          .fontColor(this.colors.text)
          .layoutWeight(1)
        Text(this.sliderShown(kind))
          .fontSize(13)
          .fontColor(this.colors.textMuted)
      }
      .width('100%')
      Slider({ value: this.sliderValue(kind), min: low, max: high, step: 1 })
        .selectedColor(this.colors.accent)
        .trackColor(this.colors.raised)
        .blockColor(this.colors.accent)
        .width('100%')
        .accessibilityText(title)
        .onChange((next: number, mode: SliderChangeMode) => {
          if (mode === SliderChangeMode.End || mode === SliderChangeMode.Click) this.slide(kind, Math.round(next));
        })
    }
    .width('100%')
  }

  // A row of choices for a background setting, by name: mode or fit. It reads the current one
  // itself, since a builder's arguments are taken once.
  private choicePicked(kind: string): string {
    return kind === 'fit' ? this.live().backdrop.fit : this.live().backdrop.mode;
  }

  private choose(kind: string, value: string): void {
    if (kind === 'fit') {
      this.changeBackdrop((settings: BackdropSettings) => {
        settings.fit = value;
      });
      return;
    }
    if (value === 'image' && this.live().backdropImage.length === 0) {
      this.choosePicture();
      return;
    }
    this.changeBackdrop((settings: BackdropSettings) => {
      settings.mode = value;
    });
  }

  @Builder
  Choices(kind: string, values: string[]) {
    Row({ space: Space.sm }) {
      ForEach(values, (value: string) => {
        Text(say(`backdrop_${kind}_${value}`))
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(value === this.choicePicked(kind) ? this.colors.accent : this.colors.text)
          .textAlign(TextAlign.Center)
          .layoutWeight(1)
          .padding({ top: Space.sm, bottom: Space.sm })
          .borderRadius(Radius.pill)
          .backgroundColor(value === this.choicePicked(kind) ? this.colors.accentSoft : this.colors.raised)
          .accessibilityDescription(value === this.choicePicked(kind) ? say('current') : '')
          .onClick(() => this.choose(kind, value))
      }, (value: string) => `${kind}:${value}:${value === this.choicePicked(kind)}`)
    }
    .width('100%')
  }

  @Builder
  Background() {
    Column({ space: Space.md }) {
      Text($r('app.string.backdrop_mode_hint'))
        .fontSize(13)
        .fontColor(this.colors.textMuted)
      this.Choices('mode', BACKDROP_MODES)
      if (this.live().backdrop.mode === 'preset') {
        Scroll() {
          Row({ space: Space.md }) {
            ForEach(BACKDROPS, (preset: string) => {
              Column({ space: Space.xs }) {
                this.BackdropSwatch(preset)
                Text(say(`backdrop_${preset.replace('-', '_')}`))
                  .fontSize(12)
                  .fontWeight(preset === this.live().backdrop.preset ? FontWeight.Bold : FontWeight.Normal)
                  .fontColor(preset === this.live().backdrop.preset ? this.colors.accent : this.colors.textMuted)
              }
              .padding(Space.xs)
              .borderRadius(Radius.md)
              .border({ width: 1.5, color: preset === this.live().backdrop.preset ? this.colors.accent : Color.Transparent })
              .accessibilityGroup(true)
              .accessibilityText(`${say(`backdrop_${preset.replace('-', '_')}`)}：${say(`backdrop_${preset.replace('-', '_')}_origin`)}`)
              .accessibilityDescription(preset === this.live().backdrop.preset ? say('current') : '')
              .onClick(() => this.changeBackdrop((settings: BackdropSettings) => {
                settings.preset = preset;
              }))
            }, (preset: string) => `${preset}:${preset === this.live().backdrop.preset}`)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .align(Alignment.Start)
        .width('100%')
        Text(say(`backdrop_${this.live().backdrop.preset.replace('-', '_')}_origin`))
          .fontSize(13)
          .fontColor(this.colors.textMuted)
      }
      if (this.live().backdrop.mode === 'image') {
        Row({ space: Space.sm }) {
          Text($r('app.string.backdrop_replace'))
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ left: Space.md, right: Space.md, top: Space.sm, bottom: Space.sm })
            .borderRadius(Radius.pill)
            .backgroundColor(this.colors.accentSoft)
            .onClick(() => this.choosePicture())
          Text($r('app.string.backdrop_clear'))
            .fontSize(14)
            .fontColor(this.colors.danger)
            .padding({ left: Space.md, right: Space.md, top: Space.sm, bottom: Space.sm })
            .onClick(() => this.clearPicture())
        }
        Column({ space: Space.xs }) {
          Text($r('app.string.backdrop_fit'))
            .fontSize(15)
            .fontColor(this.colors.text)
          this.Choices('fit', BACKDROP_FITS)
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
      }
      if (this.live().backdrop.mode !== 'none') {
        this.SliderRow('opacity', say('backdrop_opacity'), 5, 100)
        this.SliderRow('blur', say('backdrop_blur'), 0, 30)
        this.SliderRow('surface', say('backdrop_surface'), 30, 95)
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
  }

  // The theme's three colours in a small card, as the desktop's picker shows them.
  @Builder
  MarkdownSwatch(theme: string) {
    Column({ space: 3 }) {
      Row()
        .width(26)
        .height(9)
        .borderRadius(4.5)
        .backgroundColor(markdownColors(theme, this.look.dark).accent.length > 0 ? markdownColors(theme, this.look.dark).accent : this.colors.accent)
      Row({ space: 3 }) {
        Circle()
          .width(9)
          .height(9)
          .fill(markdownColors(theme, this.look.dark).secondary.length > 0 ? markdownColors(theme, this.look.dark).secondary : this.colors.text)
        Circle()
          .width(9)
          .height(9)
          .fill(this.colors.textMuted)
      }
    }
    .padding(Space.sm)
    .borderRadius(Radius.sm)
    .backgroundColor(this.colors.raised)
  }

  @Builder
  MarkdownThemes() {
    Column({ space: Space.md }) {
      Text($r('app.string.markdown_theme_hint'))
        .fontSize(13)
        .fontColor(this.colors.textMuted)
      Grid() {
        ForEach(MARKDOWN_THEMES, (theme: string) => {
          GridItem() {
            Row({ space: Space.sm }) {
              this.MarkdownSwatch(theme)
              Text(say(`markdown_theme_${theme}`))
                .fontSize(14)
                .fontWeight(theme === this.live().markdownTheme ? FontWeight.Bold : FontWeight.Normal)
                .fontColor(this.colors.text)
                .layoutWeight(1)
            }
            .width('100%')
            .padding(Space.sm)
            .borderRadius(Radius.md)
            .backgroundColor(theme === this.live().markdownTheme ? this.colors.accentSoft : Color.Transparent)
            .border({ width: 1.5, color: theme === this.live().markdownTheme ? this.colors.accent : this.colors.border })
            .accessibilityGroup(true)
            .accessibilityText(`${say(`markdown_theme_${theme}`)}：${say(`markdown_theme_${theme}_description`)}`)
            .accessibilityDescription(theme === this.live().markdownTheme ? say('current') : '')
            .onClick(() => this.pickMarkdownTheme(theme))
          }
        }, (theme: string) => `${theme}:${theme === this.live().markdownTheme}`)
      }
      .columnsTemplate('1fr 1fr')
      .columnsGap(Space.sm)
      .rowsGap(Space.sm)
      .width('100%')
      .height(3 * 60 + 2 * Space.sm)
      Text(say(`markdown_theme_${this.live().markdownTheme}_description`))
        .fontSize(13)
        .fontColor(this.colors.textMuted)
      // The desktop's sample, drawn as a reply is, so the theme is seen as it will be.
      Column() {
        MarkdownView({ text: MARKDOWN_SAMPLE })
      }
      .width('100%')
      .padding(Space.md)
      .borderRadius(Radius.md)
      .border({ width: 1, color: this.colors.border })
      .accessibilityText($r('app.string.markdown_theme_preview'))
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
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
            this.GroupTitle($r('app.string.backdrop'))
            Column() {
              this.Background()
            }
            .width('100%')
            .borderRadius(Radius.lg)
            .backgroundColor(this.colors.surface)
          }
          .alignItems(HorizontalAlign.Start)
          Column({ space: Space.sm }) {
            this.GroupTitle($r('app.string.markdown_theme'))
            Column() {
              this.MarkdownThemes()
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
