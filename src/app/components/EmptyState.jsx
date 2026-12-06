import React from 'react';
import { colors, typography } from '../theme';

export default function EmptyState({ icon: Icon = null, title, description = null, action = null, style }) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 10,
        padding: '20px 0',
        ...style,
      }}
    >
      {Icon && <Icon size={28} color={colors.textMuted} aria-hidden="true" />}
      {title && (
        <p style={{ fontSize: typography.sizes.md, fontWeight: typography.weights.medium, color: colors.hex_888, margin: 0 }}>
          {title}
        </p>
      )}
      {description && (
        <p style={{ fontSize: typography.sizes.base, color: colors.hex_555, margin: 0 }}>
          {description}
        </p>
      )}
      {action}
    </div>
  );
}
