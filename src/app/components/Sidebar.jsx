import React, { useEffect, useState } from 'react';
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
  Keyboard,
  X,
} from 'lucide-react';
import { colors, radii, typography } from '../theme';

// Workflow order: masuk -> import -> koleksi -> review -> style ->
// penyimpanan -> pengaturan.
const NAV_ITEMS = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard', end: true },
  { to: '/import', icon: Upload, label: 'Import VOD' },
  { to: '/library', icon: Library, label: 'Koleksi VOD' },
  { to: '/review', icon: Film, label: 'Highlight Review' },
  { to: '/style-reference', icon: Sparkles, label: 'Style Referensi' },
  { to: '/storage', icon: HardDrive, label: 'Penyimpanan' },
  { to: '/settings', icon: Settings, label: 'Pengaturan' },
];

// Only shortcuts that actually exist (Electron menu accelerators in
// electron/main.js). Review-page keys are contextual, not global, so
// they are not promised here.
const SHORTCUTS = [
  { keys: 'Ctrl+O', action: 'Import VOD (menu File)' },
  { keys: 'Ctrl+= / Ctrl+-', action: 'Perbesar / perkecil tampilan' },
  { keys: 'Ctrl+0', action: 'Reset zoom tampilan' },
  { keys: 'Esc', action: 'Tutup dialog ini' },
];

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);

  useEffect(() => {
    if (!showShortcuts) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setShowShortcuts(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showShortcuts]);

  return (
    <nav
      style={{
        ...styles.sidebar,
        width: collapsed ? 70 : 224,
        minWidth: collapsed ? 70 : 224,
      }}
      aria-label="Navigasi aplikasi"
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
          aria-label={collapsed ? 'Perluas sidebar' : 'Ciutkan sidebar'}
          title={collapsed ? 'Perluas sidebar' : 'Ciutkan sidebar'}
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

      <div style={styles.footer}>
        <button
          type="button"
          style={{ ...styles.shortcutBtn, ...(collapsed ? styles.shortcutBtnCollapsed : {}) }}
          onClick={() => setShowShortcuts(true)}
          aria-haspopup="dialog"
          title="Pintasan keyboard"
        >
          <Keyboard size={15} aria-hidden="true" />
          {!collapsed && <span>Pintasan keyboard</span>}
        </button>
        {!collapsed && <span style={styles.footerText}>Desktop Studio</span>}
      </div>

      {showShortcuts && (
        <div
          style={styles.overlay}
          role="presentation"
          onClick={() => setShowShortcuts(false)}
        >
          <div
            style={styles.dialog}
            role="dialog"
            aria-modal="true"
            aria-label="Pintasan keyboard"
            onClick={(e) => e.stopPropagation()}
          >
            <div style={styles.dialogHead}>
              <b>Pintasan keyboard</b>
              <button
                type="button"
                style={styles.collapseBtn}
                onClick={() => setShowShortcuts(false)}
                aria-label="Tutup pintasan keyboard"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            {SHORTCUTS.map((row) => (
              <div key={row.keys} style={styles.shortcutRow}>
                <kbd style={styles.kbd}>{row.keys}</kbd>
                <span>{row.action}</span>
              </div>
            ))}
          </div>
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
    padding: '12px 10px',
    borderTop: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  shortcutBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    padding: '8px 10px',
    borderRadius: radii.md,
    border: 'none',
    background: 'transparent',
    color: colors.textMuted,
    fontSize: typography.sizes.base,
    fontWeight: typography.weights.medium,
    textAlign: 'left',
    whiteSpace: 'nowrap',
  },
  shortcutBtnCollapsed: { justifyContent: 'center', padding: '8px 0' },
  overlay: {
    position: 'fixed',
    inset: 0,
    background: 'rgba(0, 0, 0, 0.6)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 50,
  },
  dialog: {
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.lg,
    padding: 18,
    width: 360,
    maxWidth: '90vw',
    color: colors.text,
    fontSize: typography.sizes.base,
  },
  dialogHead: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  shortcutRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 16,
    padding: '8px 0',
    borderTop: `1px solid ${colors.border}`,
    color: colors.textSecondary,
  },
  kbd: {
    fontFamily: typography.monoFamily,
    fontSize: typography.sizes.sm,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: radii.sm,
    padding: '2px 8px',
    color: colors.text,
    whiteSpace: 'nowrap',
  },
  footerText: {
    fontSize: typography.sizes.xs,
    color: colors.textMuted,
    fontFamily: typography.monoFamily,
    letterSpacing: '0.03em',
    lineHeight: 1.4,
  },
};
