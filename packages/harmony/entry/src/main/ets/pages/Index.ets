import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { Conversation, ago, conversationAsking, conversationCrashed, conversationWaiting, conversationWorking, isCommandRequest, listed,
  relativePath, where } from '../model/conversation';
import { say } from '../model/words';
import { sessionFor, statusText } from '../common/SessionPage';
import { PALETTE_KEY, Radius, Space, currentColors } from '../common/Theme';
import { PaletteColors } from '../model/palettes';
import { BackdropView } from '../common/BackdropView';
import { QuotaStrip } from '../common/QuotaView';
import { askToUnlock } from '../platform/AppLock';
import { confirmTap, tap } from '../platform/Haptics';

interface Groups {
  waiting: Conversation[];
  running: Conversation[];
  recent: Conversation[];
}

// The computer's conversations: what waits on the user first, with a plain approval answered right
// here, then what runs, then the rest. Hosts the app's Navigation: pairing and each chat are its
// destinations (resources/base/profile/route_map.json), side by side on a wide screen.
@Entry
@Component
struct Index {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @State version: number = 0;
  @State now: number = Date.now();
  @State busy: string = '';
  private pathStack: NavPathStack = new NavPathStack();
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  private clockTimer: number = -1;

  aboutToAppear(): void {
    const session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    this.session = session;
    this.unsubscribe = session.subscribe(() => {
      this.version = session.version;
      this.openTapped();
    });
    this.version = session.version;
    // A push tapped with the app closed: its chat once the list is up.
    setTimeout(() => this.openTapped(), 0);
    this.clockTimer = setInterval(() => {
      this.now = Date.now();
    }, 60000);
  }

  // The session, read through the change counter so that whatever shows it redraws on a change:
  // ArkUI redraws only what read a state that changed.
  private live(): Session {
    if (this.version < 0 || this.session === null) {
      this.session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    }
    return this.session;
  }

  aboutToDisappear(): void {
    if (this.unsubscribe !== null) this.unsubscribe();
    clearInterval(this.clockTimer);
  }

  onPageShow(): void {
    this.now = Date.now();
    this.version = this.live().version;
  }

  private groups(): Groups {
    const groups: Groups = { waiting: [], running: [], recent: [] };
    const shown: Conversation[] = [];
    this.live().conversations.forEach((conversation: Conversation) => {
      if (listed(conversation)) shown.push(conversation);
    });
    shown.sort((a: Conversation, b: Conversation) => b.updatedAt - a.updatedAt);
    for (const conversation of shown) {
      if (conversationWaiting(conversation) || conversationAsking(conversation)) groups.waiting.push(conversation);
      else if (conversationWorking(conversation)) groups.running.push(conversation);
      else if (groups.recent.length < 100) groups.recent.push(conversation);
    }
    return groups;
  }

  // The conversation a tapped push names, over whatever was open.
  private openTapped(): void {
    const id = this.live().takeOpening();
    if (id === null) return;
    this.pathStack.clear(false);
    this.pathStack.pushPathByName('chat', id, false);
  }

  private open(conversation: Conversation): void {
    tap();
    this.pathStack.pushPathByName('chat', conversation.id);
  }

  private pair(): void {
    this.pathStack.pushPathByName('pair', '');
  }

  private reconnect(): void {
    const session = this.live();
    const current = session.current;
    if (session.status === 'online') session.refresh();
    else if (current !== null) session.connect(current);
  }

  private async answer(conversation: Conversation, decision: string): Promise<void> {
    const request = conversation.request;
    if (request === null) return;
    confirmTap();
    this.busy = `${conversation.id}:${decision}`;
    await this.live().respond(conversation.id, request.requestId, decision, null, null, null);
    this.busy = '';
  }

  private quickAnswer(conversation: Conversation): boolean {
    const request = conversation.request;
    if (request === null || !this.live().canOperate()) return false;
    return request.kind === 'approval' && request.decisions.indexOf('allow') >= 0 && request.tool !== null && !/ExitPlanMode|plan/i.test(request.tool);
  }

  private titleOf(): NavigationCommonTitle {
    const computer = this.live().computer();
    return { main: computer !== null ? computer.name : say('app_name'), sub: statusText(this.live().status) };
  }

  // Drawn here rather than as menu items: the system's menu does not give its icons the item's
  // text for a screen reader.
  @Builder
  MenuButton(icon: Resource, label: Resource, action: () => void) {
    Button({ type: ButtonType.Circle }) {
      SymbolGlyph(icon)
        .fontSize(20)
        .fontColor([this.colors.text])
    }
    .width(40)
    .height(40)
    .backgroundColor(this.colors.raised)
    .accessibilityText(label)
    .onClick(action)
  }

