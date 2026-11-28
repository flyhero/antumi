import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { Computer } from '../session/computers';
import { ago } from '../model/conversation';
import { say } from '../model/words';
import { sessionFor, statusText } from '../common/SessionPage';
import { Palette, Radius, Space } from '../common/Theme';

@Builder
export function ComputersBuilder(name: string, param: Object) {
  ComputersPage()
}

// Every computer this phone paired with: the one it is on, the others to switch to, and a way to
// pair another.
@Component
struct ComputersPage {
  @State version: number = 0;
  @State now: number = Date.now();
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  private pathStack: NavPathStack | null = null;

  aboutToAppear(): void {
    const session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    this.session = session;
    this.unsubscribe = session.subscribe(() => {
      this.version = session.version;
    });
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

  private pick(computer: Computer): void {
    const session = this.live();
    if (session.current !== computer.key || session.status !== 'online') session.connect(computer.key);
    if (this.pathStack !== null) this.pathStack.pop();
  }

  private subtitle(computer: Computer): ResourceStr {
    const session = this.live();
    if (session.current === computer.key) return statusText(session.status);
    if (computer.lastOnlineAt === null) return $r('app.string.never_online');
    return say('offline_since', ago(computer.lastOnlineAt, this.now));
  }

  build() {
    NavDestination() {
      Scroll() {
        Column({ space: Space.lg }) {
          Column() {
            ForEach(this.live().computers, (computer: Computer) => {
              Row({ space: Space.md }) {
                Column()
                  .width(8)
                  .height(8)
                  .borderRadius(4)
                  .backgroundColor(this.live().current === computer.key && this.live().status === 'online' ? Palette.success : Palette.sunken)
                  .accessibilityLevel('no')
                Column({ space: 2 }) {
                  Text(computer.name)
                    .fontSize(16)
                    .fontWeight(this.live().current === computer.key ? FontWeight.Medium : FontWeight.Normal)
                    .fontColor(Palette.text)
                  Text(this.subtitle(computer))
                    .fontSize(13)
                    .fontColor(Palette.textMuted)
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)
                Text(computer.access === 'operate' ? $r('app.string.access_operate') : $r('app.string.access_view'))
                  .fontSize(13)
                  .fontColor(Palette.text3)
              }
              .width('100%')
              .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
              .onClick(() => this.pick(computer))
            }, (computer: Computer) => `${computer.key}:${computer.name}:${this.live().current === computer.key}:${this.live().status}`)
          }
          .width('100%')
          .borderRadius(Radius.lg)
          .backgroundColor(Palette.surface)
          Button($r('app.string.pair_computer'))
            .backgroundColor(Palette.raised)
            .fontColor(Palette.text)
            .onClick(() => {
              if (this.pathStack !== null) this.pathStack.pushPathByName('pair', '');
            })
        }
        .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.xxl })
      }
      .align(Alignment.Top)
      .height('100%')
    }
    .title($r('app.string.computers'))
    .backgroundColor(Palette.bg)
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
    })
  }
}
