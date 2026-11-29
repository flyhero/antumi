import { ConfigurationConstant, common } from '@kit.AbilityKit';
import { PaletteColors, paletteColors, paletteOf, themeModeOf } from '../model/palettes';

// The phone's look, as the Android app's theme.ts: quiet neutrals, one warm accent for actions,
// colour for state. Which palette and whether light or dark are the user's (Settings → 外观), as on
// the desktop; the colours in use are kept in AppStorage under PALETTE_KEY, which every page reads
// through @StorageProp, so a change redraws whatever is on screen.
export const PALETTE_KEY = 'antumi.palette';

let palette = 'terracotta';
let mode = 'system';
// The system's own mode. While the app pins one, the configuration reports the pin instead, so
// this is known only while following the system.
let systemDark = false;

function shownDark(): boolean {
  return mode === 'dark' || (mode === 'system' && systemDark);
}

function apply(): void {
  AppStorage.setOrCreate<PaletteColors>(PALETTE_KEY, paletteColors(palette, shownDark()));
}

// At start, from what the user picked; then whenever the system's mode or the pick changes.
export function useTheme(context: common.UIAbilityContext, savedPalette: string | null, savedMode: string | null): void {
  palette = paletteOf(savedPalette);
  mode = themeModeOf(savedMode);
  systemDark = context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  pinColorMode(context);
  apply();
}

export function systemModeChanged(colorMode: ConfigurationConstant.ColorMode | undefined): void {
  // A pinned mode is reported back as it is: nothing to follow.
  if (colorMode === undefined || mode !== 'system') return;
  const dark = colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  if (dark === systemDark) return;
  systemDark = dark;
  apply();
}

export function showPalette(next: string): void {
  palette = paletteOf(next);
  apply();
}

export function showThemeMode(context: common.UIAbilityContext, next: string): void {
  const wasDark = shownDark();
  mode = themeModeOf(next);
  // Unpinned, the app takes the system's mode, and the configuration says so only if it differs
  // from the mode it had: until then, the system's is the one shown.
  if (mode === 'system') systemDark = wasDark;
  pinColorMode(context);
  apply();
}

// The system's own parts (status bar, dialogs, pickers) follow the mode the app shows.
function pinColorMode(context: common.UIAbilityContext): void {
  const pinned = mode === 'dark' ? ConfigurationConstant.ColorMode.COLOR_MODE_DARK
    : mode === 'light' ? ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT : ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET;
  try {
    context.getApplicationContext().setColorMode(pinned);
  } catch (error) {
    console.info(`[antumi] colour mode not set: ${JSON.stringify(error)}`);
  }
}

// The colours in use, for code outside a page; a page reads them through its own @StorageProp.
export function currentColors(): PaletteColors {
  return AppStorage.get<PaletteColors>(PALETTE_KEY) ?? paletteColors('terracotta', false);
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
