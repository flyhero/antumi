import { common } from '@kit.AbilityKit';
import { PALETTE_KEY, Radius, Space, Type, currentColors } from '../common/Theme';
import { dockIn } from '../common/Motion';
import { MemberFace, RingedAvatar, memberFace } from '../common/AgentFace';
import { sessionFor } from '../common/SessionPage';
import { Chip, TypeSize } from '../common/Ui';
import { ChatImage } from '../model/chat';
import { ComposerDraft, composerAction, composerShape, draftEmpty } from '../model/composer-state';
import { Discussion, DiscussionMember, discussionActionOpen } from '../model/discussion';
import { DiscussionControl, composerPlaceholder, discussionControls, mentionBlock } from '../model/discussion-controls';
import { EVERYONE, MentionQuery, mentionChoices, mentionQuery, mentionedMembers } from '../model/discussion-mentions';
import { memberStatusText } from '../model/discussion-progress';
import { PaletteColors } from '../model/palettes';
import { say } from '../model/words';
import { Session } from '../session/session';
import { confirmTap, tap } from '../platform/Haptics';
import { PictureStrip, RoundButton, SendButton, sendUpPhotos } from './ComposerParts';

// Speaking in a group chat, in the chat composer's shape (the Android app's
// discussion-composer.tsx): words and pictures, @ to have members answer now, and what else the
// user can do with the discussion as it stands.

export const DISCUSSION_INPUT = 'discussion-input';
// core's MAX_DISCUSSION_TEXT.
export const MAX_DISCUSSION_TEXT = 20000;

// One line of the @ menu; member is null for everyone.
interface MentionChoice {
  key: string;
  name: string;
  note: string;
  face: MemberFace | null;
}

@Component
export struct DiscussionComposer {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop version: number = 0;
  @Prop discussion: Discussion | null = null;
  // The posts are in and the computer is reached, so a message can go.
  @Prop ready: boolean = false;
  // A request is shown above, which the chips make room for.
  @Prop docked: boolean = false;
  @Link draft: string;
  @Link draftImages: ChatImage[];
  // Where the caret is, -1 while a range is selected.
  @Link caret: number;
  controller: TextAreaController = new TextAreaController();
  // Puts @name in place of what stands from start to end of the draft.
  onMention: (start: number, end: number, name: string) => void = () => {};
  onSent: () => void = () => {};
  @State focused: boolean = false;
  @State uploading: number = 0;
  // A control on its way to the computer.
  @State acting: boolean = false;
  private session: Session | null = null;

  private live(): Session {
    if (this.version < 0 || this.session === null) this.session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    return this.session;
  }

  private held(): ComposerDraft {
    return { text: this.draft, images: this.draftImages.length, files: 0, uploading: this.uploading > 0 };
  }

  private shape(): string {
    return composerShape(this.held(), this.focused);
  }

  private stops(): boolean {
    return this.discussion !== null && composerAction(this.held(), discussionActionOpen(this.discussion, 'stop')) === 'stop';
  }

  private blocked(): string {
    return this.discussion !== null ? mentionBlock(this.discussion, this.draft) : '';
  }

  private canSend(): boolean {
    return this.ready && !draftEmpty(this.held()) && this.uploading === 0 && this.blocked().length === 0;
  }

  private query(): MentionQuery | null {
    return this.focused ? mentionQuery(this.draft, Math.min(this.caret, this.draft.length)) : null;
  }

  private choices(): MentionChoice[] {
    const query = this.query();
    if (query === null || this.discussion === null) return [];
    const found = mentionChoices(this.discussion.members, query.query);
    const out: MentionChoice[] = found.everyone ? [{ key: 'everyone', name: EVERYONE, note: say('ask_everyone'), face: null }] : [];
    return out.concat(found.members.map((member: DiscussionMember): MentionChoice => ({
      key: member.id, name: member.name, note: member.status === 'idle' ? '' : memberStatusText(member, []), face: memberFace(member, this.live().agents)
    })));
  }

  private controls(): DiscussionControl[] {
    return this.docked || this.discussion === null ? [] : discussionControls(this.discussion);
  }

  private send(): void {
    if (!this.canSend() || this.discussion === null) return;
    const said = this.draft.trim();
    if (!this.live().discussions.post(this.discussion.id, said, this.draftImages, mentionedMembers(said, this.discussion.members))) return;
    confirmTap();
    this.draft = '';
    this.draftImages = [];
    this.caret = 0;
    this.onSent();
  }

  private async control(action: string): Promise<void> {
    if (this.acting || this.discussion === null) return;
    this.acting = true;
    await this.live().discussions.control(this.discussion.id, action);
    this.acting = false;
  }

  private addPhotos(): void {
    tap();
    sendUpPhotos(this.live(), this.draftImages.length, (change: number) => {
      this.uploading += change;
    }, (image: ChatImage) => {
      this.draftImages = this.draftImages.concat([image]);
    });
  }

  @Builder
  Plus() {
    RoundButton({ icon: $r('sys.symbol.plus'), label: say('add_image'), onTap: () => this.addPhotos() })
  }

  @Builder
  Send() {
    SendButton({
      stops: this.stops(), ready: this.canSend(), onSend: () => this.send(),
      onStop: () => {
        confirmTap();
        this.control('stop');
      }
    })
      .enabled(!this.acting)
  }

