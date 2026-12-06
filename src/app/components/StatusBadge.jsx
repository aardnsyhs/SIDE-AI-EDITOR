import React from 'react';
import { colors } from '../theme';

const BADGE = {
  imported: { label: 'Imported', bg: colors.successSurface, color: colors.successSoft },
  error: { label: 'Error', bg: colors.dangerSurface, color: colors.dangerSoft },
  pending: { label: 'Pending', bg: colors.surfaceRaised, color: colors.textMuted },
};

export default function StatusBadge({ status }) {
  const cfg = BADGE[status] || BADGE.pending;
  return (
    <span
      style={{ ...styles.badge, background: cfg.bg, color: cfg.color }}
      role="status"
      aria-label={`Status: ${cfg.label}`}
    >
      {cfg.label}
    </span>
  );
}

const styles = {
  badge: {
    display: 'inline-block',
    padding: '2px 7px',
    borderRadius: 3,
    fontSize: 10,
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },
};
