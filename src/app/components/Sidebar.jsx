import React from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, Library, Upload, Settings, Film } from 'lucide-react';
import { colors, radii, typography } from '../theme';

const NAV_ITEMS = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard', end: true },
  { to: '/library', icon: Library, label: 'VOD Library' },
  { to: '/review', icon: Film, label: 'Highlight Review' },
  { to: '/import', icon: Upload, label: 'Import VOD' },
  { to: '/settings', icon: Settings, label: 'Settings' },
];

export default function Sidebar() {
  return (
    <nav style={styles.sidebar} aria-label="Application navigation">
      <div style={styles.brand}>
        <span style={styles.brandMark}>[ SIDE ]</span>
        <span style={styles.brandSub}>AI Editor</span>
      </div>
      <ul style={styles.nav} role="list">
        {NAV_ITEMS.map(({ to, icon: Icon, label, end }) => (
          <li key={to}>
            <NavLink
              to={to}
              end={end}
              style={({ isActive }) => ({
                ...styles.link,
                ...(isActive ? styles.linkActive : {}),
              })}
              aria-label={label}
            >
              <Icon size={16} aria-hidden="true" style={styles.icon} />
              <span>{label}</span>
            </NavLink>
          </li>
        ))}
      </ul>
      <div style={styles.footer}>
        <span style={styles.footerText}>Desktop Studio</span>
      </div>
    </nav>
  );
}

const styles = {
  sidebar: {
    width: 184,
    minWidth: 184,
    background: colors.background,
    borderRight: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    padding: 0,
    flexShrink: 0,
  },
  brand: {
    padding: '18px 16px 14px',
    borderBottom: `1px solid ${colors.border}`,
    marginBottom: 10,
  },
  brandMark: {
    display: 'block',
    fontSize: typography.sizes.base,
    fontWeight: typography.weights.bold,
    letterSpacing: '0.08em',
    color: colors.text,
    fontFamily: typography.monoFamily,
  },
  brandSub: {
    display: 'block',
    fontSize: typography.sizes.xs,
    color: colors.textMuted,
    marginTop: 2,
    letterSpacing: '0.02em',
  },
  nav: {
    listStyle: 'none',
    flex: 1,
    padding: '0 8px',
  },
  link: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    padding: '8px 10px',
    borderRadius: radii.md,
    fontSize: typography.sizes.base,
    fontWeight: typography.weights.medium,
    color: colors.textMuted,
    textDecoration: 'none',
    marginBottom: 2,
    transition: 'background 0.12s, color 0.12s',
  },
  linkActive: {
    background: colors.accentSurface,
    color: colors.accent,
  },
  icon: {
    flexShrink: 0,
  },
  footer: {
    padding: '12px 16px',
    borderTop: `1px solid ${colors.border}`,
  },
  footerText: {
    fontSize: typography.sizes.xs,
    color: colors.textSubtle,
    fontFamily: typography.monoFamily,
    letterSpacing: '0.03em',
  },
};
