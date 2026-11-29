import { common } from '@kit.AbilityKit';
import { Session } from '../session/session';
import { TASK_STATUSES, Task, taskWhere } from '../model/task';
import { ago } from '../model/conversation';
import { say } from '../model/words';
import { sessionFor } from '../common/SessionPage';
import { PALETTE_KEY, Radius, Space, currentColors } from '../common/Theme';
import { PaletteColors } from '../model/palettes';
import { tap } from '../platform/Haptics';

@Builder
export function TasksBuilder(name: string, param: Object) {
  TasksPage()
}

export function statusName(status: string): string {
  return say(`task_status_${status}`);
}

export function statusColor(status: string, colors: PaletteColors): string {
  if (status === 'running') return colors.running;
  if (status === 'review') return colors.waiting;
  if (status === 'done') return colors.success;
  return colors.textMuted;
}

// The task board, grouped by status; each task opens its page, where a phone that operates starts
// or closes it.
@Component
struct TasksPage {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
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

  private statuses(): string[] {
    return TASK_STATUSES.filter((status: string) => this.inStatus(status).length > 0);
  }

  private inStatus(status: string): Task[] {
    const out: Task[] = [];
    this.live().tasks.forEach((task: Task) => {
      if (task.status === status) out.push(task);
    });
    return out.sort((a: Task, b: Task) => b.updatedAt - a.updatedAt);
  }

  private operates(): boolean {
    return this.live().status === 'online' && this.live().canOperate();
  }

  @Builder
  NewButton() {
    if (this.operates()) {
      Button({ type: ButtonType.Circle }) {
        SymbolGlyph($r('sys.symbol.plus'))
          .fontSize(20)
          .fontColor([this.colors.text])
      }
      .width(40)
      .height(40)
      .backgroundColor(this.colors.raised)
      .accessibilityText($r('app.string.new_task'))
      .onClick(() => {
        tap();
        if (this.pathStack !== null) this.pathStack.pushPathByName('newTask', '');
      })
    }
  }

  build() {
    NavDestination() {
      if (this.statuses().length === 0) {
        Text($r('app.string.no_tasks'))
          .fontSize(15)
          .fontColor(this.colors.textMuted)
          .padding(Space.xl)
      } else {
        Scroll() {
          Column({ space: Space.xl }) {
            ForEach(this.statuses(), (status: string) => {
              Column({ space: Space.sm }) {
                Text(`${statusName(status)} · ${this.inStatus(status).length}`)
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(statusColor(status, this.colors))
                  .padding({ left: Space.xs })
                Column() {
                  ForEach(this.inStatus(status), (task: Task) => {
                    Row({ space: Space.md }) {
                      Column()
                        .width(8)
                        .height(8)
                        .borderRadius(4)
                        .backgroundColor(statusColor(task.status, this.colors))
                        .accessibilityLevel('no')
                      Column({ space: 2 }) {
                        Text(task.title)
                          .fontSize(16)
                          .fontColor(this.colors.text)
                          .maxLines(2)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                        if (taskWhere(task).length > 0) {
                          Text(taskWhere(task))
                            .fontSize(13)
                            .fontColor(this.colors.textMuted)
                            .maxLines(1)
                            .textOverflow({ overflow: TextOverflow.Ellipsis })
                        }
                      }
                      .alignItems(HorizontalAlign.Start)
                      .layoutWeight(1)
                      Text(ago(task.updatedAt, this.now))
                        .fontSize(13)
                        .fontColor(this.colors.text3)
                    }
                    .width('100%')
                    .padding({ left: Space.lg, right: Space.lg, top: Space.md, bottom: Space.md })
                    .onClick(() => {
                      tap();
                      if (this.pathStack !== null) this.pathStack.pushPathByName('task', task.id);
                    })
                  }, (task: Task) => `${task.id}:${task.updatedAt}:${task.status}:${task.title}:${this.now}`)
                }
                .width('100%')
                .borderRadius(Radius.lg)
                .backgroundColor(this.colors.surface)
              }
              .alignItems(HorizontalAlign.Start)
            }, (status: string) => `${status}:${this.version}`)
          }
          .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.xxl })
        }
        .align(Alignment.Top)
        .height('100%')
      }
    }
    .title($r('app.string.tasks'))
    .menus(this.NewButton())
    .backgroundColor(this.colors.bg)
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
    })
  }
}
