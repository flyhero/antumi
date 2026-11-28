import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { Conversation, ago, conversationAsking, conversationCrashed, conversationWaiting, conversationWorking, isCommandRequest, listed,
  relativePath, where } from '../model/conversation';
import { OFFLINE_HINT, REVOKED_HINT, sessionFor, statusText } from '../common/SessionPage';
import { Palette, Radius, Space } from '../common/Theme';

class ChatParams {
  id: string = '';
}

interface Groups {
  waiting: Conversation[];
  running: Conversation[];
  recent: Conversation[];
}

// The computer's conversations: what waits on the user first, with a plain approval answered right
// here, then what runs, then the rest. Pairs a computer when there is none.
@Entry
@Component
struct Index {
  @State version: number = 0;
  @State now: number = Date.now();
  @State busy: string = '';
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  private clockTimer: number = -1;

  aboutToAppear(): void {
    const session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    this.session = session;
    this.unsubscribe = session.subscribe(() => {
      this.version = session.version;
    });
    this.version = session.version;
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
    const session = this.live();
    const shown: Conversation[] = [];
    session.conversations.forEach((conversation: Conversation) => {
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

  private open(conversation: Conversation): void {
    const params: ChatParams = { id: conversation.id };
    this.getUIContext().getRouter().pushUrl({ url: 'pages/Chat', params: params });
  }

  private async answer(conversation: Conversation, decision: string): Promise<void> {
    const session = this.live();
    const request = conversation.request;
    if (session === null || request === null) return;
    this.busy = `${conversation.id}:${decision}`;
    await session.respond(conversation.id, request.requestId, decision, null, null, null);
    this.busy = '';
  }

  private quickAnswer(conversation: Conversation): boolean {
    const session = this.live();
    const request = conversation.request;
    if (session === null || request === null || !session.canOperate()) return false;
    return request.kind === 'approval' && request.decisions.indexOf('allow') >= 0 && request.tool !== null && !/ExitPlanMode|plan/i.test(request.tool);
  }

  @Builder
  Header() {
    Column({ space: Space.xs }) {
      Row() {
        Text(this.live().computer() !== null ? this.live().computer()!.name : 'Antumi')
          .fontSize(28)
          .fontWeight(FontWeight.Bold)
          .fontColor(Palette.text)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        SymbolGlyph($r('sys.symbol.arrow_clockwise'))
          .fontSize(20)
          .fontColor([Palette.text])
          .padding(Space.sm)
          .onClick(() => {
            const session = this.live();
            const current = session.current;
            if (session.status === 'online') session.refresh();
            else if (current !== null) session.connect(current);
          })
        SymbolGlyph($r('sys.symbol.plus'))
          .fontSize(20)
          .fontColor([Palette.text])
          .padding(Space.sm)
          .onClick(() => this.getUIContext().getRouter().pushUrl({ url: 'pages/Pair' }))
      }
      .width('100%')
      Text(statusText(this.live().status))
        .fontSize(13)
        .fontColor(this.live().status === 'online' ? Palette.success : Palette.textMuted)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding({ top: Space.md, bottom: Space.md })
  }

  @Builder
  Waiting(conversation: Conversation) {
    Column({ space: Space.md }) {
      Row() {
        Column({ space: 2 }) {
          Text(conversation.title.length > 0 ? conversation.title : '未命名会话')
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor(Palette.text)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(`${where(conversation)} · ${ago(conversation.updatedAt, this.now)}`)
            .fontSize(13)
            .fontColor(Palette.textMuted)
            .maxLines(1)
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
      }
      Column({ space: 2 }) {
        Text(conversation.request !== null && conversation.request.kind === 'question' ? '在问你' : '等你确认')
          .fontSize(13)
          .fontWeight(FontWeight.Bold)
          .fontColor(Palette.waiting)
        Text(conversation.request !== null ? relativePath(conversation.request.title, conversation.projectPaths) : '等你')
          .fontSize(isCommandRequest(conversation.request !== null ? conversation.request.tool : null) ? 13 : 14)
          .fontFamily(isCommandRequest(conversation.request !== null ? conversation.request.tool : null) ? 'monospace' : undefined)
          .fontColor(Palette.text)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      .padding(Space.md)
      .borderRadius(Radius.md)
      .backgroundColor(Palette.waitingSoft)
      if (this.quickAnswer(conversation)) {
        Row({ space: Space.sm }) {
          Button(this.busy === `${conversation.id}:deny` ? '…' : '拒绝')
            .layoutWeight(1)
            .backgroundColor(Palette.raised)
            .fontColor(Palette.text)
            .enabled(this.busy.length === 0)
            .onClick(() => {
              this.answer(conversation, 'deny');
            })
          Button(this.busy === `${conversation.id}:allow` ? '…' : '允许')
            .layoutWeight(1)
            .backgroundColor(Palette.accent)
            .fontColor(Palette.accentText)
            .enabled(this.busy.length === 0)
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
    .backgroundColor(Palette.surface)
    .border({ width: 1, color: Palette.border })
    .onClick(() => this.open(conversation))
  }

  @Builder
  Line(conversation: Conversation, running: boolean) {
    Row({ space: Space.md }) {
      Column()
        .width(8)
        .height(8)
        .borderRadius(4)
        .backgroundColor(running ? Palette.running : conversationCrashed(conversation) ? Palette.danger : Palette.sunken)
      Column({ space: 2 }) {
        Text(conversation.title.length > 0 ? conversation.title : '未命名会话')
          .fontSize(16)
          .fontColor(Palette.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(running && conversation.doing !== null ? conversation.doing : where(conversation))
          .fontSize(13)
          .fontColor(running ? Palette.running : Palette.textMuted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      if (!running) {
        Text(ago(conversation.updatedAt, this.now))
          .fontSize(13)
          .fontColor(Palette.text3)
      }
    }
    .width('100%')
    .padding({ top: Space.md, bottom: Space.md, left: Space.lg, right: Space.lg })
    .onClick(() => this.open(conversation))
  }

  @Builder
  Section(title: string, conversations: Conversation[], running: boolean) {
    Column() {
      Text(title)
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Palette.textMuted)
        .padding({ left: Space.xs, bottom: Space.sm })
        .width('100%')
      Column() {
        ForEach(conversations, (conversation: Conversation) => {
          this.Line(conversation, running)
        }, (conversation: Conversation) => `${conversation.id}:${conversation.updatedAt}:${conversation.turn}:${this.now}`)
      }
      .width('100%')
      .borderRadius(Radius.lg)
      .backgroundColor(Palette.surface)
    }
    .width('100%')
  }

  @Builder
  Empty() {
    Column({ space: Space.lg }) {
      Text('还没有配对的电脑')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(Palette.text)
      Text('在电脑上打开 Antumi 的 设置 → 手机 → 添加手机，离开电脑也能跟进会话、回答确认。')
        .fontSize(14)
        .lineHeight(20)
        .fontColor(Palette.textMuted)
        .textAlign(TextAlign.Center)
      Button('配对电脑')
        .backgroundColor(Palette.accent)
        .fontColor(Palette.accentText)
        .onClick(() => this.getUIContext().getRouter().pushUrl({ url: 'pages/Pair' }))
    }
    .width('100%')
    .padding({ top: 120, left: Space.xl, right: Space.xl })
  }

  build() {
    Column() {
      if (this.live().computers.length === 0) {
        this.Empty()
      } else {
        Scroll() {
          Column({ space: Space.xl }) {
            this.Header()
            if (this.live().status === 'offline') {
              Text(OFFLINE_HINT)
                .fontSize(13)
                .lineHeight(18)
                .fontColor(Palette.textMuted)
                .padding(Space.md)
                .borderRadius(Radius.md)
                .backgroundColor(Palette.raised)
            }
            if (this.live().status === 'revoked') {
              Text(REVOKED_HINT)
                .fontSize(13)
                .fontColor(Palette.danger)
                .padding(Space.md)
                .borderRadius(Radius.md)
                .backgroundColor(Palette.dangerSoft)
            }
            if (this.live().notice !== null) {
              Text(this.live().notice)
                .fontSize(13)
                .fontColor(Palette.danger)
                .onClick(() => this.live().dismissNotice())
            }
            if (this.groups().waiting.length > 0) {
              Column({ space: Space.sm }) {
                Text(`等你 · ${this.groups().waiting.length}`)
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(Palette.waiting)
                  .width('100%')
                ForEach(this.groups().waiting, (conversation: Conversation) => {
                  this.Waiting(conversation)
                }, (conversation: Conversation) => `${conversation.id}:${conversation.updatedAt}:${this.busy}`)
              }
            }
            if (this.groups().running.length > 0) {
              this.Section('在跑', this.groups().running, true)
            }
            if (this.groups().recent.length > 0) {
              this.Section('最近', this.groups().recent, false)
            }
            if (this.live().status === 'online' && this.live().conversations.size === 0) {
              Text('没有会话。')
                .fontSize(14)
                .fontColor(Palette.textMuted)
            }
          }
          .padding({ left: Space.lg, right: Space.lg, bottom: Space.xxl })
        }
        .scrollBar(BarState.Off)
        .height('100%')
        .align(Alignment.Top)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Palette.bg)
  }
}
