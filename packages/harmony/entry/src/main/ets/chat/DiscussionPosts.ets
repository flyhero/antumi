import { LengthMetrics } from '@kit.ArkUI';
import { PALETTE_KEY, Radius, Space, Type, currentColors } from '../common/Theme';
import { MemberFace, RingedAvatar, memberFace } from '../common/AgentFace';
import { ChatImageView } from '../common/ChatImageView';
import { MarkdownView } from '../common/MarkdownView';
import { StatusGlyph } from '../common/StatusGlyph';
import { ChatImage } from '../model/chat';
import { clock } from '../model/chat-text';
import { Discussion, DiscussionPost, DiscussionTextFile } from '../model/discussion';
import { DiscussionDelivery, FailedPost, closingPost, failedPost } from '../model/discussion-blocks';
import { PostRow } from '../model/discussion-post-rows';
import { PaletteColors } from '../model/palettes';
import { say } from '../model/words';
import { Session } from '../session/session';
import { tap } from '../platform/Haptics';
import { UserMessage } from './UserMessage';
import { TextFileCard } from './TextFile';

// What is said in a group chat, one row each, as the Android app's discussion-posts.tsx. A row is
// built from what it is given once: the list builds it again when its version changes.

// Seven lines of a post, and the button under them.
const FOLD = 168;
const FOLD_BUTTON = 30;

@Component
export struct DiscussionRowView {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  row: PostRow | null = null;
  discussion: Discussion | null = null;
  session: Session | null = null;
  // Whether the posts are in as the computer has them now: only then is a message known not to be
  // there, to be sent again or taken back.
  @Prop settled: boolean = false;
  opened: boolean = false;
  onOpened: (id: string, open: boolean) => void = () => {};
  onRetry: (ref: string) => void = () => {};
  onPutBack: (ref: string) => void = () => {};

  private kind(): string {
    return this.row !== null ? this.row.block.kind : '';
  }

  private post(): DiscussionPost | null {
    return this.row !== null ? this.row.block.post : null;
  }

  private face(): MemberFace | null {
    const member = this.row !== null ? this.row.member : null;
    return member !== null ? memberFace(member, this.session !== null ? this.session.agents : null) : null;
  }

  build() {
    Column() {
      if (this.kind() === 'line') {
        Text(this.row!.block.text)
          .fontSize(Type.meta.size)
          .lineHeight(Type.meta.line)
          .fontColor(this.colors.text3)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ left: Space.lg, right: Space.lg, top: Space.xs, bottom: Space.xs })
      } else if (this.kind() === 'topic' && this.discussion !== null) {
        UserPost({
          text: this.discussion.topic, images: this.discussion.openingAttachments !== null ? this.discussion.openingAttachments.images : [],
          files: this.discussion.openingAttachments !== null ? this.discussion.openingAttachments.files : [],
          postId: this.discussion.openingAttachments !== null ? this.discussion.openingAttachments.postId : '', discussionId: this.discussion.id, session: this.session
        })
      } else if (this.kind() === 'user' && this.post() !== null) {
        UserPost({
          text: this.post()!.text, images: this.post()!.images, files: this.post()!.files, postId: this.post()!.id,
          discussionId: this.discussion !== null ? this.discussion.id : '', session: this.session
        })
      } else if (this.kind() === 'delivery' && this.row!.block.delivery !== null) {
        DeliveryPost({
          delivery: this.row!.block.delivery, settled: this.settled, session: this.session,
          onRetry: (ref: string) => this.onRetry(ref), onPutBack: (ref: string) => this.onPutBack(ref)
        })
      } else if (this.kind() === 'member' && this.post() !== null) {
        MemberPost({
          post: this.post()!, name: this.row!.name, face: this.face(), tag: this.row!.tag, left: this.row!.left, awaiting: this.row!.awaiting, title: this.row!.title,
          session: this.session, opened: this.opened, onOpened: (open: boolean) => this.onOpened(this.post()!.id, open)
        })
      }
    }
    .width('100%')
  }
}

@Component
struct UserPost {
  text: string = '';
  images: ChatImage[] = [];
  files: DiscussionTextFile[] = [];
  postId: string = '';
  discussionId: string = '';
  session: Session | null = null;

  build() {
    Column({ space: Space.xs }) {
      ForEach(this.files, (file: DiscussionTextFile) => {
        TextFileCard({ file: file, postId: this.postId, discussionId: this.discussionId, session: this.session })
      }, (file: DiscussionTextFile) => file.id)
      UserMessage({ text: this.text, images: this.images, session: this.session })
    }
    .alignItems(HorizontalAlign.End)
    .width('100%')
  }
}

