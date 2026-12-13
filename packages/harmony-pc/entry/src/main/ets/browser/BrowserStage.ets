import { common, Want } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BrowserHost, BrowserRect, BrowserTabView, BrowserViewport, DEFAULT_BROWSER_VIEWPORT } from './BrowserHost';
import { externalUrlAllowed } from '../host/ExternalLink';

// The shell's page layer: one Web per tab, stacked, and only the shown one on screen. The renderer
// around it decides which tab to show, where the panel sits and whether it is covered; this file is the
// native half, putting each page where the renderer asked and passing the page's own events on to the
// host.
//
// A tab's page is given a controller and nothing else. No proxy is registered for it, so a page can
// never call back into native code, and the shell stays on the far side of every address it loads.
//
// Every page is always mounted and always visible. A page the panel is not showing sits far off screen
// rather than hidden, because a hidden page is never laid out and never paints: it would not load an
// address given to it, would not run its scripts and could not be captured. Off screen it lives as a
// page the user cannot reach, and the agent's work goes on in it.
//
// The numbers arriving here are the renderer's own, in the units it reports, and are used as vp
// straight away. On a HarmonyOS PC the window lays out at the scale of the page it carries, so one CSS
// pixel is one vp here and no device-pixel correction is applied.

const EMPTY: BrowserRect = { x: 0, y: 0, width: 0, height: 0 };
// Where a page the panel is not showing is put, and where the whole layer goes when the panel is away.
// Far enough that no window a user could have reaches it, and laid out rather than clipped.
const OFFSCREEN_TAB_X = -5000;
const OFFSCREEN_STAGE_X = -6000;

