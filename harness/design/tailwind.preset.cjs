/**
 * Tailwind preset for the design tokens. Copied to web/tailwind.preset.cjs by /scaffold and used from
 * web/tailwind.config.cjs:
 *
 *   module.exports = {
 *     presets: [require('./tailwind.preset.cjs')],
 *     content: ['./index.html', './src/**\/*.{ts,tsx}'],
 *     plugins: [require('@tailwindcss/forms')],
 *   };
 *
 * Colours are CSS variables (web/src/styles/tokens.css), so light/dark flips without `dark:` classes.
 * Use only the `ds-*` colours below; Tailwind's default palette (blue-500, gray-200, ...) is off-system.
 * Rules: harness/rules/design-system.md.
 */
module.exports = {
  theme: {
    extend: {
      colors: {
        ds: {
          canvas: 'var(--ds-canvas)',
          card: 'var(--ds-card)',
          border: 'var(--ds-border)',
          'border-strong': 'var(--ds-border-strong)',
          text: 'var(--ds-text)',
          muted: 'var(--ds-text-muted)',
          accent: 'var(--ds-accent)',
          'accent-text': 'var(--ds-accent-text)',
          'accent-soft': 'var(--ds-accent-soft)',
          'accent-soft-strong': 'var(--ds-accent-soft-strong)',
          'accent-border': 'var(--ds-accent-border)',
          success: 'var(--ds-success)',
          'success-soft': 'var(--ds-success-soft)',
          'success-border': 'var(--ds-success-border)',
          danger: 'var(--ds-danger)',
          'danger-soft': 'var(--ds-danger-soft)',
          'danger-border': 'var(--ds-danger-border)',
        },
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      borderRadius: {
        'ds-sm': 'var(--ds-radius-sm)',
        ds: 'var(--ds-radius)',
        'ds-md': 'var(--ds-radius-md)',
        'ds-lg': 'var(--ds-radius-lg)',
      },
      maxWidth: {
        ds: 'var(--ds-max)',
      },
      // Elevation comes from canvas → card surface steps and 1px borders, never drop shadows.
      boxShadow: {
        sm: 'none',
        DEFAULT: 'none',
        md: 'none',
        lg: 'none',
        xl: 'none',
        '2xl': 'none',
      },
      animation: {
        'fade-in': 'ds-fade-in 400ms ease-out',
        'scale-in': 'ds-scale-in 200ms ease-out',
        'rise-in': 'ds-rise-in 600ms ease-out',
      },
      keyframes: {
        'ds-fade-in': {
          '0%': { opacity: '0', transform: 'translateY(8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'ds-scale-in': {
          '0%': { opacity: '0', transform: 'scale(0.98)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        'ds-rise-in': {
          '0%': { opacity: '0', transform: 'translateY(16px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
      },
    },
  },
};
