import React from 'react';

const BADGE = {
  imported: { label: 'Imported', bg: '#14532d', color: '#4ade80' },
  error: { label: 'Error', bg: '#450a0a', color: '#f87171' },
  pending: { label: 'Pending', bg: '#1c1917', color: '#a8a29e' },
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
