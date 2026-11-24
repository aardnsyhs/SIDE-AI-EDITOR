import React from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, Library, Upload, Settings, Film } from 'lucide-react';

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
        <span style={styles.footerText}>Phase 3A</span>
      </div>
    </nav>
  );
}

const styles = {
  sidebar: {
    width: 200,
    minWidth: 200,
    background: '#111111',
    borderRight: '1px solid #1f1f1f',
    display: 'flex',
    flexDirection: 'column',
    padding: '0',
    flexShrink: 0,
  },
  brand: {
    padding: '20px 16px 16px',
    borderBottom: '1px solid #1f1f1f',
    marginBottom: 8,
  },
  brandMark: {
    display: 'block',
    fontSize: 13,
    fontWeight: 700,
    letterSpacing: '0.08em',
    color: '#ffffff',
    fontFamily: 'monospace',
  },
  brandSub: {
    display: 'block',
    fontSize: 11,
    color: '#555',
    marginTop: 2,
    letterSpacing: '0.03em',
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
    borderRadius: 6,
    fontSize: 13,
    color: '#888',
    textDecoration: 'none',
    marginBottom: 2,
    transition: 'background 0.1s, color 0.1s',
  },
  linkActive: {
    background: '#1a2a3a',
    color: '#60a5fa',
  },
  icon: {
    flexShrink: 0,
  },
  footer: {
    padding: '12px 16px',
    borderTop: '1px solid #1a1a1a',
  },
  footerText: {
    fontSize: 10,
    color: '#333',
    fontFamily: 'monospace',
    letterSpacing: '0.05em',
  },
};
