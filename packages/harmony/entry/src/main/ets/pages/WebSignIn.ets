import { common } from '@kit.AbilityKit';
import { WebScan, WebScanRequest, readWebScan, webScanStage } from '../link/web-scan';
import { Computer } from '../session/computers';
import { Session, failureText } from '../session/session';
import { say } from '../model/words';
import { sessionFor } from '../common/SessionPage';
import { openComputer } from '../common/ComputerList';
import { PALETTE_KEY, Radius, Space, currentColors } from '../common/Theme';
import { PaletteColors } from '../model/palettes';
import { ActionButton } from '../common/Ui';
import { scanCode, scannerAvailable } from '../platform/HmsKits';
import { confirmTap } from '../platform/Haptics';

@Builder
export function WebSignInBuilder(name: string, param: Object) {
  WebSignInPage()
}

// Lets a browser in that shows a code on its sign-in page (docs/WEB.md, 扫码登录), as the Android
// app's WebSignInScreen: read or type the code, see which browser it is, then allow it or not.
@Component
struct WebSignInPage {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @State version: number = 0;
  @State canScan: boolean = false;
  @State digits: string = '';
  @State wrong: boolean = false;
  @State scan: WebScan | null = null;
  @State request: WebScanRequest | null = null;
  @State failed: string = '';
  // Which answer is on its way: 'allow', 'refuse' or none.
  @State answering: string = '';
  // The code being asked about, so that each is asked once.
  private asked: string = '';
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  private pathStack: NavPathStack | null = null;

