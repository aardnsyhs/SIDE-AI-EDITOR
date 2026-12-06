import React from 'react';
import { colors, radii, typography } from '../theme';

const VARIANT_STYLES = {
  primary: {
    background: colors.hex_1d4ed8,
    color: colors.hex_fff,
    border: 'none',
    fontWeight: typography.weights.medium,
  },
  accent: {
    background: colors.hex_0284c7,
    color: colors.white,
    border: `1px solid ${colors.accent}`,
    fontWeight: typography.weights.semibold,
  },
  secondary: {
    background: 'transparent',
    color: colors.hex_888,
    border: `1px solid ${colors.hex_2a2a2a}`,
    fontWeight: typography.weights.medium,
  },
  danger: {
    background: 'transparent',
    color: colors.hex_888,
    border: `1px solid ${colors.hex_2a2a2a}`,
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
  sm: { padding: '4px 10px', fontSize: typography.sizes.xs, borderRadius: radii.sm },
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
