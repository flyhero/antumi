import { Conversation, ago, folderName } from '../model/conversation';
import { elapsed, opensToAnswer, quickAnswer, requestIsCommand, requestText } from '../model/conversation-rows';
import { Discussion } from '../model/discussion';
import { DiscussionLine, discussionLine, discussionStatus } from '../model/discussion-progress';
import { discussionTime } from '../model/discussion-rows';
import { PaletteColors } from '../model/palettes';
import { say } from '../model/words';
import { Radius, PALETTE_KEY, currentColors } from './Theme';
import { InboxRow } from './InboxRow';
import { FaceTile, MemberFace } from './AgentFace';

// One group chat in the conversation list: where it stands and who speaks, then its members; a
// member's plain approval is answered in the row.
@Component
export struct DiscussionRow {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop discussion: Discussion | null = null;
  // Its members' conversations that wait on the user, the first of them answered here.
  @Prop requests: Conversation[] = [];
  @Prop faces: MemberFace[] = [];
  @Prop first: boolean = false;
  @Prop ticking: boolean = true;
  @Prop now: number = Date.now();
  @Prop operates: boolean = false;
  // How many characters of a command the line under the row shows (conversation-rows.ts).
  @Prop room: number = 0;
  @Prop busy: string = '';
  @Prop holdable: boolean = false;
  onOpen: () => void = () => {};
  onHold: () => void = () => {};
  onAnswer: (decision: string) => void = () => {};

  private request(): Conversation | null {
    return this.requests.length > 0 ? this.requests[0] : null;
  }

  private status(): string {
    return this.discussion !== null ? discussionStatus(this.discussion, this.requests.length) : 'idle';
  }

  private line(): DiscussionLine {
    if (this.discussion === null) return { word: '', text: '' };
    const request = this.request();
    return discussionLine(this.discussion, request, request !== null ? requestText(request) : '', this.status());
  }

  private started(): number | null {
    return this.discussion !== null && this.status() === 'running' ? this.discussion.workingSince : null;
  }

  private time(): string {
    const started = this.started();
    if (started !== null) return elapsed(this.now - started);
    const request = this.request();
    return ago(Math.max(this.discussion !== null ? discussionTime(this.discussion) : 0, request !== null ? request.updatedAt : 0), this.now);
  }

  private context(): string {
    if (this.discussion === null) return '';
    const about = say('group_members', this.discussion.members.length);
    return this.discussion.projectPaths.length > 0 ? `${about} · ${folderName(this.discussion.projectPaths[0])}` : about;
  }

  private quick(): boolean {
    const request = this.request();
    return request !== null && quickAnswer(request.request, this.operates, this.room);
  }

  private openWord(): string {
    const request = this.request();
    if (request === null || !this.operates) return '';
    if (request.request !== null && request.request.kind === 'question') return say('answer');
    return opensToAnswer(request.request, this.operates, this.room) ? say('view_request') : '';
  }

  build() {
    InboxRow({
      status: this.status(),
      first: this.first,
      ticking: this.ticking,
      title: this.discussion !== null && this.discussion.title.length > 0 ? this.discussion.title : say('untitled'),
      time: this.time(),
      timing: this.started() !== null,
      word: this.line().word,
      preview: this.line().text,
      context: this.context(),
      openWord: this.openWord(),
      asks: this.quick() ? requestText(this.request()!) : '',
      asksCommand: this.request() !== null && requestIsCommand(this.request()!),
      busy: this.busy,
      holdable: this.holdable,
      onOpen: () => this.onOpen(),
      onHold: () => this.onHold(),
      onAnswer: (decision: string) => this.onAnswer(decision)
    }) {
      // Each mark over the one before it, parted by a ring in the row's own colour.
      Row() {
        ForEach(this.faces, (face: MemberFace, index: number) => {
          Column() {
            FaceTile({ agent: face.agent, faceId: face.faceId, mascot: face.mascot, color: face.color })
          }
          .padding(1)
          .borderRadius(Radius.tile)
          .backgroundColor(this.colors.surface)
          .margin({ left: index === 0 ? 0 : -4 })
        }, (face: MemberFace, index: number) => `${index}:${face.agent}:${face.faceId}:${face.mascot}:${face.color}`)
      }
    }
  }
}
