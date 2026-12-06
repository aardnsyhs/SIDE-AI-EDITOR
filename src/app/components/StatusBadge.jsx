import React from 'react';
import { colors, typography } from '../theme';

const BADGE = {
  imported: { label: 'Imported', dot: colors.statusDotReady },
  error: { label: 'Error', dot: colors.statusDotError },
  pending: { label: 'Pending', dot: colors.textMuted },
};

export default function StatusBadge({ status }) {
  const cfg = BADGE[status] || BADGE.pending;
  return (
    <span
      style={styles.badge}
      role="status"
      aria-label={`Status: ${cfg.label}`}
    >
      <span style={{ ...styles.dot, background: cfg.dot }} aria-hidden="true" />
      <span>{cfg.label}</span>
    </span>
  );
}

const styles = {
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '2px 8px',
    borderRadius: 9999,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.textSecondary,
    fontSize: typography.sizes.xs,
    fontWeight: typography.weights.semibold,
    letterSpacing: '0.03em',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: '50%',
    flexShrink: 0,
  },
};