// What the user has just said, until the computer's own post takes its place.
@Component
struct DeliveryPost {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  delivery: DiscussionDelivery | null = null;
  @Prop settled: boolean = false;
  session: Session | null = null;
  onRetry: (ref: string) => void = () => {};
  onPutBack: (ref: string) => void = () => {};

  private failed(): boolean {
    return this.delivery !== null && this.delivery.phase === 'failed';
  }

  private status(): string {
    if (this.delivery === null || !this.failed()) return say('message_sending');
    if (this.delivery.uncertain) return say('discussion_send_unsure');
    const error = this.delivery.error ?? '';
    return error.length > 0 ? `${say('message_not_sent')} · ${error}` : say('message_not_sent');
  }

  @Builder
  Link(label: string, action: () => void) {
    Text(label)
      .fontSize(Type.rowSub.size)
      .lineHeight(Type.rowSub.line)
      .fontWeight(600)
      .fontColor(this.colors.accent)
      .padding({ top: 6, bottom: 6, left: Space.xs, right: Space.xs })
      .onClick(() => {
        tap();
        action();
      })
  }

  build() {
    Column({ space: Space.xs }) {
      UserMessage({ text: this.delivery !== null ? this.delivery.text : '', images: this.delivery !== null ? this.delivery.images : [], session: this.session })
      Row({ space: Space.sm }) {
        if (!this.failed()) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.textMuted)
        }
        Text(this.status())
          .fontSize(Type.rowSub.size)
          .lineHeight(Type.rowSub.line)
          .fontColor(this.failed() ? this.colors.danger : this.colors.textMuted)
          .textAlign(TextAlign.End)
          .flexShrink(1)
      }
      if (this.failed() && this.settled) {
        Row({ space: Space.md }) {
          this.Link(say('put_back'), () => this.onPutBack(this.delivery!.ref))
          this.Link(say('retry'), () => this.onRetry(this.delivery!.ref))
        }
      }
    }
    .alignItems(HorizontalAlign.End)
    .width('100%')
  }
}

@Component
struct MemberPost {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  post: DiscussionPost | null = null;
  name: string = '';
  face: MemberFace | null = null;
  tag: string = '';
  left: boolean = false;
  awaiting: boolean = false;
  title: string = '';
  session: Session | null = null;
  opened: boolean = false;
  onOpened: (open: boolean) => void = () => {};

  private pending(): boolean {
    return this.post !== null && this.post.state === 'pending';
  }

  private closing(): boolean {
    return this.post !== null && closingPost(this.post);
  }

  private failure(): FailedPost | null {
    return this.post !== null && this.post.state === 'failed' ? failedPost(this.post.error) : null;
  }

  // pass or change, '' for a post that judges nothing.
  private verdict(): string {
    return this.post !== null && this.post.stage === 'review' && this.post.state === 'done' ? this.post.verdict ?? '' : '';
  }

  private text(): string {
    return this.post !== null ? this.post.text : '';
  }

  private pictures(): ChatImage[] {
    return this.post !== null ? this.post.images : [];
  }

  @Builder
  Tag(text: string, tone: string = '') {
    Text(text)
      .fontSize(Type.tabLabel.size)
      .lineHeight(Type.tabLabel.line)
      .fontWeight(Type.tabLabel.weight)
      .fontColor(tone === 'pass' ? this.colors.success : tone === 'change' ? this.colors.waiting : this.colors.textMuted)
      .maxLines(1)
      .textOverflow({ overflow: TextOverflow.Ellipsis })
      .constraintSize({ maxWidth: 140 })
      .padding({ left: 6, right: 6, top: 2, bottom: 2 })
      .borderRadius(Radius.sm)
      .backgroundColor(tone === 'pass' ? this.colors.successSoft : tone === 'change' ? this.colors.waitingSoft : this.colors.raised)
      .flexShrink(0)
  }

