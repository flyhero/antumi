import { PALETTE_KEY, Radius, Space, Type, currentColors } from '../common/Theme';
import { MemberFace, RingedAvatar, memberFace } from '../common/AgentFace';
import { ListGroup, RowDivider } from '../common/ListGroup';
import { SectionLabel } from '../common/Ui';
import { SheetBody } from '../common/Sheet';
import { AgentProfile } from '../model/agents';
import { agentName, folderName } from '../model/conversation';
import { Discussion, DiscussionMember, DiscussionPost, memberLetter } from '../model/discussion';
import { StepMark, discussionSteps, memberSeat, memberStatusText, spokenMembers } from '../model/discussion-progress';
import { PaletteColors } from '../model/palettes';
import { effortName } from '../model/usage';
import { say } from '../model/words';
import { tap } from '../platform/Haptics';

// Who sits in a group chat, as the Android app's discussion-members.tsx: the strip under the title
// with what each is at, the line of steps a review or research goes through, and the sheet with
// everything about them.

const MEMBER_FACE = 36;

function memberColor(colors: PaletteColors, status: string): string {
  if (status === 'working') return colors.running;
  return status === 'awaiting' ? colors.waiting : colors.text3;
}

function ringOf(status: string): string {
  if (status === 'working') return 'running';
  return status === 'awaiting' ? 'waiting' : '';
}

@Component
export struct MemberStrip {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop discussion: Discussion | null = null;
  @Prop posts: DiscussionPost[] = [];
  @Prop agents: AgentProfile[] = [];
  // The rings turn only while the page is seen.
  @Prop shown: boolean = true;
  onPick: (member: DiscussionMember) => void = () => {};

  private members(): DiscussionMember[] {
    return this.discussion !== null ? this.discussion.members : [];
  }

  private spoken(): string[] {
    return this.discussion !== null ? spokenMembers(this.discussion, this.posts) : [];
  }

  private face(member: DiscussionMember): MemberFace {
    return memberFace(member, this.agents);
  }

  private memberKey(member: DiscussionMember): string {
    const face = this.face(member);
    return `${member.id}:${member.name}:${member.agent}:${face.faceId}:${face.mascot}:${face.color}`;
  }

  build() {
    Column() {
      Scroll() {
        Row({ space: Space.md }) {
          ForEach(this.members(), (member: DiscussionMember, index: number) => {
            StripMember({
              name: member.name, face: this.face(member), status: this.members()[index]?.status ?? member.status,
              word: memberStatusText(this.members()[index] ?? member, this.spoken()), shown: this.shown,
              onTap: () => this.onPick(member)
            })
          }, (member: DiscussionMember) => this.memberKey(member))
        }
        .padding({ left: Space.md, right: Space.md, top: Space.xs, bottom: Space.sm })
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .align(Alignment.Start)
      .width('100%')
      Divider()
        .color(this.colors.border)
        .strokeWidth(0.5)
    }
    .width('100%')
  }
}

@Component
struct StripMember {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop name: string = '';
  @Prop face: MemberFace = { agent: '', faceId: '', mascot: '', color: '' };
  @Prop status: string = 'idle';
  @Prop word: string = '';
  @Prop shown: boolean = true;
  onTap: () => void = () => {};

  build() {
    Row({ space: Space.xs }) {
      RingedAvatar({
        agent: this.face.agent, faceId: this.face.faceId, mascot: this.face.mascot, color: this.face.color, side: MEMBER_FACE,
        status: ringOf(this.status), animate: this.shown
      })
      // A long name gives way so its neighbours stay in sight; a status changing length moves none.
      Column() {
        Text(this.name)
          .fontSize(Type.rowSub.size)
          .lineHeight(Type.rowSub.line)
          .fontWeight(600)
          .fontColor(this.colors.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(this.word)
          .fontSize(Type.tabLabel.size)
          .lineHeight(Type.tabLabel.line)
          .fontWeight(Type.tabLabel.weight)
          .fontColor(memberColor(this.colors, this.status))
          .maxLines(1)
      }
      .alignItems(HorizontalAlign.Start)
      .constraintSize({ minWidth: 56, maxWidth: 104 })
    }
    .accessibilityGroup(true)
    .accessibilityText(`${this.name} · ${this.word}`)
    .stateStyles({ pressed: { .opacity(0.6) }, normal: { .opacity(1) } })
    .onClick(() => {
      tap();
      this.onTap();
    })
  }
}

// One line, the step under way kept in view as the steps before it add up.
@Component
export struct StepLine {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop discussion: Discussion | null = null;
  @Prop posts: DiscussionPost[] = [];
  private scroller: Scroller = new Scroller();

  private steps(): StepMark[] {
    return this.discussion !== null ? discussionSteps(this.discussion, this.posts) : [];
  }

