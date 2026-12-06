import React from 'react';
import { colors } from '../theme';

const BADGE = {
  imported: { label: 'Imported', bg: colors.hex_14532d, color: colors.hex_4ade80 },
  error: { label: 'Error', bg: colors.hex_450a0a, color: colors.hex_f87171 },
  pending: { label: 'Pending', bg: colors.hex_1c1917, color: colors.hex_a8a29e },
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
