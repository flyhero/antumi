import { common } from '@kit.AbilityKit';
import { LengthMetrics } from '@kit.ArkUI';
import { Session } from '../session/session';
import { ChatImage, ChatItem, approvalTool, openRequest } from '../model/chat';
import { Discussion, DiscussionMember, DiscussionPost } from '../model/discussion';
import { DiscussionDelivery } from '../model/discussion-blocks';
import { PostRow, postRows } from '../model/discussion-post-rows';
import { discussionProgress, formatName, waitingMembers } from '../model/discussion-progress';
import { Conversation } from '../model/conversation';
import { AgentProfile } from '../model/agents';
import { Placed, placePick } from '../model/mentions';
import { withAlpha } from '../model/backdrops';
import { PaletteColors } from '../model/palettes';
import { say } from '../model/words';
import { RowSource } from '../common/RowSource';
import { sessionFor } from '../common/SessionPage';
import { barGlass } from '../common/Glass';
import { sheetOptions } from '../common/Sheet';
import { PALETTE_KEY, Radius, Space, Type, currentColors } from '../common/Theme';
import { ActionButton, Chip, IconButton, NoticeToast } from '../common/Ui';
import { LOCKED_KEY } from '../platform/AppLock';
import { KEYBOARD_KEY } from '../platform/Keyboard';
import { ChatTitle } from '../chat/ChatTitle';
import { MAX_IMAGES } from '../chat/ComposerParts';
import { DISCUSSION_INPUT, DiscussionComposer, MAX_DISCUSSION_TEXT } from '../chat/DiscussionComposer';
import { MemberStrip, MembersSheet, StepLine } from '../chat/DiscussionMembers';
import { DiscussionRowView } from '../chat/DiscussionPosts';
import { ApprovalCard, QuestionCard } from '../chat/RequestCards';

const TITLE_BAR_HEIGHT = 56;

@Builder
export function DiscussionBuilder(name: string, param: Object) {
  DiscussionPage({ discussionId: typeof param === 'string' ? param : '' })
}

// One group chat, as the Android app's DiscussionScreen: its members over what they said, newest at
// the bottom, then the dock floating over the list as a chat's does: what a member asks the user,
// and the composer while this phone may operate.
@Component
struct DiscussionPage {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @StorageProp(LOCKED_KEY) locked: boolean = false;
  @StorageProp(KEYBOARD_KEY) keyboard: number = 0;
  @State version: number = 0;
  @State draft: string = '';
  @State draftImages: ChatImage[] = [];
  // Where the caret is in the draft, -1 while a range is selected.
  @State caret: number = 0;
  @State dockHeight: number = 0;
  // What is left under the members for the posts and the dock over them.
  @State regionHeight: number = 0;
  // False while the page slides in, as a chat's: building the posts would stop the slide.
  @State ready: boolean = false;
  // Whether the page is the one on top.
  @State shown: boolean = true;
  @State membersOpen: boolean = false;
  // The waiting member whose request is shown, '' for the first.
  @State picked: string = '';
  discussionId: string = '';
  private readyTimer: number = -1;
  private source: RowSource<PostRow> = new RowSource<PostRow>();
  private inputController: TextAreaController = new TextAreaController();
  private scroller: Scroller = new Scroller();
  private pathStack: NavPathStack | null = null;
  private session: Session | null = null;
  private unsubscribe: (() => void) | null = null;
  // What the rows were last built of.
  private builtOf: Discussion | null = null;
  private builtPosts: DiscussionPost[] | null = null;
  private builtSent: DiscussionDelivery[] = [];
  private builtWaiting: string = '';
  // Posts the user opened, kept here as a row scrolled far away is let go.
  private opened: Set<string> = new Set<string>();
  // The waiting member's chat being followed, '' for none.
  private watching: string = '';
  // It was here once: missing after that, it was deleted.
  private seen: boolean = false;
  private left: boolean = false;

  aboutToAppear(): void {
    const session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    this.session = session;
    this.unsubscribe = session.subscribe(() => this.follow());
    session.discussions.open(this.discussionId);
    this.follow();
    this.readyTimer = setTimeout(() => this.openRows(), 900);
  }

