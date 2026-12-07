export const colors = {
  // Core monochrome palette (3 surfaces, 3 text levels, 1px hairline borders, white accent)
  background: '#0a0a0a',
  surface: '#141414',
  surfaceRaised: '#1a1a1a',
  surfaceSlate: '#1a1a1a',
  surfaceTint: '#232323',
  border: '#262626',
  borderStrong: '#383838',

  // Colour variation rule (2026-12-07): the foundation stays monochrome.
  // Exactly one chromatic accent exists, the sky blue already used by the
  // 9:16 crop guide lines (#38bdf8). It is used ONLY for active and focus
  // states (guide lines, splitter hover, keyboard focus rings, selected
  // card glow), never for fills, text, or video-clip colours. Surfaces
  // vary only by elevation: sunken wells sit below the page background,
  // raised cards sit above it. QA status roles stay monochrome (grey
  // tokens below) and are told apart by lightness plus their label.
  surfaceSunken: '#0d0d0d',
  sky: '#38bdf8',
  skyText: '#7dd3fc',
  skySoft: 'rgba(56, 189, 248, 0.12)',
  skyBorder: 'rgba(56, 189, 248, 0.55)',

  // Timeline track surfaces (distinct monochrome tones, V1 brightest, BGM darkest)
  trackVideo: '#2e2e2e',
  trackAudio: '#262626',
  trackBgm: '#1f1f1f',

  // Typography (3 neutral levels)
  text: '#f5f5f5',
  textSecondary: '#d4d4d4',
  textMuted: '#a3a3a3',
  textSubtle: '#737373',

  // Primary accent (monochrome white; dark ink on primary fill)
  accent: '#f4f4f4',
  accentInk: '#101010',
  accentHover: '#ffffff',
  accentSoft: '#f5f5f5',
  accentSurface: '#232323',

  // Monochrome status roles (distinguished by lightness + label)
  success: '#d9d9d9',
  successStrong: '#d4d4d4',
  successSoft: '#e5e5e5',
  successSurface: '#1a1a1a',
  teal: '#d4d4d4',
  tealSoft: '#e5e5e5',
  tealSurface: '#1a1a1a',
  warning: '#bdbdbd',
  warningStrong: '#a3a3a3',
  warningSoft: '#d4d4d4',
  warningSurface: '#1a1a1a',
  danger: '#a6a6a6',
  dangerStrong: '#737373',
  dangerSoft: '#d4d4d4',
  dangerSurface: '#1a1a1a',

  // 6px status indicator dots only (never used on buttons/borders)
  statusDotReady: '#22c55e',
  statusDotError: '#ef4444',

  // Pure B/W (calibration & high-contrast foregrounds)
  white: '#ffffff',
  black: '#000000',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 32,
};

export const radii = {
  sm: 4,
  md: 6,
  lg: 8,
  xl: 8,
  pill: 9999,
};

export const shadows = {
  none: 'none',
  sm: 'none',
  card: 'none',
  md: 'none',
  lg: '0 12px 32px rgba(0, 0, 0, 0.55)',
};

export const typography = {
  fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  monoFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  sizes: { xs: 11, sm: 12, base: 14, md: 14, lg: 16, xl: 20, xxl: 24 },
  weights: { regular: 400, medium: 500, semibold: 600, bold: 700 },
  lineHeights: { tight: 1.25, normal: 1.45, relaxed: 1.55 },
};
