import React, { useEffect } from 'react';
import { HashRouter, Routes, Route, useNavigate } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import Dashboard from './views/Dashboard';
import Library from './views/Library';
import ImportVod from './views/ImportVod';
import Settings from './views/Settings';
import HighlightReviewWorkspace from './views/HighlightReviewWorkspace';

function AppShell() {
  const navigate = useNavigate();

  useEffect(() => {
    // Wire File > Import VOD menu item to navigate to the import view.
    if (!window.electronAPI) return;
    const cleanup = window.electronAPI.onMenuImportVod(() => navigate('/import'));
    return cleanup;
  }, [navigate]);

  return (
    <div style={styles.shell}>
      <Sidebar />
      <main style={styles.main} role="main">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/library" element={<Library />} />
          <Route path="/review" element={<HighlightReviewWorkspace />} />
          <Route path="/import" element={<ImportVod />} />
          <Route path="/settings" element={<Settings />} />
        </Routes>
      </main>
    </div>
  );
}

const styles = {
  shell: {
    display: 'flex',
    height: '100vh',
    overflow: 'hidden',
    background: '#0a0a0a',
  },
  main: {
    flex: 1,
    overflow: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
};

export default function App() {
  return (
    <HashRouter>
      <AppShell />
    </HashRouter>
  );
}