  aboutToDisappear(): void {
    if (this.readyTimer >= 0) clearTimeout(this.readyTimer);
    if (this.unsubscribe !== null) this.unsubscribe();
    this.live().discussions.leave(this.discussionId);
    if (this.watching.length > 0) this.live().unwatch(this.watching);
  }

  // Read through the change counter, so whatever shows the session redraws when it changes.
  private live(): Session {
    if (this.version < 0 || this.session === null) {
      this.session = sessionFor(this.getUIContext().getHostContext() as common.UIAbilityContext);
    }
    return this.session;
  }

  private follow(): void {
    this.version = this.live().version;
    if (this.discussion() !== null) this.seen = true;
    this.followRequest();
    this.setRows();
    this.leaveDeleted();
  }

  private discussion(): Discussion | null {
    return this.live().discussions.groups.get(this.discussionId) ?? null;
  }

  // null until they are read.
  private posts(): DiscussionPost[] | null {
    return this.live().discussions.posts.get(this.discussionId) ?? null;
  }

  private agents(): AgentProfile[] {
    return this.live().agents ?? [];
  }

  private online(): boolean {
    return this.live().status === 'online';
  }

  // Deleted while it was open: the page leaves, and says why.
  private leaveDeleted(): void {
    if (this.left || !this.shown || !this.seen || !this.online() || !this.live().discussions.listed || this.discussion() !== null || this.pathStack === null) return;
    this.left = true;
    this.live().tell(say('discussion_deleted'));
    this.pathStack.pop();
  }

  private waiting(): DiscussionMember[] {
    const discussion = this.discussion();
    return discussion !== null ? waitingMembers(discussion, this.live().conversations) : [];
  }

  // The one whose request is shown: it stays when a member seated before it starts to wait as well.
  private asking(): DiscussionMember | null {
    const waiting = this.waiting();
    if (waiting.length === 0 || !this.online()) return null;
    return waiting.find((member: DiscussionMember) => member.id === this.picked) ?? waiting[0];
  }

  // Only the chat of the member shown is followed, and only while it waits.
  private followRequest(): void {
    const asking = this.asking();
    const id = asking !== null ? asking.conversationId : '';
    this.picked = asking !== null ? asking.id : '';
    if (id === this.watching) return;
    if (this.watching.length > 0) this.live().unwatch(this.watching);
    this.watching = id;
    if (id.length > 0) this.live().watch(id);
  }

  private pickAsking(member: DiscussionMember): void {
    this.picked = member.id;
    this.followRequest();
  }

  private items(): ChatItem[] {
    const asking = this.asking();
    return asking !== null ? this.live().chatItems(asking.conversationId) : [];
  }

  private request(): ChatItem | null {
    return openRequest(this.items());
  }

  private requestId(): string {
    const request = this.request();
    if (request === null) return '';
    if (request.approval !== null) return request.approval.requestId;
    return request.question !== null ? request.question.requestId : '';
  }

  private requestCommand(): string {
    const request = this.request();
    const tool = request !== null ? approvalTool(this.items(), request) : null;
    return tool !== null && tool.input !== null ? tool.input : '';
  }

  private roots(): string[] {
    const asking = this.asking();
    const conversation: Conversation | undefined = asking !== null ? this.live().conversations.get(asking.conversationId) : undefined;
    if (conversation !== undefined) return conversation.projectPaths;
    const discussion = this.discussion();
    return discussion !== null ? discussion.projectPaths : [];
  }

  private archived(): boolean {
    const discussion = this.discussion();
    return discussion !== null && discussion.archivedAt !== null;
  }

  private speaks(): boolean {
    return this.live().canOperate() && !this.archived();
  }

  // In the composer's place, why nothing can be said; '' where a request above says it already.
  private closed(): string {
    if (this.archived()) return say('discussion_archived');
    return this.live().access() === 'view' && this.asking() === null ? say('view_only') : '';
  }