  @Builder
  Menu() {
    if (this.live().computers.length > 0) {
      Row({ space: Space.xs }) {
        if (this.live().status === 'online' && this.live().canOperate()) {
          this.MenuButton($r('sys.symbol.plus'), $r('app.string.new_conversation'), () => this.pathStack.pushPathByName('new', ''))
        }
        this.MenuButton($r('sys.symbol.arrow_clockwise'), $r('app.string.refresh'), () => this.reconnect())
        this.MenuButton($r('sys.symbol.checkmark_square_on_square'), $r('app.string.tasks'), () => this.pathStack.pushPathByName('tasks', ''))
        this.MenuButton($r('sys.symbol.list_bullet'), $r('app.string.switch_computer'), () => this.pathStack.pushPathByName('computers', ''))
        this.MenuButton($r('sys.symbol.gearshape'), $r('app.string.settings'), () => this.pathStack.pushPathByName('settings', ''))
      }
    }
  }

  private commandRequest(conversation: Conversation): boolean {
    return isCommandRequest(conversation.request !== null ? conversation.request.tool : null);
  }

  @Builder
  Waiting(conversation: Conversation) {
    Column({ space: Space.md }) {
      Column({ space: 2 }) {
        Text(conversation.title.length > 0 ? conversation.title : $r('app.string.untitled'))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(`${where(conversation)} · ${ago(conversation.updatedAt, this.now)}`)
          .fontSize(13)
          .fontColor(this.colors.textMuted)
          .maxLines(1)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      Column({ space: 2 }) {
        Text(conversation.request !== null && conversation.request.kind === 'question' ? $r('app.string.asks_you') : $r('app.string.needs_approval'))
          .fontSize(13)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.waiting)
        Text(conversation.request !== null ? relativePath(conversation.request.title, conversation.projectPaths) : $r('app.string.waiting_short'))
          .fontSize(this.commandRequest(conversation) ? 13 : 14)
          .fontFamily(this.commandRequest(conversation) ? 'monospace' : undefined)
          .fontColor(this.colors.text)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      .padding(Space.md)
      .borderRadius(Radius.md)
      .backgroundColor(this.colors.waitingSoft)
      if (this.quickAnswer(conversation)) {
        Row({ space: Space.sm }) {
          Button($r('app.string.deny'))
            .layoutWeight(1)
            .backgroundColor(this.colors.raised)
            .fontColor(this.colors.text)
            .enabled(this.busy.length === 0)
            .opacity(this.busy === `${conversation.id}:deny` ? 0.5 : 1)
            .onClick(() => {
              this.answer(conversation, 'deny');
            })
          Button($r('app.string.allow'))
            .layoutWeight(1)
            .backgroundColor(this.colors.accent)
            .fontColor(this.colors.accentText)
            .enabled(this.busy.length === 0)
            .opacity(this.busy === `${conversation.id}:allow` ? 0.5 : 1)
            .onClick(() => {
              this.answer(conversation, 'allow');
            })
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(Space.lg)
    .borderRadius(Radius.lg)
    .backgroundColor(this.colors.surface)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => this.open(conversation))
  }

  @Builder
  Line(conversation: Conversation, running: boolean) {
    Row({ space: Space.md }) {
      Column()
        .width(8)
        .height(8)
        .borderRadius(4)
        .backgroundColor(running ? this.colors.running : conversationCrashed(conversation) ? this.colors.danger : this.colors.sunken)
        .accessibilityLevel('no')
      Column({ space: 2 }) {
        Text(conversation.title.length > 0 ? conversation.title : $r('app.string.untitled'))
          .fontSize(16)
          .fontColor(this.colors.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(running && conversation.doing !== null ? conversation.doing : where(conversation))
          .fontSize(13)
          .fontColor(running ? this.colors.running : this.colors.textMuted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      if (!running) {
        Text(ago(conversation.updatedAt, this.now))
          .fontSize(13)
          .fontColor(this.colors.text3)
      }
    }
    .width('100%')
    .padding({ top: Space.md, bottom: Space.md, left: Space.lg, right: Space.lg })
    .onClick(() => this.open(conversation))
  }

  // A section reads its conversations as it draws (a builder's arguments are taken once), so a
  // conversation that starts or stops running moves between them.
  @Builder
  Section(running: boolean) {
    Column() {
      Text(running ? $r('app.string.section_running') : $r('app.string.section_recent'))
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.textMuted)
        .padding({ left: Space.xs, bottom: Space.sm })
        .width('100%')
      Column() {
        ForEach(running ? this.groups().running : this.groups().recent, (conversation: Conversation) => {
          this.Line(conversation, running)
        }, (conversation: Conversation) => `${conversation.id}:${conversation.updatedAt}:${conversation.title}:${conversation.turn}:${conversation.doing ?? ''}:${conversation.lastExitCode ?? ''}:${this.now}`)
      }
      .width('100%')
      .borderRadius(Radius.lg)
      .backgroundColor(this.colors.surface)
    }
    .width('100%')
  }

  @Builder
  Empty() {
    Column({ space: Space.lg }) {
      Text($r('app.string.no_computer_title'))
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.text)
      Text($r('app.string.no_computer_body'))
        .fontSize(14)
        .lineHeight(20)
        .fontColor(this.colors.textMuted)
        .textAlign(TextAlign.Center)
      Button($r('app.string.pair_computer'))
        .backgroundColor(this.colors.accent)
        .fontColor(this.colors.accentText)
        .onClick(() => this.pair())
    }
    .width('100%')
    .padding({ top: 80, left: Space.xl, right: Space.xl })
  }

  @Builder
  Conversations() {
    Scroll() {
      Column({ space: Space.xl }) {
        if (this.live().status === 'offline') {
          Text($r('app.string.offline_hint'))
            .fontSize(13)
            .lineHeight(18)
            .fontColor(this.colors.textMuted)
            .padding(Space.md)
            .borderRadius(Radius.md)
            .backgroundColor(this.colors.raised)
            .width('100%')
        }
        if (this.live().status === 'revoked') {
          Text($r('app.string.revoked_hint'))
            .fontSize(13)
            .fontColor(this.colors.danger)
            .padding(Space.md)
            .borderRadius(Radius.md)
            .backgroundColor(this.colors.dangerSoft)
            .width('100%')
        }
        if (this.live().notice !== null) {
          Text(this.live().notice)
            .fontSize(13)
            .fontColor(this.colors.danger)
            .width('100%')
            .onClick(() => this.live().dismissNotice())
        }
        if (this.live().usage !== null) {
          QuotaStrip({ usage: this.live().usage!, now: this.now })
        }
        if (this.groups().waiting.length > 0) {
          Column({ space: Space.sm }) {
            Text($r('app.string.section_waiting', this.groups().waiting.length))
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.waiting)
              .width('100%')
            ForEach(this.groups().waiting, (conversation: Conversation) => {
              this.Waiting(conversation)
            }, (conversation: Conversation) => `${conversation.id}:${conversation.updatedAt}:${conversation.title}:${conversation.turn}:${conversation.request !== null ? conversation.request.requestId : ''}:${this.busy}`)
          }
        }
        if (this.groups().running.length > 0) {
          this.Section(true)
        }
        if (this.groups().recent.length > 0) {
          this.Section(false)
        }
        if (this.live().status === 'online' && this.live().conversations.size === 0) {
          Text($r('app.string.no_conversations'))
            .fontSize(14)
            .fontColor(this.colors.textMuted)
        }
      }
      .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.xxl })
    }
    .scrollBar(BarState.Off)
    .width('100%')
    .height('100%')
    .align(Alignment.Top)
  }

  private async unlock(): Promise<void> {
    if (await askToUnlock()) this.live().unlock();
  }

  @Builder
  Locked() {
    Column({ space: Space.lg }) {
      SymbolGlyph($r('sys.symbol.lock'))
        .fontSize(40)
        .fontColor([this.colors.accent])
      Text($r('app.string.app_name'))
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.colors.text)
      Button($r('app.string.unlock'))
        .backgroundColor(this.colors.accent)
        .fontColor(this.colors.accentText)
        .onClick(() => {
          this.unlock();
        })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor(this.colors.bg)
    .onAppear(() => {
      this.unlock();
    })
  }

  build() {
    Stack() {
      // The user's background, behind every page; the pages' ground is see-through over it.
      BackdropView()
      Navigation(this.pathStack) {
        if (this.live().computers.length === 0) {
          this.Empty()
        } else {
          this.Conversations()
        }
      }
      .title(this.titleOf())
      .titleMode(NavigationTitleMode.Full)
      .menus(this.Menu())
      .mode(NavigationMode.Auto)
      .backgroundColor(this.colors.bg)
      if (this.live().locked) {
        this.Locked()
      }
    }
  }
}
