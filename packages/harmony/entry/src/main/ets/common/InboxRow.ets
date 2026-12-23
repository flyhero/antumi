import { PALETTE_KEY, Radius, Space, Type, currentColors } from './Theme';
import { MOTION_KEY } from './Motion';
import { PaletteColors } from '../model/palettes';
import { say } from '../model/words';
import { RowDivider } from './ListGroup';
import { StatusGlyph, conversationStatusColor } from './StatusGlyph';
import { SmallButton } from './Ui';
import { tap } from '../platform/Haptics';

// A row of the conversation list, read in three lines as the Android app's conversation-row.tsx: the
// status mark, the title and its time (or the running turn's timer); the state word and a preview;
// whose it is. A plain approval adds what it runs and deny / allow under them. What it says is
// ConversationRow's and DiscussionRow's.

// Where a row's text starts: its padding and the status column.
export const ROW_STATUS_INSET = 12 + 24 + 4;

@Builder
function noMarks() {
}

@Component
export struct InboxRow {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @StorageProp(MOTION_KEY) @Watch('breathe') motion: boolean = true;
  // waiting, running, done, failed or idle
  @Prop @Watch('breathe') status: string = 'idle';
  @Prop first: boolean = false;
  // The turning ring moves only while the list is shown.
  @Prop ticking: boolean = true;
  @Prop title: string = '';
  // How long ago, or the timer of what runs (timing).
  @Prop time: string = '';
  @Prop timing: boolean = false;
  // The state word, in the status colour, and what follows it; '' for none.
  @Prop word: string = '';
  @Prop preview: string = '';
  @Prop previewLines: number = 1;
  // The third line after the marks: where it works, or who it waits for.
  @Prop context: string = '';
  // A link to what is not answered here, '' for none.
  @Prop openWord: string = '';
  // What a plain approval asks, answered in the row; '' for none.
  @Prop asks: string = '';
  @Prop asksCommand: boolean = false;
  // 'allow' or 'deny' while that answer is on its way, '' otherwise.
  @Prop busy: string = '';
  // Where the row may be archived or deleted: a long press opens its actions.
  @Prop holdable: boolean = false;
  onOpen: () => void = () => {};
  onHold: () => void = () => {};
  onAnswer: (decision: string) => void = () => {};
  // Whose it is: an agent's mark, or a group's members'.
  @BuilderParam marks: () => void = noMarks;
  // What waits on the user breathes in the list (DESIGN.md): a slow tint, still with motion off.
  @State private breath: number = 0;

  breathe(): void {
    if (this.status !== 'waiting' || !this.motion) {
      this.getUIContext().animateTo({ duration: 0 }, () => {
        this.breath = 0;
      });
      return;
    }
    this.breath = 0;
    this.getUIContext().animateTo({ duration: 2400, curve: Curve.EaseInOut, iterations: -1, playMode: PlayMode.Alternate }, () => {
      this.breath = 1;
    });
  }

  build() {
    Column() {
      RowDivider(this.first, ROW_STATUS_INSET, this.colors.border)
      Row({ space: 4 }) {
        Column() {
          StatusGlyph({ status: this.status, animate: this.ticking })
        }
        .width(24)
        .height(20)
        .justifyContent(FlexAlign.Center)
        Column({ space: 2 }) {
          Row({ space: Space.sm }) {
            Text(this.title)
              .fontSize(Type.rowTitle.size)
              .lineHeight(Type.rowTitle.line)
              .fontWeight(this.status === 'waiting' ? 600 : Type.rowTitle.weight)
              .fontColor(this.colors.text)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            Text(this.time)
              .fontSize(Type.meta.size)
              .lineHeight(Type.meta.line)
              .fontColor(this.timing ? this.colors.running : this.colors.text3)
          }
          .width('100%')
          if (this.word.length > 0 || this.preview.length > 0) {
            Text() {
              if (this.word.length > 0) {
                Span(this.word)
                  .fontWeight(600)
                  .fontColor(conversationStatusColor(this.colors, this.status))
              }
              if (this.word.length > 0 && this.preview.length > 0) {
                Span(' · ')
              }
              Span(this.preview)
            }
            .fontSize(Type.rowSub.size)
            .lineHeight(Type.rowSub.line)
            .fontColor(this.colors.textMuted)
            .maxLines(this.previewLines)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          }
          Row({ space: 6 }) {
            this.marks()
            Text(this.context)
              .fontSize(Type.meta.size)
              .lineHeight(Type.meta.line)
              .fontColor(this.colors.text3)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            if (this.openWord.length > 0) {
              Text(this.openWord)
                .fontSize(Type.rowSub.size)
                .fontWeight(600)
                .fontColor(this.colors.accent)
                .padding({ left: Space.sm })
                .onClick(() => {
                  tap();
                  this.onOpen();
                })
            }
          }
          .width('100%')
          if (this.asks.length > 0) {
            Row({ space: 6 }) {
              Text(this.asks)
                .fontSize(this.asksCommand ? 12 : Type.rowSub.size)
                .fontFamily(this.asksCommand ? 'monospace' : undefined)
                .fontColor(this.colors.text)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .height(32)
                .padding({ left: 10, right: 10 })
                .borderRadius(Radius.tile)
                .backgroundColor(this.colors.raised)
                .layoutWeight(1)
              SmallButton({ label: say('deny'), busy: this.busy === 'deny', disabled: this.busy.length > 0, onTap: () => this.onAnswer('deny') })
              SmallButton({ label: say('allow'), primary: true, busy: this.busy === 'allow', disabled: this.busy.length > 0, onTap: () => this.onAnswer('allow') })
            }
            .width('100%')
            .margin({ top: 6, bottom: 1 })
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
      .constraintSize({ minHeight: 52 })
      .padding({ left: 12, right: 14, top: 7, bottom: 7 })
    }
    .width('100%')
    // The waiting tint deepens and fades behind the row, its strength the breath's.
    .background(this.Breath(), { align: Alignment.Center })
    .stateStyles({ pressed: { .backgroundColor(this.colors.press) }, normal: { .backgroundColor(Color.Transparent) } })
    .accessibilityGroup(true)
    .accessibilityText([this.title, this.word, this.preview].filter((part: string) => part.length > 0).join(' · '))
    .onClick(() => {
      tap();
      this.onOpen();
    })
    // Bound always, acting only where the row has actions: a long press opens nothing otherwise.
    .gesture(LongPressGesture({ repeat: false }).onAction(() => {
      if (!this.holdable) return;
      tap();
      this.onHold();
    }))
    .onAppear(() => this.breathe())
  }

  @Builder
  Breath() {
    Column()
      .width('100%')
      .height('100%')
      .backgroundColor(this.colors.waitingSoft)
      .opacity(this.status === 'waiting' && this.motion ? this.breath : 0)
      .hitTestBehavior(HitTestMode.Transparent)
  }
}
