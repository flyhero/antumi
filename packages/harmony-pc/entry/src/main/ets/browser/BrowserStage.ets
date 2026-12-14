import { webview } from '@kit.ArkWeb';
import { BrowserHost, BrowserRect, BrowserTabView, BrowserViewport, DEFAULT_BROWSER_VIEWPORT } from './BrowserHost';

// The shell's page layer: one Web per tab, stacked, the panel's own above a sheet that holds the
// rest back. The renderer around it decides which tab to show, where the panel sits and whether it
// is covered; this file is the native half, putting each page where the renderer asked and passing
// the page's own events on to the host.
//
// A tab's page is given a controller and nothing else. No proxy is registered for it, so a page can
// never call back into native code, and the shell stays on the far side of every address it loads.
//
// Every page is always mounted. A page the panel is not showing lies under the sheet rather than
// hidden, because a hidden page is never laid out and never paints: it would not load an address
// given to it, would not run its scripts and could not be captured. Nor is a page ever put outside
// the stage, nor the stage allowed to collapse before the panel has told its size: ArkWeb gives a
// page a surface only for a frame it committed while laid out inside a parent with size, and a page
// that first drew without one never draws at all, however it is moved afterwards. So the stage
// keeps the panel's size, or a page's usual shape until there is a panel, every page fills it, and
// the whole layer is only carried far off screen when the panel is away: the pages under the sheet
// go on loading in it, and draw the moment the layer is brought back.
//
// The numbers arriving here are the renderer's own, in the units it reports, and are used as vp
// straight away. On a HarmonyOS PC the window lays out at the scale of the page it carries, so one
// CSS pixel is one vp here and no device-pixel correction is applied.
//
// A tab's Web lives in its own child component, not directly in the ForEach: an item whose key did
// not change is never re-run, so a page built inside the loop would keep the geometry of the frame
// it was created in and never follow the panel. The child re-renders through its @Link, which the
// stage moves on every change the renderer reports, and reads the geometry from the host directly.

const EMPTY: BrowserRect = { x: 0, y: 0, width: 0, height: 0 };
// Where the whole layer goes when the panel is away: far enough that no window a user could have
// reaches it, and laid out rather than clipped.
const OFFSCREEN_STAGE_X = -6000;
// Where the sheet and the panel's own page stand over the pages under it.
const SHEET_Z = 5;
const SHOWN_Z = 10;

// The size a tab's page is held at by whoever opened it, or none when it was not held.
function heldOf(tab: BrowserTabView): BrowserViewport | null {
  const held = tab.viewport;
  if (held === null || held.width <= 0 || held.height <= 0) return null;
  return held;
}

// The size the stage keeps: the panel's own while there is one, and a page's usual shape before
// the panel has ever opened. It never collapses to nothing.
function stageWidth(panel: BrowserRect): number {
  return panel.width > 0 ? panel.width : DEFAULT_BROWSER_VIEWPORT.width;
}

function stageHeight(panel: BrowserRect): number {
  return panel.height > 0 ? panel.height : DEFAULT_BROWSER_VIEWPORT.height;
}

// Where one tab's page sits inside the stage, and how big it is. The panel's own page fills the
// stage, or stands centred at the size it is held at; every other page lies under the sheet,
// filling the stage so that it stays inside it.
function tabLayout(tab: BrowserTabView, shown: string, panel: BrowserRect, occluded: boolean): BrowserRect {
  const held = heldOf(tab);
  const isShown = shown !== '' && panel.width > 0 && panel.height > 0 && !occluded && tab.id === shown;
  if (!isShown || held === null) {
    return { x: 0, y: 0, width: stageWidth(panel), height: stageHeight(panel) };
  }
  const scale = Math.min(1, panel.width / held.width, panel.height / held.height);
  const width = Math.round(held.width * scale);
  const height = Math.round(held.height * scale);
  return {
    x: Math.round((panel.width - width) / 2),
    y: Math.round((panel.height - height) / 2),
    width,
    height
  };
}

