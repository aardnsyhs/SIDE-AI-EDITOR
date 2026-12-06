import React from 'react';
import { colors, radii, spacing } from '../theme';

export default function Card({ children, style, as: Component = 'div', ...rest }) {
  return (
    <Component
      style={{
        background: colors.hex_111,
        border: `1px solid ${colors.hex_1f1f1f}`,
        borderRadius: radii.lg,
        padding: spacing.lg,
        ...style,
      }}
      {...rest}
    >
      {children}
    </Component>
  );
}
