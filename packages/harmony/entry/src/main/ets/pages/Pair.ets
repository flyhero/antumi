import { common } from '@kit.AbilityKit';
import { pasteboard, BusinessError } from '@kit.BasicServicesKit';
import { decodePairingCode } from '../link/pairing';
import { Session } from '../session/session';
import { sessionFor } from '../common/SessionPage';
import { Palette, Radius, Space } from '../common/Theme';

// Pairing with a computer: its pairing link pasted in (the desktop's 复制配对链接), then the code
// both screens show while the user allows it on the computer.
@Entry
@Component
struct PairPage {
  @State link: string = '';
  @State code: string = '';
  @State error: string = '';
  @State busy: boolean = false;
  private session: Session | null = null;

  aboutToAppear(): void {
    this.session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
  }

  private async start(): Promise<void> {
    const session = this.session;
    if (session === null || this.busy) return;
    if (decodePairingCode(this.link) === null) {
      this.error = '这不是 Antumi 的配对码，或者版本不对。';
      return;
    }
    this.busy = true;
    this.error = '';
    const failed = await session.pair(this.link, (code: string) => {
      this.code = code;
    });
    this.busy = false;
    if (failed !== null) {
      this.code = '';
      this.error = failed;
      return;
    }
    // Back to the list under this page, which the session already updated.
    this.getUIContext().getRouter().back();
  }

  private pasteFrom(): void {
    try {
      const data: pasteboard.PasteData = pasteboard.getSystemPasteboard().getDataSync();
      const text = data.getPrimaryText();
      if (typeof text === 'string') this.link = text.trim();
    } catch (error) {
      this.error = `读不到剪贴板：${(error as BusinessError).message}`;
    }
  }

  @Builder
  Digits() {
    Row({ space: 6 }) {
      ForEach(this.code.split(''), (digit: string, index: number) => {
        Text(digit)
          .fontSize(26)
          .fontWeight(FontWeight.Bold)
          .fontFamily('monospace')
          .fontColor(Palette.text)
          .textAlign(TextAlign.Center)
          .width(42)
          .height(54)
          .borderRadius(Radius.md)
          .backgroundColor(Palette.raised)
          .margin({ left: index === 3 ? Space.md : 0 })
      }, (digit: string, index: number) => `${index}:${digit}`)
    }
  }

  build() {
    Column({ space: Space.lg }) {
      Row() {
        SymbolGlyph($r('sys.symbol.chevron_left'))
          .fontSize(22)
          .fontColor([Palette.text])
          .onClick(() => this.getUIContext().getRouter().back())
        Text('配对电脑')
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(Palette.text)
          .margin({ left: Space.sm })
      }
      .width('100%')
      .height(48)

      if (this.code.length > 0) {
        Column({ space: Space.lg }) {
          Text('在电脑上核对确认码')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(Palette.text)
          this.Digits()
          Text('电脑上显示的码和这里一致，再在电脑上点允许。')
            .fontSize(14)
            .fontColor(Palette.textMuted)
            .textAlign(TextAlign.Center)
          LoadingProgress()
            .width(28)
            .height(28)
            .color(Palette.textMuted)
        }
        .width('100%')
        .padding({ top: Space.xxl, bottom: Space.xxl, left: Space.lg, right: Space.lg })
        .backgroundColor(Palette.surface)
        .borderRadius(Radius.lg)
      } else {
        Text('在电脑上打开 Antumi 的 设置 → 手机 → 添加手机，点「复制配对链接」，把链接发到这部手机上，再粘贴到下面。')
          .fontSize(14)
          .lineHeight(20)
          .fontColor(Palette.textMuted)
        TextArea({ text: this.link, placeholder: '粘贴配对链接（antumi://pair?p=…）' })
          .fontSize(14)
          .fontFamily('monospace')
          .fontColor(Palette.text)
          .constraintSize({ minHeight: 120 })
          .backgroundColor(Palette.surface)
          .borderRadius(Radius.md)
          .border({ width: 1, color: Palette.border })
          .onChange((value: string) => {
            this.link = value;
            this.error = '';
          })
        Row({ space: Space.sm }) {
          PasteButton({ icon: PasteIconStyle.LINES, text: PasteDescription.PASTE, buttonType: ButtonType.Capsule })
            .backgroundColor(Palette.raised)
            .fontColor(Palette.text)
            .iconColor(Palette.text)
            .onClick((event: ClickEvent, result: PasteButtonOnClickResult) => {
              if (result === PasteButtonOnClickResult.SUCCESS) this.pasteFrom();
            })
          Blank()
          Button(this.busy ? '正在配对…' : '配对')
            .enabled(!this.busy && this.link.trim().length > 0)
            .backgroundColor(Palette.accent)
            .fontColor(Palette.accentText)
            .onClick(() => {
              this.start();
            })
        }
        .width('100%')
      }
      if (this.error.length > 0) {
        Text(this.error)
          .fontSize(14)
          .fontColor(Palette.danger)
          .textAlign(TextAlign.Center)
          .width('100%')
      }
    }
    .width('100%')
    .height('100%')
    .padding({ left: Space.lg, right: Space.lg })
    .backgroundColor(Palette.bg)
  }
}