  @Builder
  Menu() {
    List() {
      ForEach(this.choices(), (choice: MentionChoice) => {
        ListItem() {
          Row({ space: Space.md }) {
            if (choice.face !== null) {
              RingedAvatar({ agent: choice.face.agent, faceId: choice.face.faceId, mascot: choice.face.mascot, color: choice.face.color, side: 30 })
            } else {
              Column() {
                SymbolGlyph($r('sys.symbol.person_2'))
                  .fontSize(15)
                  .fontColor([this.colors.textMuted])
              }
              .width(30)
              .height(30)
              .justifyContent(FlexAlign.Center)
              .borderRadius(15)
              .backgroundColor(this.colors.raised)
            }
            Column() {
              Text(choice.name)
                .fontSize(Type.rowTitle.size)
                .lineHeight(Type.rowTitle.line)
                .fontWeight(Type.rowTitle.weight)
                .fontColor(this.colors.text)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              if (choice.note.length > 0) {
                Text(choice.note)
                  .fontSize(Type.meta.size)
                  .lineHeight(Type.meta.line)
                  .fontColor(this.colors.text3)
                  .maxLines(1)
              }
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
          }
          .width('100%')
          .constraintSize({ minHeight: 44 })
          .padding({ left: Space.md, right: Space.md, top: 6, bottom: 6 })
          .accessibilityGroup(true)
          .stateStyles({ pressed: { .backgroundColor(this.colors.press) }, normal: { .backgroundColor(Color.Transparent) } })
          .onClick(() => {
            const query = this.query();
            if (query === null) return;
            tap();
            this.onMention(query.start, Math.min(this.caret, this.draft.length), choice.name);
          })
        }
      }, (choice: MentionChoice) => `${choice.key}:${choice.name}:${choice.note}`)
    }
    .width('100%')
    .constraintSize({ maxHeight: 220 })
    .scrollBar(BarState.Off)
    .borderRadius(Radius.group)
    .backgroundColor(this.colors.surface)
    .border({ width: 0.5, color: this.colors.border })
    .transition(dockIn())
  }

  @Builder
  Controls() {
    Scroll() {
      Row({ space: Space.sm }) {
        ForEach(this.controls(), (each: DiscussionControl) => {
          Chip({ value: each.label, onTap: () => {
            confirmTap();
            this.control(each.action);
          } })
            .enabled(!this.acting && this.ready)
            .opacity(this.acting || !this.ready ? 0.5 : 1)
        }, (each: DiscussionControl) => `${each.action}:${each.label}`)
      }
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .align(Alignment.Start)
    .width('100%')
  }

  build() {
    Column({ space: Space.sm }) {
      if (this.choices().length > 0) {
        this.Menu()
      } else if (this.controls().length > 0) {
        this.Controls()
      }
      Column({ space: this.shape() === 'pill' ? 0 : Space.sm }) {
        if (this.draftImages.length > 0 || this.uploading > 0) {
          PictureStrip({
            pictures: this.draftImages, uploading: this.uploading > 0, session: this.live(),
            onRemove: (id: string) => {
              this.draftImages = this.draftImages.filter((each: ChatImage) => each.id !== id);
            }
          })
        }
        Row({ space: Space.sm }) {
          if (this.shape() === 'pill') {
            this.Plus()
          }
          TextArea({ text: this.draft, placeholder: this.discussion !== null ? composerPlaceholder(this.discussion) : '', controller: this.controller })
            .id(DISCUSSION_INPUT)
            .fontSize(TypeSize.body)
            .fontColor(this.colors.text)
            .placeholderColor(this.colors.text3)
            .backgroundColor(Color.Transparent)
            .maxLength(MAX_DISCUSSION_TEXT)
            .padding({ left: this.shape() === 'pill' ? 0 : Space.xs, right: Space.xs, top: this.shape() === 'pill' ? Space.sm : 0, bottom: this.shape() === 'pill' ? Space.sm : 0 })
            .constraintSize({ minHeight: 28, maxHeight: this.shape() === 'pill' ? 120 : 150 })
            .layoutWeight(1)
            .onFocus(() => {
              this.focused = true;
            })
            .onBlur(() => {
              this.focused = false;
            })
            .onChange((value: string) => {
              // Typing at the end keeps the caret there, whether or not the keyboard reports it.
              const atEnd = this.caret >= this.draft.length;
              this.draft = value;
              if (atEnd) this.caret = value.length;
            })
            .onTextSelectionChange((start: number, end: number) => {
              this.caret = start === end ? end : -1;
            })
          if (this.shape() === 'pill') {
            this.Send()
          }
        }
        .width('100%')
        if (this.shape() === 'box') {
          Row({ space: Space.sm }) {
            this.Plus()
            Text(this.blocked())
              .fontSize(Type.meta.size)
              .lineHeight(Type.meta.line)
              .fontColor(this.colors.waiting)
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            this.Send()
          }
          .width('100%')
          .margin({ left: -6 })
        }
      }
      .width('100%')
      .constraintSize({ minHeight: this.shape() === 'pill' ? 48 : 0 })
      .justifyContent(FlexAlign.Center)
      .padding(this.shape() === 'pill' ? { left: 6, right: 6 } : { left: Space.md, right: Space.md, top: 10, bottom: Space.sm })
      .borderRadius(Radius.floating)
      .backgroundColor(this.colors.surface)
      .border({ width: 0.5, color: this.shape() === 'pill' ? this.colors.border : this.colors.borderStrong })
    }
    .width('100%')
  }
}
