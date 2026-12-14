import React, { useState } from 'react';
import { NavLink } from 'react-router-dom';
import {
  LayoutDashboard,
  Library,
  Upload,
  Settings,
  Film,
  Sparkles,
  HardDrive,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react';
import { colors, radii, typography } from '../theme';

const NAV_ITEMS = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard', end: true },
  { to: '/library', icon: Library, label: 'VOD Library' },
  { to: '/review', icon: Film, label: 'Highlight Review' },
  { to: '/style-reference', icon: Sparkles, label: 'Style Referensi' },
  { to: '/storage', icon: HardDrive, label: 'Storage' },
  { to: '/import', icon: Upload, label: 'Import VOD' },
  { to: '/settings', icon: Settings, label: 'Settings' },
];

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <nav
      style={{
        ...styles.sidebar,
        width: collapsed ? 70 : 224,
        minWidth: collapsed ? 70 : 224,
      }}
      aria-label="Application navigation"
    >
      <div
        style={{
          ...styles.brand,
          flexDirection: collapsed ? 'column' : 'row',
          justifyContent: collapsed ? 'center' : 'space-between',
          padding: collapsed ? '16px 8px 14px' : '16px 14px 14px',
          gap: collapsed ? 8 : 8,
        }}
      >
        <div style={collapsed ? styles.brandCenter : styles.brandLeft}>
          <span style={styles.brandMark}>{collapsed ? 'S' : '[ SIDE ]'}</span>
          {!collapsed && <span style={styles.brandSub}>AI Editor</span>}
        </div>
        <button
          type="button"
          style={styles.collapseBtn}
          onClick={() => setCollapsed((prev) => !prev)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? (
            <ChevronsRight size={16} aria-hidden="true" />
          ) : (
            <ChevronsLeft size={16} aria-hidden="true" />
          )}
        </button>
      </div>

      <ul
        style={{
          ...styles.nav,
          padding: collapsed ? '0 10px' : '0 10px',
        }}
        role="list"
      >
        {NAV_ITEMS.map(({ to, icon: Icon, label, end }) => (
          <li key={to}>
            <NavLink
              to={to}
              end={end}
              style={({ isActive }) => ({
                ...styles.link,
                ...(collapsed ? styles.linkCollapsed : {}),
                ...(isActive ? styles.linkActive : {}),
              })}
              title={label}
              aria-label={label}
            >
              <Icon size={16} aria-hidden="true" style={styles.icon} />
              {!collapsed && <span>{label}</span>}
            </NavLink>
          </li>
        ))}
      </ul>

      {!collapsed && (
        <div style={styles.footer}>
          <span style={styles.footerText}>Desktop Studio</span>
        </div>
      )}
    </nav>
  );
}

const styles = {
  sidebar: {
    width: 224,
    minWidth: 224,
    background: colors.background,
    borderRight: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    padding: 0,
    flexShrink: 0,
    transition: 'width 0.22s ease, min-width 0.22s ease',
    overflow: 'hidden',
  },
  brand: {
    display: 'flex',
    alignItems: 'center',
    borderBottom: `1px solid ${colors.border}`,
    marginBottom: 8,
  },
  brandLeft: {
    minWidth: 0,
  },
  brandCenter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandMark: {
    display: 'block',
    fontSize: typography.sizes.base,
    fontWeight: typography.weights.bold,
    letterSpacing: '0.06em',
    color: colors.text,
    fontFamily: typography.monoFamily,
    whiteSpace: 'nowrap',
  },
  brandSub: {
    display: 'block',
    fontSize: typography.sizes.xs,
    color: colors.textMuted,
    marginTop: 2,
    letterSpacing: '0.02em',
    lineHeight: 1.4,
  },
  collapseBtn: {
    width: 28,
    height: 28,
    borderRadius: radii.md,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.textMuted,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    cursor: 'pointer',
  },
  nav: {
    listStyle: 'none',
    flex: 1,
    padding: '0 10px',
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
    lineHeight: 1.4,
    marginBottom: 4,
    transition: 'background 0.12s, color 0.12s',
    whiteSpace: 'nowrap',
  },
  linkCollapsed: {
    justifyContent: 'center',
    padding: '10px 0',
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
    lineHeight: 1.4,
  },
};
