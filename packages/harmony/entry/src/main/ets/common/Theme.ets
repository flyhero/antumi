// The phone's look, as the Android app's theme.ts: quiet neutrals, one warm accent for actions,
// colour for state. Light only for now; the dark values come with a dark resource set.
export class Palette {
  static readonly bg: string = '#F5F5F3';
  static readonly surface: string = '#FFFFFF';
  static readonly raised: string = '#EFEFEC';
  static readonly sunken: string = '#E8E8E4';
  static readonly border: string = 'rgba(17, 17, 17, 0.08)';
  static readonly text: string = '#141414';
  static readonly textMuted: string = '#6B6B6B';
  static readonly text3: string = '#A0A09C';
  static readonly accent: string = '#C2542D';
  static readonly accentText: string = '#FFFFFF';
  static readonly accentSoft: string = 'rgba(194, 84, 45, 0.10)';
  static readonly waiting: string = '#C27B0A';
  static readonly waitingSoft: string = 'rgba(214, 140, 18, 0.12)';
  static readonly running: string = '#2F6FE4';
  static readonly runningSoft: string = 'rgba(47, 111, 228, 0.10)';
  static readonly success: string = '#2E9B5A';
  static readonly danger: string = '#D14343';
  static readonly dangerSoft: string = 'rgba(209, 67, 67, 0.10)';
  static readonly userBubble: string = '#ECEBE7';
  static readonly codeBg: string = 'rgba(17, 17, 17, 0.05)';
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