@Component
export struct BrowserStage {
  host: BrowserHost | null = null;
  // The host is the one thing that changes, and a plain member is written once, so the stage keeps its own
  // copy and re-reads it whenever the host says it moved.
  @State tabs: BrowserTabView[] = [];
  @State shown: string = '';
  @State panel: BrowserRect = EMPTY;
  @State occluded: boolean = false;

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
      return;
    }
    const given = host.rect();
    this.tabs = host.tabs();
    this.shown = host.shown();
    this.panel = { x: given.x, y: given.y, width: given.width, height: given.height };
    this.occluded = host.occluded();
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      host.laidAt(tab.id, this.tabW(tab), this.tabH(tab));
    }
  }

  // Whether the panel is on screen at all: one tab asked for, a panel with size to it, and nothing the
  // renderer has put over it.
  private panelOpen(): boolean {
    return this.shown !== '' && this.panel.width > 0 && this.panel.height > 0 && !this.occluded;
  }

  private isShown(tab: BrowserTabView): boolean {
    return this.panelOpen() && tab.id === this.shown;
  }

  // The size a tab's page is held at by whoever opened it, or none when it was not held.
  private heldOf(tab: BrowserTabView): BrowserViewport | null {
    const held = tab.viewport;
    if (held === null || held.width <= 0 || held.height <= 0) return null;
    return held;
  }

  // Where one tab's page sits inside the panel, and how big it is. A tab the renderer holds at a fixed
  // size stands in the middle of the panel at that aspect, as large as fits, rather than stretching
  // across the whole panel.
  private frame(tab: BrowserTabView): BrowserRect {
    const panel = this.panel;
    const held = this.heldOf(tab);
    if (held === null) return panel;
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

  // A page the panel is not showing keeps the size it was held at, or the usual one, so it stays a page
  // of a real shape rather than collapsing to nothing.
  private offscreenSize(tab: BrowserTabView): BrowserViewport {
    const held = this.heldOf(tab);
    return held === null ? DEFAULT_BROWSER_VIEWPORT : held;
  }

  private stageX(): number {
    return this.panelOpen() ? this.panel.x : OFFSCREEN_STAGE_X;
  }

  private stageY(): number {
    return this.panelOpen() ? this.panel.y : 0;
  }

  private tabX(tab: BrowserTabView): number {
    return this.isShown(tab) ? this.frame(tab).x : OFFSCREEN_TAB_X;
  }

  private tabY(tab: BrowserTabView): number {
    return this.isShown(tab) ? this.frame(tab).y : 0;
  }

  private tabW(tab: BrowserTabView): number {
    if (this.isShown(tab)) return this.frame(tab).width;
    const size = this.offscreenSize(tab);
    return size.width;
  }

  private tabH(tab: BrowserTabView): number {
    if (this.isShown(tab)) return this.frame(tab).height;
    const size = this.offscreenSize(tab);
    return size.height;
  }

  private src(tab: BrowserTabView): string {
    const host = this.host;
    return host === null ? '' : host.srcFor(tab.id);
  }

  private controller(tab: BrowserTabView): webview.WebviewController {
    const host = this.host;
    return host === null ? new webview.WebviewController() : host.controllerFor(tab.id);
  }

  // A frame the page raised that belongs to the user's browser rather than to a tab — a download, an
  // external protocol — is handed outside, and the tab stays where it is.
  private openOutside(url: string): void {
    if (!externalUrlAllowed(url)) return;
    const want: Want = { action: 'ohos.want.action.viewData', uri: url };
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      context.startAbility(want).catch(() => {
        console.error(`[antumi] no app took ${url}`);
      });
    } catch (error) {
      console.error(`[antumi] could not open ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      ForEach(this.tabs, (tab: BrowserTabView) => {
        Web({ src: this.src(tab), controller: this.controller(tab) })
          .id('antumi-web-' + tab.id)
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .zoomAccess(false)
          .geolocationAccess(false)
          .multiWindowAccess(true)
          .onPageBegin(() => {
            const host = this.host;
            if (host !== null) host.pageBegin(tab.id);
          })
          .onPageEnd(() => {
            const host = this.host;
            if (host !== null) host.pageEnd(tab.id);
          })
          .onTitleReceive((event) => {
            const host = this.host;
            if (host === null) return;
            host.pageTitle(tab.id, event.title);
          })
          // A line the page printed is kept for the agent, and still goes to the system's own console:
          // taking it would only take it away from whoever is watching the log.
          .onConsole((event) => {
            const host = this.host;
            if (host !== null) {
              host.consoleMessage(tab.id, event.message.getMessageLevel(), event.message.getMessage());
            }
            return false;
          })
          // A load the page asked for goes through the same gate as one the user typed: an address the
          // shell has not been allowed to reach is held here, and the tab stays where it is.
          .onLoadIntercept((event) => {
            const host = this.host;
            return host === null ? true : host.intercept(tab.id, event.data.getRequestUrl(), event.data.isMainFrame());
          })
          // A window the page raised is the user's browser's to open, and the tab it came from must not
          // follow it.
          .onWindowNew((event) => {
            event.handler.setWebController(null);
            this.openOutside(event.targetUrl);
          })
          .onErrorReceive((event) => {
            console.error(`[antumi] ${event.request.getRequestUrl()} did not load: ${event.error.getErrorInfo()}`);
            const host = this.host;
            if (host !== null) host.pageEnd(tab.id);
          })
          // A tap in the page is the user's, and the host hears of it once.
          .onTouch((event) => {
            if (event.type === TouchType.Down) {
              const host = this.host;
              if (host !== null) host.userInput(tab.id);
            }
          })
          // A key the user holds down is the user's too, and the host has no other way to hear it: without
          // this, typing for a few seconds would look like the user having left, and the gate would let the
          // agent go on. The key is not taken, so the page reads it as usual.
          .onInterceptKeyEvent((event) => {
            if (event.type === KeyType.Down) {
              const host = this.host;
              if (host !== null) host.userInput(tab.id);
            }
            return false;
          })
          .position({ x: this.tabX(tab), y: this.tabY(tab) })
          .width(this.tabW(tab))
          .height(this.tabH(tab))
      }, (tab: BrowserTabView) => tab.id)
    }
    .position({ x: this.stageX(), y: this.stageY() })
    .width(this.panel.width)
    .height(this.panel.height)
  }
}
