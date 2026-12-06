import { colors, radii, typography } from '../theme';

const VARIANT_STYLES = {
  primary: {
    background: colors.accentHover,
    color: colors.white,
    border: `1px solid ${colors.accentHover}`,
    fontWeight: typography.weights.semibold,
  },
  accent: {
    background: colors.accentSurface,
    color: colors.accentSoft,
    border: `1px solid ${colors.accent}`,
    fontWeight: typography.weights.semibold,
  },
  secondary: {
    background: colors.surfaceRaised,
    color: colors.textSecondary,
    border: `1px solid ${colors.border}`,
    fontWeight: typography.weights.medium,
  },
  danger: {
    background: colors.dangerSurface,
    color: colors.dangerSoft,
    border: `1px solid ${colors.dangerStrong}`,
    fontWeight: typography.weights.medium,
  },
  ghost: {
    background: 'transparent',
    color: colors.textMuted,
    border: '1px solid transparent',
    fontWeight: typography.weights.medium,
  },
};

const SIZE_STYLES = {
  sm: { padding: '5px 10px', fontSize: typography.sizes.sm, borderRadius: radii.md },
  md: { padding: '8px 16px', fontSize: typography.sizes.base, borderRadius: radii.md },
};

export default function AppButton({
  variant = 'secondary',
  size = 'md',
  type = 'button',
  disabled = false,
  children,
  style,
  ...rest
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        ...VARIANT_STYLES[variant],
        ...SIZE_STYLES[size],
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}
