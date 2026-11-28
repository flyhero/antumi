// The phone's look, as the Android app's theme.ts: quiet neutrals, one warm accent for actions,
// colour for state. Colours are resources, base and dark, so the app follows the system's mode.
export class Palette {
  static readonly bg: Resource = $r('app.color.bg');
  static readonly surface: Resource = $r('app.color.surface');
  static readonly raised: Resource = $r('app.color.raised');
  static readonly sunken: Resource = $r('app.color.sunken');
  static readonly border: Resource = $r('app.color.border');
  static readonly text: Resource = $r('app.color.text');
  static readonly textMuted: Resource = $r('app.color.text_muted');
  static readonly text3: Resource = $r('app.color.text3');
  static readonly accent: Resource = $r('app.color.accent');
  static readonly accentText: Resource = $r('app.color.accent_text');
  static readonly accentSoft: Resource = $r('app.color.accent_soft');
  static readonly waiting: Resource = $r('app.color.waiting');
  static readonly waitingSoft: Resource = $r('app.color.waiting_soft');
  static readonly running: Resource = $r('app.color.running');
  static readonly runningSoft: Resource = $r('app.color.running_soft');
  static readonly success: Resource = $r('app.color.success');
  static readonly danger: Resource = $r('app.color.danger');
  static readonly dangerSoft: Resource = $r('app.color.danger_soft');
  static readonly userBubble: Resource = $r('app.color.user_bubble');
  static readonly codeBg: Resource = $r('app.color.code_bg');
}

export class Space {
  static readonly xs: number = 4;
  static readonly sm: number = 8;
  static readonly md: number = 12;
  static readonly lg: number = 16;
  static readonly xl: number = 20;
  static readonly xxl: number = 24;
}

export class Radius {
  static readonly sm: number = 8;
  static readonly md: number = 12;
  static readonly lg: number = 18;
  static readonly xl: number = 24;
  static readonly pill: number = 999;
}
