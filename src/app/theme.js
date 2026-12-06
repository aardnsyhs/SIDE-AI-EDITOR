export const colors = {
  // Core surfaces & borders (Linear-inspired softened dark palette)
  background: '#0e0e10',
  surface: '#161618',
  surfaceRaised: '#1c1c20',
  surfaceSlate: '#181e29',
  surfaceTint: '#13212e',
  border: '#26262b',
  borderStrong: '#34343b',

  // Typography
  text: '#f4f4f5',
  textSecondary: '#d4d4d8',
  textMuted: '#a1a1aa',
  textSubtle: '#71717a',

  // Primary accent (#38bdf8 preserved)
  accent: '#38bdf8',
  accentHover: '#0284c7',
  accentSoft: '#bae6fd',
  accentSurface: '#0f2537',

  // Semantic statuses
  success: '#22c55e',
  successStrong: '#16a34a',
  successSoft: '#4ade80',
  successSurface: '#0d2618',
  teal: '#14b8a6',
  tealSoft: '#ccfbf1',
  tealSurface: '#042f2e',
  warning: '#f59e0b',
  warningStrong: '#d97706',
  warningSoft: '#fbbf24',
  warningSurface: '#271a08',
  danger: '#ef4444',
  dangerStrong: '#b91c1c',
  dangerSoft: '#f87171',
  dangerSurface: '#2a1215',

  // Pure B/W (calibration & high-contrast foregrounds)
  white: '#ffffff',
  black: '#000000',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
};

export const radii = {
  sm: 6,
  md: 8,
  lg: 10,
  xl: 12,
  pill: 9999,
};

export const shadows = {
  none: 'none',
  sm: '0 1px 2px rgba(0, 0, 0, 0.32)',
  card: '0 2px 10px rgba(0, 0, 0, 0.28)',
  md: '0 4px 16px rgba(0, 0, 0, 0.42)',
  lg: '0 12px 32px rgba(0, 0, 0, 0.52)',
};

export const typography = {
  fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  monoFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  sizes: { xs: 11, sm: 12, base: 13, md: 14, lg: 16, xl: 20, xxl: 22 },
  weights: { regular: 400, medium: 500, semibold: 600, bold: 700 },
  lineHeights: { tight: 1.25, normal: 1.45, relaxed: 1.55 },
};