@Component
struct TabPage {
  host: BrowserHost | null = null;
  tab: BrowserTabView = {
    id: '',
    conversationId: null,
    url: '',
    title: '',
    loading: false,
    active: false,
    viewport: null,
    createdAt: 0
  };
  // The stage's heartbeat: one move per change the renderer reports, so the page follows the panel
  // without the loop that created it having to re-run.
  @Link revision: number;

  private src(): string {
    const host = this.host;
    return host === null ? '' : host.srcFor(this.tab.id);
  }

  private controller(): webview.WebviewController {
    const host = this.host;
    return host === null ? new webview.WebviewController() : host.controllerFor(this.tab.id);
  }

  // Whether this page is the one the panel is showing: it stands above the sheet, and every other
  // page lies under it.
  private onTop(): boolean {
    const host = this.host;
    if (host === null) return false;
    const panel = host.rect();
    const shown = host.shown();
    return shown !== '' && panel.width > 0 && panel.height > 0 && !host.occluded() && this.tab.id === shown;
  }

  // Read straight from the host, which was told before the stage moved the heartbeat: a page follows
  // the panel in the same breath the renderer reported it.
  private layout(): BrowserRect {
    const host = this.host;
    if (host === null) {
      return { x: 0, y: 0, width: DEFAULT_BROWSER_VIEWPORT.width, height: DEFAULT_BROWSER_VIEWPORT.height };
    }
    const rect = tabLayout(this.tab, host.shown(), host.rect(), host.occluded());
    console.error(`[antumi] tab layout: tab=${this.tab.id} at ${rect.x},${rect.y} ${rect.width}x${rect.height} (rev ${this.revision})`);
    return rect;
  }

  build() {
    Web({ src: this.src(), controller: this.controller() })
      .id('antumi-web-' + this.tab.id)
      .javaScriptAccess(true)
      .domStorageAccess(true)
      .fileAccess(false)
      .zoomAccess(false)
      .geolocationAccess(false)
      .multiWindowAccess(true)
      .onControllerAttached(() => {
        console.error(`[antumi] web attached for tab ${this.tab.id}`);
        const host = this.host;
        if (host !== null) host.webAttached(this.tab.id);
      })
      .onPageBegin(() => {
        const host = this.host;
        if (host !== null) host.pageBegin(this.tab.id);
      })
      .onPageEnd(() => {
        const host = this.host;
        if (host !== null) host.pageEnd(this.tab.id);
      })
      .onTitleReceive((event) => {
        const host = this.host;
        if (host === null) return;
        host.pageTitle(this.tab.id, event.title);
      })
      // A line the page printed is kept for the agent, and still goes to the system's own console:
      // taking it would only take it away from whoever is watching the log.
      .onConsole((event) => {
        const host = this.host;
        if (host !== null) {
          host.consoleMessage(this.tab.id, event.message.getMessageLevel(), event.message.getMessage());
        }
        return false;
      })
      // A load the page asked for goes through the same gate as one the user typed: an address the
      // shell has not been allowed to reach is held here, and the tab stays where it is.
      .onLoadIntercept((event) => {
        const host = this.host;
        return host === null ? true : host.intercept(this.tab.id, event.data.getRequestUrl(), event.data.isMainFrame());
      })
      // A window the page raised never opens: the address becomes a tab of the same owner's,
      // which the gate asks about as any tab's, and the page keeps no handle on the window.
      .onWindowNew((event) => {
        event.handler.setWebController(null);
        const host = this.host;
        if (host !== null) host.windowNew(this.tab.id, event.targetUrl);
      })
      .onErrorReceive((event) => {
        console.error(`[antumi] ${event.request.getRequestUrl()} did not load: ${event.error.getErrorInfo()}`);
        const host = this.host;
        if (host !== null) host.pageFailed(this.tab.id, event.request.getRequestUrl(), event.request.isMainFrame());
      })
      // A tap in the page is the user's, and the host hears of it once.
      .onTouch((event) => {
        if (event.type === TouchType.Down) {
          const host = this.host;
          if (host !== null) host.userInput(this.tab.id);
        }
      })
      // A key the user holds down is the user's too, and the host has no other way to hear it: without
      // this, typing for a few seconds would look like the user having left, and the gate would let the
      // agent go on. The key is not taken, so the page reads it as usual.
      .onInterceptKeyEvent((event) => {
        if (event.type === KeyType.Down) {
          const host = this.host;
          if (host !== null) host.userInput(this.tab.id);
        }
        return false;
      })
      .position({ x: this.layout().x, y: this.layout().y })
      .width(this.layout().width)
      .height(this.layout().height)
      .zIndex(this.onTop() ? SHOWN_Z : 0)
  }
}