  aboutToAppear(): void {
    const session = this.live();
    this.unsubscribe = session.subscribe(() => {
      this.version = session.version;
      this.ask();
    });
    this.checkScanner();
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

  private async checkScanner(): Promise<void> {
    this.canScan = await scannerAvailable();
  }

  private async read(): Promise<void> {
    const text = await scanCode(this.getUIContext().getHostContext() as common.UIAbilityContext);
    if (text === null) return;
    const scan = readWebScan(text);
    this.wrong = scan === null;
    if (scan !== null) this.start(scan);
  }

  private start(scan: WebScan): void {
    confirmTap();
    this.scan = scan;
    this.request = null;
    this.failed = '';
    this.asked = '';
    // The page may be on another paired computer than the one the phone shows.
    const computer = this.live().webScanComputer(scan);
    if (computer !== null) openComputer(this.live(), computer);
    this.ask();
  }

  private again(): void {
    this.scan = null;
    this.digits = '';
  }

  private computer(): Computer | null {
    return this.scan === null ? null : this.live().webScanComputer(this.scan);
  }

  private stage(): string {
    const session = this.live();
    const computer = this.computer();
    if (computer === null) return 'not-paired';
    if (session.current !== computer.key) return 'connecting';
    return webScanStage(session.status, session.access(), session.welcome === null ? null : session.welcome.features);
  }

  // Asks which browser it is, once the computer can be asked.
  private async ask(): Promise<void> {
    const scan = this.scan;
    if (scan === null || this.asked === scan.code || this.stage() !== 'ready') return;
    this.asked = scan.code;
    try {
      const request = await this.live().webScanRequest(scan.code);
      if (this.scan === scan) this.request = request;
    } catch (error) {
      if (this.scan === scan) this.failed = failureText(error as Error);
    }
  }

  private async answer(allow: boolean): Promise<void> {
    const scan = this.scan;
    if (scan === null) return;
    confirmTap();
    this.answering = allow ? 'allow' : 'refuse';
    try {
      await this.live().answerWebScan(scan.code, allow);
      if (allow) this.live().tell(say('web_sign_in_done'));
      if (this.pathStack !== null) this.pathStack.pop();
    } catch (error) {
      this.failed = failureText(error as Error);
    } finally {
      this.answering = '';
    }
  }

  // What keeps this from going on, if anything.
  private problem(): string {
    if (this.failed.length > 0) return this.failed;
    const computer = this.computer();
    const name = computer === null ? '' : computer.name;
    switch (this.stage()) {
      case 'not-paired': return say('web_sign_in_not_paired');
      case 'view-only': return say('web_sign_in_view_only', name);
      case 'old-core': return say('web_sign_in_old_core', name);
      case 'offline': return say('web_sign_in_offline', name);
      default: return '';
    }
  }

  @Builder
  Read() {
    if (this.canScan) {
      Column({ space: Space.md }) {
        SymbolGlyph($r('sys.symbol.qrcode'))
          .fontSize(44)
          .fontColor([this.colors.accent])
        Text(say('web_sign_in_hint'))
          .fontSize(14)
          .lineHeight(20)
          .fontColor(this.colors.textMuted)
          .textAlign(TextAlign.Center)
        ActionButton({ label: say('web_sign_in_scan'), kind: 'primary', onTap: () => {
          this.read();
        } })
      }
      .width('100%')
      .padding({ top: Space.xl, bottom: Space.xl, left: Space.lg, right: Space.lg })
      .borderRadius(Radius.lg)
      .backgroundColor(this.colors.surface)
      .border({ width: 0.5, color: this.colors.border })
      if (this.wrong) {
        Text(say('web_sign_in_wrong_code'))
          .fontSize(14)
          .fontColor(this.colors.danger)
      }
    }
    Text(this.canScan ? say('web_sign_in_or_type') : say('web_sign_in_type'))
      .fontSize(13)
      .fontColor(this.colors.text3)
    // Goes on by itself at the eighth digit.
    TextInput({ text: this.digits, placeholder: '0000 0000' })
      .type(InputType.Number)
      .maxLength(8)
      .fontSize(24)
      .fontFamily('monospace')
      .fontColor(this.colors.text)
      .placeholderColor(this.colors.text3)
      .placeholderFont({ size: 24, family: 'monospace' })
      .textAlign(TextAlign.Center)
      .height(56)
      .backgroundColor(this.colors.surface)
      .borderRadius(Radius.md)
      .border({ width: 0.5, color: this.colors.border })
      .accessibilityText(say('web_sign_in_digits'))
      .onChange((value: string) => {
        this.digits = value;
        const scan = readWebScan(value);
        if (scan !== null && this.scan === null) this.start(scan);
      })
  }

  @Builder
  Fact(label: string, value: string) {
    Row({ space: Space.md }) {
      Text(label)
        .fontSize(14)
        .fontColor(this.colors.textMuted)
      Text(value)
        .fontSize(14)
        .fontColor(this.colors.text)
        .textAlign(TextAlign.End)
        .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Top)
  }

  @Builder
  Ask(request: WebScanRequest) {
    Column({ space: Space.lg }) {
      Column() {
        SymbolGlyph($r('sys.symbol.desktop_site'))
          .fontSize(26)
          .fontColor([this.colors.accent])
      }
      .width(56)
      .height(56)
      .borderRadius(28)
      .backgroundColor(this.colors.accentSoft)
      .justifyContent(FlexAlign.Center)
      Text(say('web_sign_in_ask'))
        .fontSize(17)
        .fontWeight(600)
        .fontColor(this.colors.text)
      Column({ space: Space.sm }) {
        this.Fact(say('web_sign_in_browser'), request.name)
        this.Fact(say('web_sign_in_address'), request.origin)
        this.Fact(say('web_sign_in_computer'), this.computer()?.name ?? '')
      }
      .width('100%')
      Text(say('web_sign_in_warning'))
        .fontSize(14)
        .lineHeight(20)
        .fontColor(this.colors.textMuted)
        .width('100%')
    }
    .width('100%')
    .padding({ top: Space.xl, bottom: Space.xl, left: Space.lg, right: Space.lg })
    .borderRadius(Radius.lg)
    .backgroundColor(this.colors.surface)
    .border({ width: 0.5, color: this.colors.border })
    ActionButton({ label: say('web_sign_in_allow'), kind: 'primary', busy: this.answering === 'allow', disabled: this.answering === 'refuse', onTap: () => {
      this.answer(true);
    } })
    ActionButton({ label: say('web_sign_in_refuse'), busy: this.answering === 'refuse', disabled: this.answering === 'allow', onTap: () => {
      this.answer(false);
    } })
  }

  @Builder
  Note(text: string, waiting: boolean) {
    Column({ space: Space.md }) {
      if (waiting) {
        LoadingProgress()
          .width(28)
          .height(28)
          .color(this.colors.textMuted)
      }
      Text(text)
        .fontSize(14)
        .lineHeight(20)
        .fontColor(this.colors.text)
        .textAlign(TextAlign.Center)
    }
    .width('100%')
    .padding({ top: Space.xl, bottom: Space.xl, left: Space.lg, right: Space.lg })
    .borderRadius(Radius.lg)
    .backgroundColor(this.colors.surface)
    .border({ width: 0.5, color: this.colors.border })
  }

  build() {
    NavDestination() {
      Scroll() {
        Column({ space: Space.lg }) {
          if (this.scan === null) {
            this.Read()
          } else if (this.problem().length > 0) {
            this.Note(this.problem(), false)
            ActionButton({ label: say('web_sign_in_again'), onTap: () => this.again() })
          } else if (this.request !== null) {
            this.Ask(this.request)
          } else {
            this.Note(say('web_sign_in_connecting', this.computer()?.name ?? ''), true)
          }
        }
        .width('100%')
        .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.lg })
      }
      .width('100%')
      .height('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .title($r('app.string.web_sign_in'))
    .backgroundColor(this.colors.bg)
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
      // Read while pairing.
      const scan = readWebScan(String(context.pathInfo.param));
      if (scan !== null) this.start(scan);
    })
  }
}
