import React from 'react';
import { colors, typography } from '../theme';

export default function SectionHeader({ title, action = null, id, style }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        marginBottom: 12,
        ...style,
      }}
    >
      <h2
        id={id}
        style={{
          fontSize: typography.sizes.xs,
          fontWeight: typography.weights.semibold,
          color: colors.hex_888,
          textTransform: 'uppercase',
          letterSpacing: '0.06em',
          margin: 0,
        }}
      >
        {title}
      </h2>
      {action}
    </div>
  );
}