  build() {
    Column() {
      if (this.steps().length > 0) {
        Scroll(this.scroller) {
          Row({ space: Space.xs }) {
            ForEach(this.steps(), (step: StepMark, index: number) => {
              Row({ space: Space.xs }) {
                if (index > 0) {
                  Divider()
                    .width(Space.md)
                    .color(this.colors.borderStrong)
                    .strokeWidth(1)
                    .margin({ left: Space.xs, right: Space.xs })
                }
                this.Glyph(step.state)
                Text(step.label)
                  .fontSize(Type.meta.size)
                  .lineHeight(Type.meta.line)
                  .fontWeight(step.state === 'current' ? 600 : 400)
                  .fontColor(step.state === 'current' ? this.colors.text : this.colors.textMuted)
                if (step.note.length > 0) {
                  Text(step.note)
                    .fontSize(Type.meta.size)
                    .lineHeight(Type.meta.line)
                    .fontColor(this.colors.text3)
                }
              }
            }, (step: StepMark, index: number) => `${index}:${step.key}:${step.label}:${step.note}:${step.state}`)
          }
          .padding({ left: Space.lg, right: Space.lg, top: Space.sm, bottom: Space.sm })
          .onAreaChange(() => {
            this.scroller.scrollEdge(Edge.End);
          })
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .align(Alignment.Start)
        .width('100%')
        Divider()
          .color(this.colors.border)
          .strokeWidth(0.5)
      }
    }
    .width('100%')
  }

  @Builder
  Glyph(state: string) {
    if (state === 'done') {
      SymbolGlyph($r('sys.symbol.checkmark'))
        .fontSize(13)
        .fontColor([this.colors.success])
    } else if (state === 'failed') {
      SymbolGlyph($r('sys.symbol.xmark'))
        .fontSize(13)
        .fontColor([this.colors.danger])
    } else if (state === 'current') {
      LoadingProgress()
        .width(14)
        .height(14)
        .color(this.colors.running)
    } else {
      Column()
        .width(10)
        .height(10)
        .borderRadius(5)
        .border({ width: 1.5, color: this.colors.text3 })
    }
  }
}

@Component
export struct MembersSheet {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop discussion: Discussion | null = null;
  @Prop posts: DiscussionPost[] = [];
  @Prop agents: AgentProfile[] = [];

  private members(): DiscussionMember[] {
    return this.discussion !== null ? this.discussion.members : [];
  }

  private paths(): string[] {
    return this.discussion !== null ? this.discussion.projectPaths : [];
  }

  private seat(member: DiscussionMember): string {
    return this.discussion !== null ? memberSeat(this.discussion, member.id) : '';
  }

  private word(member: DiscussionMember): string {
    return this.discussion !== null ? memberStatusText(member, spokenMembers(this.discussion, this.posts)) : '';
  }

  private details(member: DiscussionMember): string {
    const discussion = this.discussion;
    const letter = discussion !== null && discussion.anonymous ? memberLetter(discussion, member.id) : null;
    const parts: string[] = [agentName(member.agent)];
    if (member.model !== null) parts.push(member.model);
    if (member.effort !== null) parts.push(effortName(member.effort));
    if (letter !== null) parts.push(say('member_code', letter));
    return parts.join(' · ');
  }

  private face(member: DiscussionMember): MemberFace {
    return memberFace(member, this.agents);
  }

  @Builder
  MemberRow(member: DiscussionMember, index: number) {
    Column() {
      RowDivider(index === 0, 14 + MEMBER_FACE + Space.md, this.colors.border)
      Row({ space: Space.md }) {
        RingedAvatar({ agent: member.agent, faceId: this.face(member).faceId, mascot: this.face(member).mascot, color: this.face(member).color, side: MEMBER_FACE })
        Column({ space: 2 }) {
          Row({ space: Space.sm }) {
            Row({ space: Space.sm }) {
              Text(member.name)
                .fontSize(Type.rowTitle.size)
                .lineHeight(Type.rowTitle.line)
                .fontWeight(600)
                .fontColor(this.colors.text)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .flexShrink(1)
              if (this.seat(member).length > 0) {
                Text(this.seat(member))
                  .fontSize(Type.tabLabel.size)
                  .lineHeight(Type.tabLabel.line)
                  .fontWeight(Type.tabLabel.weight)
                  .fontColor(this.colors.textMuted)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .borderRadius(Radius.sm)
                  .backgroundColor(this.colors.raised)
                  .flexShrink(0)
              }
            }
            .layoutWeight(1)
            Text(this.word(member))
              .fontSize(Type.meta.size)
              .lineHeight(Type.meta.line)
              .fontColor(memberColor(this.colors, member.status))
          }
          .width('100%')
          Text(this.details(member))
            .fontSize(Type.rowSub.size)
            .lineHeight(Type.rowSub.line)
            .fontColor(this.colors.textMuted)
          if (member.role.length > 0) {
            Text(member.role)
              .fontSize(Type.rowSub.size)
              .lineHeight(Type.rowSub.line)
              .fontColor(this.colors.text)
              .copyOption(CopyOptions.LocalDevice)
          }
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
      }
      .alignItems(VerticalAlign.Top)
      .width('100%')
      .padding({ left: 14, right: 14, top: Space.md, bottom: Space.md })
    }
  }

  build() {
    SheetBody() {
      ListGroup() {
        ForEach(this.members(), (member: DiscussionMember, index: number) => {
          this.MemberRow(member, index)
        }, (member: DiscussionMember, index: number) => `${index}:${member.id}:${member.name}:${member.status}:${this.word(member)}:${this.details(member)}:${this.seat(member)}:${member.role}`)
      }
      if (this.paths().length > 0) {
        Column({ space: 6 }) {
          SectionLabel({ title: say('projects') })
          Flex({ wrap: FlexWrap.Wrap }) {
            ForEach(this.paths(), (path: string) => {
              Text(folderName(path))
                .fontSize(Type.rowSub.size)
                .fontColor(this.colors.text)
                .padding({ left: 10, right: 10, top: 5, bottom: 5 })
                .margin({ right: Space.sm, bottom: Space.sm })
                .borderRadius(Radius.pill)
                .backgroundColor(this.colors.surface)
            }, (path: string) => path)
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
      if (this.discussion !== null && this.discussion.anonymous) {
        Column({ space: 6 }) {
          SectionLabel({ title: say('anonymous_review') })
          Text(say('anonymous_review_hint'))
            .fontSize(Type.rowSub.size)
            .lineHeight(Type.rowSub.line)
            .fontColor(this.colors.textMuted)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
    }
  }
}