@Component
export struct BrowserStage {
  host: BrowserHost | null = null;
  // The host is the one thing that changes, and a plain member is written once, so the stage keeps its own
  // copy and re-reads it whenever the host says it moved.
  @State tabs: BrowserTabView[] = [];
  @State shown: string = '';
  @State panel: BrowserRect = EMPTY;
  @State occluded: boolean = false;
  // What a page in the loop follows: moved once per read, so a tab whose key never changed still
  // hears that the panel did.
  @State revision: number = 0;

  aboutToAppear(): void {
    const host = this.host;
    if (host !== null) {
      host.setOnChanged(() => {
        this.read();
      });
      // The capture of what a tab drew needs the UI the layer lives in; the layer is the one that has it.
      host.setUi(this.getUIContext());
    }
    this.read();
  }

  aboutToDisappear(): void {
    const host = this.host;
    if (host !== null) host.setOnChanged(() => {});
  }

  // A copy, not the host's own object, so every move the host makes is a move the stage sees. What each
  // page will be laid out at is told back too, so a capture can scale what the page reports in CSS
  // pixels to what the capture actually holds.
  private read(): void {
    const host = this.host;
    if (host === null) {
      this.tabs = [];
      this.shown = '';
      this.panel = EMPTY;
      this.occluded = false;
      this.revision += 1;
      return;
    }
    const given = host.rect();
    this.tabs = host.tabs();
    this.shown = host.shown();
    this.panel = { x: given.x, y: given.y, width: given.width, height: given.height };
    this.occluded = host.occluded();
    this.revision += 1;
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      const layout = tabLayout(tab, this.shown, this.panel, this.occluded);
      host.laidAt(tab.id, layout.width, layout.height);
    }
  }

  // Whether the panel is on screen at all: one tab asked for, a panel with size to it, and nothing the
  // renderer has put over it.
  private panelOpen(): boolean {
    return this.shown !== '' && this.panel.width > 0 && this.panel.height > 0 && !this.occluded;
  }

  private stageX(): number {
    return this.panelOpen() ? this.panel.x : OFFSCREEN_STAGE_X;
  }

  private stageY(): number {
    return this.panelOpen() ? this.panel.y : 0;
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      // The sheet between the pages: it holds the pages under the panel's own back, stands where the
      // renderer's quiet ground would around a page held at less than the panel's size, and takes the
      // touch one of them would otherwise read.
      Column()
        .position({ x: 0, y: 0 })
        .width(stageWidth(this.panel))
        .height(stageHeight(this.panel))
        .backgroundColor('#EEEEEE')
        .hitTestBehavior(HitTestMode.Block)
        .zIndex(SHEET_Z)
      ForEach(this.tabs, (tab: BrowserTabView) => {
        TabPage({
          host: this.host,
          tab: tab,
          revision: this.revision
        })
      }, (tab: BrowserTabView) => tab.id)
    }
    .position({ x: this.stageX(), y: this.stageY() })
    .width(stageWidth(this.panel))
    .height(stageHeight(this.panel))
  }
}