  @Builder
  Head() {
    Flex({ alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(6) } }) {
      if (this.face !== null) {
        RingedAvatar({ agent: this.face.agent, faceId: this.face.faceId, mascot: this.face.mascot, color: this.face.color, side: 26 })
          .flexShrink(0)
      }
      Text(this.name)
        .fontSize(Type.rowTitle.size)
        .lineHeight(Type.rowTitle.line)
        .fontWeight(600)
        .fontColor(this.colors.text)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .flexShrink(1)
      if (this.title.length > 0 || this.tag.length > 0) {
        this.Tag(this.title.length > 0 ? this.title : this.tag)
      }
      if (this.left) {
        this.Tag(say('former_member'))
      }
      if (this.post !== null && this.post.kind === 'reply') {
        this.Tag(say('answer_to_you'))
      }
      if (this.verdict().length > 0) {
        this.Tag(this.verdict() === 'pass' ? say('verdict_pass') : say('verdict_change'), this.verdict())
      }
      if (this.pending()) {
        if (!this.awaiting) {
          StatusGlyph({ status: 'running' })
            .flexShrink(0)
        }
        Text(this.awaiting ? say('awaiting_below') : say('speaking'))
          .fontSize(Type.rowSub.size)
          .lineHeight(Type.rowSub.line)
          .fontColor(this.awaiting ? this.colors.waiting : this.colors.running)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .flexShrink(1)
      } else {
        Blank()
        Text(clock(this.post !== null ? this.post.createdAt : 0, Date.now()))
          .fontSize(Type.meta.size)
          .lineHeight(Type.meta.line)
          .fontColor(this.colors.text3)
          .flexShrink(0)
      }
    }
    .width('100%')
    .constraintSize({ minHeight: 26 })
  }

  @Builder
  Pictures() {
    if (this.pictures().length > 0) {
      Flex({ wrap: FlexWrap.Wrap }) {
        ForEach(this.pictures(), (picture: ChatImage) => {
          ChatImageView({ picture: picture, longSide: 160, session: this.session })
            .margin({ right: Space.xs, bottom: Space.xs })
        }, (picture: ChatImage) => picture.id)
      }
      .width('100%')
    }
  }

  build() {
    if (this.closing()) {
      Column({ space: Space.sm }) {
        this.Head()
        MarkdownView({ text: this.text() })
        this.Pictures()
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .borderRadius(Radius.group)
      .backgroundColor(this.colors.surface)
      .border({ width: 0.5, color: this.colors.border })
    } else {
      Column({ space: Space.sm }) {
        this.Head()
        if (!this.pending()) {
          if (this.failure() !== null) {
            Text(say('post_failed', this.failure()!.reason))
              .fontSize(Type.rowSub.size + 1)
              .lineHeight(Type.rowTitle.line)
              .fontColor(this.colors.danger)
            if (this.failure()!.detail.length > 0) {
              Text(this.failure()!.detail)
                .fontSize(Type.rowSub.size)
                .lineHeight(Type.rowSub.line)
                .fontColor(this.colors.textMuted)
                .maxLines(6)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .copyOption(CopyOptions.LocalDevice)
            }
          }
          if (this.text().length > 0) {
            FoldedText({ text: this.text(), open: this.opened, onOpened: (open: boolean) => this.onOpened(open) })
          }
          this.Pictures()
        }
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
    }
  }
}

// A long post cut to its first lines until opened. Clipped from the first frame, to as much as the
// cut and its button take together, so finding out that it is long moves nothing.
@Component
struct FoldedText {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  text: string = '';
  @State open: boolean = false;
  @State private tall: number = 0;
  onOpened: (open: boolean) => void = () => {};

  // One already opened is known to be long before it is measured again.
  private long(): boolean {
    return this.open || this.tall > FOLD + FOLD_BUTTON;
  }

  build() {
    Column() {
      // A scroll the user cannot move: only in one is the text measured at its full height.
      Scroll() {
        Column() {
          MarkdownView({ text: this.text })
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .onAreaChange((_: Area, area: Area) => {
          this.tall = Number(area.height);
        })
      }
      .width('100%')
      .align(Alignment.TopStart)
      .scrollBar(BarState.Off)
      .enableScrollInteraction(false)
      .edgeEffect(EdgeEffect.None)
      .constraintSize({ maxHeight: this.open ? Number.MAX_SAFE_INTEGER : this.long() ? FOLD : FOLD + FOLD_BUTTON })
      .fadingEdge(this.long() && !this.open, { fadingEdgeLength: LengthMetrics.vp(48) })
      if (this.long()) {
        Text(this.open ? say('fold_text') : say('show_full_text'))
          .fontSize(Type.rowSub.size)
          .fontWeight(600)
          .fontColor(this.colors.accent)
          .height(FOLD_BUTTON)
          .padding({ right: Space.md })
          .onClick(() => {
            tap();
            this.open = !this.open;
            this.onOpened(this.open);
          })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
