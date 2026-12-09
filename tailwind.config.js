/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ['class'],
  content: ['./src/app/**/*.{js,jsx,ts,tsx}', './src/app/index.html'],
  theme: {
    container: {
      center: true,
      padding: '2rem',
      screens: { '2xl': '1400px' },
    },
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        sky: {
          DEFAULT: 'hsl(var(--sky))',
          soft: 'hsl(var(--sky-soft))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
      fontFamily: {
        // Inter is self-hosted via @fontsource/inter (see src/app/index.jsx).
        // The system-ui stack stays as the offline fallback.
        sans: [
          'Inter',
          'system-ui',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          'Roboto',
          'sans-serif',
        ],
        mono: [
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'monospace',
        ],
      },
      // Single type scale (2026-12-07), mirrored from src/app/theme.js
      // typography.scale. Use these named sizes in className-based UI so
      // headings, titles, labels and timecodes stay consistent.
      fontSize: {
        display: ['32px', { lineHeight: '1', letterSpacing: '-0.04em', fontWeight: '800' }],
        h1: ['28px', { lineHeight: '1.05', letterSpacing: '-0.03em', fontWeight: '800' }],
        h2: ['20px', { lineHeight: '1.2', letterSpacing: '-0.02em', fontWeight: '700' }],
        title: ['15px', { lineHeight: '1.3', letterSpacing: '-0.01em', fontWeight: '600' }],
        body: ['14px', { lineHeight: '1.45', fontWeight: '400' }],
        'body-sm': ['13px', { lineHeight: '1.45', fontWeight: '400' }],
        control: ['12px', { lineHeight: '1.4', fontWeight: '500' }],
        caption: ['11px', { lineHeight: '1.4', fontWeight: '400' }],
        label: ['11px', { lineHeight: '1.4', letterSpacing: '0.08em', fontWeight: '600' }],
        micro: ['10px', { lineHeight: '1.4', letterSpacing: '0.04em', fontWeight: '600' }],
        timecode: ['12px', { lineHeight: '1.4', fontWeight: '500' }],
      },
    },
  },
  plugins: [require('tailwindcss-animate')],
};