  // The rows as they are now, told to the list only when what they are made of changed.
  private setRows(): void {
    const discussion = this.discussion();
    if (!this.ready || discussion === null) return;
    const posts = this.posts();
    const sent = this.live().discussions.deliveriesOf(this.discussionId);
    const waiting = this.waiting().map((member: DiscussionMember) => member.id);
    if (discussion === this.builtOf && posts === this.builtPosts && waiting.join() === this.builtWaiting &&
      sent.length === this.builtSent.length && sent.every((each: DiscussionDelivery, index: number) => each === this.builtSent[index])) {
      return;
    }
    const first = this.builtOf === null;
    // Read above, a new post leaves the page where it is; at the newest, the list follows.
    const follows = first || this.scroller.isAtEnd();
    this.builtOf = discussion;
    this.builtPosts = posts;
    this.builtSent = sent;
    this.builtWaiting = waiting.join();
    this.source.set(postRows(discussion, posts ?? [], sent, waiting));
    if (follows) this.toNewest();
  }

  private toNewest(): void {
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 0);
  }

  private openRows(): void {
    if (this.ready) return;
    if (this.readyTimer >= 0) clearTimeout(this.readyTimer);
    this.readyTimer = -1;
    this.ready = true;
    this.setRows();
  }

  private setOpened(id: string, open: boolean): void {
    if (open) this.opened.add(id);
    else this.opened.delete(id);
    this.holdInPlace(id);
  }

  // A list read to its end keeps its end as a post grows, which would show the last of it: the post
  // stays where its first lines were instead, or comes back into sight as it folds.
  private holdInPlace(id: string): void {
    const index = this.source.indexOf(id);
    if (index < 0) return;
    const top = Math.max(0, this.scroller.getItemRect(index).y);
    setTimeout(() => {
      const moved = this.scroller.getItemRect(index);
      if (moved.height > 0) this.scroller.scrollBy(0, moved.y - top);
      else this.scroller.scrollToIndex(index);
    }, 32);
  }

  private dismissKeyboard(): void {
    this.inputController.stopEditing();
    try {
      this.getUIContext().getFocusController().clearFocus();
    } catch (error) {
      console.info(`[antumi] focus not cleared: ${JSON.stringify(error)}`);
    }
  }

  // @name in the draft, in place of what stands from start to end, the caret after it.
  private mention(start: number, end: number, name: string): void {
    const placed: Placed = placePick(this.draft, { leadingSlash: false, kind: 'mention', start: start, end: end, query: '' }, `@${name}`);
    this.draft = placed.text;
    this.caret = placed.caret;
    setTimeout(() => {
      try {
        this.getUIContext().getFocusController().requestFocus(DISCUSSION_INPUT);
      } catch (error) {
        console.info(`[antumi] input not focused: ${JSON.stringify(error)}`);
      }
      this.inputController.caretPosition(placed.caret);
    }, 0);
  }

  private pickMember(member: DiscussionMember): void {
    if (!this.speaks()) {
      this.membersOpen = true;
      return;
    }
    const at = this.caret >= 0 ? Math.min(this.caret, this.draft.length) : this.draft.length;
    this.mention(at, at, member.name);
  }

  // Back into the composer, after what is written there meanwhile.
  private putBack(ref: string): void {
    const discussions = this.live().discussions;
    const delivery = discussions.deliveriesOf(this.discussionId).find((each: DiscussionDelivery) => each.ref === ref);
    if (delivery === undefined) return;
    const held = new Set<string>(this.draftImages.map((image: ChatImage) => image.id));
    const images = this.draftImages.concat(delivery.images.filter((image: ChatImage) => !held.has(image.id)));
    if (images.length > MAX_IMAGES) {
      this.live().tell(say('restore_images_full', MAX_IMAGES));
      return;
    }
    const text = [this.draft, delivery.text].filter((part: string) => part.length > 0).join('\n');
    if (text.length > MAX_DISCUSSION_TEXT) {
      this.live().tell(say('discussion_text_limit', MAX_DISCUSSION_TEXT));
      return;
    }
    if (discussions.takeBack(this.discussionId, ref) === null) return;
    this.draft = text;
    this.draftImages = images;
    this.caret = text.length;
  }

  // Why there is no group to show: not reached yet, or not there.
  private missing(): string {
    const session = this.live();
    if (session.status === 'connecting' || (session.status === 'online' && session.discussionsSupported() && !session.discussions.listed)) return say('status_connecting');
    return session.status === 'online' ? say('discussion_gone') : say('offline');
  }

  @Builder
  TitleBar() {
    ChatTitle({
      title: this.discussion() !== null && this.discussion()!.title.length > 0 ? this.discussion()!.title : this.discussion() !== null ? say('untitled') : say('group_chat'),
      place: this.discussion() !== null ? `${formatName(this.discussion()!.format)} · ${discussionProgress(this.discussion()!)}` : ''
    })
  }

  @Builder
  TitleActions() {
    Row() {
      if (this.discussion() !== null) {
        IconButton({ icon: $r('sys.symbol.person_2'), label: say('members'), onTap: () => {
          this.membersOpen = true;
        } })
      }
    }
    .height(TITLE_BAR_HEIGHT)
    .padding({ right: Space.md })
  }

  @Builder
  Members() {
    MembersSheet({ discussion: this.discussion(), posts: this.posts() ?? [], agents: this.agents() })
  }

  // Under the topic until the posts are in.
  @Builder
  Reading() {
    Column({ space: Space.md }) {
      if (!this.online()) {
        this.Note(say('offline'))
      } else if (this.live().discussions.failed.has(this.discussionId)) {
        this.Note(say('discussion_load_failed'))
        ActionButton({ label: say('retry'), compact: true, onTap: () => {
          this.live().discussions.readPosts(this.discussionId);
        } })
      } else {
        LoadingProgress()
          .width(24)
          .height(24)
          .color(this.colors.textMuted)
        this.Note(say('discussion_loading'))
      }
    }
    .width('100%')
    .padding(Space.xl)
  }

  @Builder
  Note(text: string) {
    Text(text)
      .fontSize(Type.rowSub.size)
      .lineHeight(Type.rowSub.line)
      .fontColor(this.colors.textMuted)
      .textAlign(TextAlign.Center)
  }

  @Builder
  Posts() {
    List({ space: Space.lg, scroller: this.scroller }) {
      LazyForEach(this.source, (row: PostRow) => {
        ListItem() {
          DiscussionRowView({
            row: row, discussion: this.discussion(), session: this.live(), settled: this.live().discussions.settled(this.discussionId),
            opened: row.block.post !== null && this.opened.has(row.block.post.id),
            onOpened: (id: string, open: boolean) => this.setOpened(id, open),
            onRetry: (ref: string) => this.live().discussions.retry(this.discussionId, ref),
            onPutBack: (ref: string) => this.putBack(ref)
          })
        }
      }, (row: PostRow) => `${row.key}:${row.version}`)
      if (this.ready && this.posts() === null) {
        ListItem() {
          this.Reading()
        }
      }
    }
    .cachedCount(2)
    .width('100%')
    .height('100%')
    .padding({ left: Space.lg, right: Space.lg })
    .contentStartOffset(Space.md)
    .contentEndOffset(this.dockHeight + Space.sm)
    .stackFromEnd(true)
    // Without it, posts added below while reading above move what is being read.
    .maintainVisibleContentPosition(true)
    .scrollBar(BarState.Off)
    .onDidScroll((_: number, state: ScrollState) => {
      if (state === ScrollState.Scroll && this.keyboard > 0) this.dismissKeyboard();
    })
  }

  @Builder
  Dock() {
    Flex({ direction: FlexDirection.Column, alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(Space.sm) } }) {
      if (this.live().notice !== null) {
        NoticeToast({ text: this.live().notice ?? '', onDismiss: () => this.live().dismissNotice() })
          .flexShrink(0)
      }
      if (this.asking() !== null && this.waiting().length > 1) {
        Scroll() {
          Row({ space: 6 }) {
            ForEach(this.waiting(), (member: DiscussionMember) => {
              Chip({ value: member.name, active: member.id === this.asking()?.id, onTap: () => this.pickAsking(member) })
            }, (member: DiscussionMember) => `${member.id}:${member.name}:${member.id === this.asking()?.id}`)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .align(Alignment.Start)
        .width('100%')
        .flexShrink(0)
      }
      if (this.asking() !== null && this.request() !== null && this.request()!.approval !== null) {
        // One card per request: a new request starts with nothing picked and nothing pending.
        ForEach([this.requestId()], (id: string) => {
          ApprovalCard({
            item: this.request()!, command: this.requestCommand(), roots: this.roots(), agent: this.asking()!.agent, who: this.asking()!.name,
            operate: this.live().canOperate(), viewOnly: this.live().access() === 'view', conversationId: this.asking()!.conversationId, onUnfold: () => this.dismissKeyboard()
          })
            .flexShrink(1)
        }, (id: string) => id)
      }
      if (this.asking() !== null && this.request() !== null && this.request()!.question !== null) {
        ForEach([this.requestId()], (id: string) => {
          QuestionCard({
            item: this.request()!, who: this.asking()!.name, operate: this.live().canOperate(), viewOnly: this.live().access() === 'view',
            conversationId: this.asking()!.conversationId, onUnfold: () => this.dismissKeyboard()
          })
            .flexShrink(1)
        }, (id: string) => id)
      }
      if (this.speaks()) {
        DiscussionComposer({
          version: this.version, discussion: this.discussion(), ready: this.online() && this.posts() !== null, docked: this.asking() !== null,
          draft: $draft, draftImages: $draftImages, caret: $caret, controller: this.inputController,
          onMention: (start: number, end: number, name: string) => this.mention(start, end, name),
          onSent: () => this.toNewest()
        })
          .flexShrink(0)
      } else if (this.closed().length > 0) {
        Text(this.closed())
          .fontSize(Type.rowSub.size)
          .lineHeight(Type.rowSub.line)
          .fontColor(this.colors.textMuted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding(Space.md)
          .borderRadius(Radius.group)
          .backgroundColor(this.colors.surface)
          .border({ width: 0.5, color: this.colors.border })
          .flexShrink(0)
      }
    }
    .width('100%')
    .height('auto')
    .constraintSize({ maxHeight: this.regionHeight > 0 ? this.regionHeight : '100%' })
    .padding({ left: Space.md, right: Space.md, top: Space.xs, bottom: Space.md })
    .onAreaChange((_: Area, area: Area) => {
      const height = Number(area.height);
      if (Math.abs(height - this.dockHeight) <= 1) return;
      // A dock that grows would cover the last post: a list read to its end stays at its end.
      const atEnd = this.scroller.isAtEnd();
      this.dockHeight = height;
      if (atEnd) this.toNewest();
    })
  }

  build() {
    NavDestination() {
      Column() {
        if (this.discussion() === null) {
          Text(this.missing())
            .fontSize(14)
            .fontColor(this.colors.textMuted)
            .padding({ left: Space.xl, right: Space.xl, top: TITLE_BAR_HEIGHT + Space.xl })
        } else {
          Column() {
            MemberStrip({
              discussion: this.discussion(), posts: this.posts() ?? [], agents: this.agents(), shown: this.shown,
              onPick: (member: DiscussionMember) => this.pickMember(member)
            })
            StepLine({ discussion: this.discussion(), posts: this.posts() ?? [] })
          }
          .width('100%')
          .padding({ top: TITLE_BAR_HEIGHT })
          Stack({ alignContent: Alignment.Bottom }) {
            this.Posts()
            this.Dock()
          }
          .width('100%')
          .layoutWeight(1)
          .clip(true)
          .onAreaChange((_: Area, area: Area) => {
            const height = Number(area.height);
            if (Math.abs(height - this.regionHeight) > 1) this.regionHeight = height;
          })
        }
      }
      .width('100%')
      .height('100%')
      .bindSheet(this.membersOpen && this.discussion() !== null && !this.locked, this.Members(), sheetOptions(say('members'), this.colors, true, () => {
        this.membersOpen = false;
      }))
    }
    .title({ builder: this.TitleBar(), height: TITLE_BAR_HEIGHT },
      { barStyle: BarStyle.STACK, backgroundColor: withAlpha(this.colors.bg, 0.6), backgroundBlurStyle: BlurStyle.COMPONENT_THICK, systemMaterial: barGlass() })
    .menus(this.TitleActions())
    .backgroundColor(this.colors.bg)
    .onShown(() => {
      this.shown = true;
      if (this.readyTimer >= 0) clearTimeout(this.readyTimer);
      this.readyTimer = setTimeout(() => this.openRows(), 450);
      this.leaveDeleted();
    })
    .onHidden(() => {
      this.shown = false;
    })
    .onReady((context: NavDestinationContext) => {
      this.pathStack = context.pathStack;
    })
  }
}
