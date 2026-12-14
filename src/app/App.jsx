import React, { useEffect } from 'react';
import { HashRouter, Routes, Route, useNavigate } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import Dashboard from './views/Dashboard';
import Library from './views/Library';
import ImportVod from './views/ImportVod';
import Settings from './views/Settings';
import HighlightReviewWorkspace from './views/HighlightReviewWorkspace';
import StyleReference from './views/StyleReference';
import Storage from './views/Storage';
import ReviewErrorBoundary from './components/ReviewErrorBoundary';
import { onMenuImportVod } from './utils/electronClient';
import { Toaster } from './components/ui/sonner';
import { colors } from './theme';

function AppShell() {
  const navigate = useNavigate();

  useEffect(() => {
    // Wire File > Import VOD menu item to navigate to the import view.
    return onMenuImportVod(() => navigate('/import'));
  }, [navigate]);

  return (
    <div style={styles.shell}>
      <Sidebar />
      <main style={styles.main} role="main">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/library" element={<Library />} />
          <Route
            path="/review"
            element={(
              <ReviewErrorBoundary>
                <HighlightReviewWorkspace />
              </ReviewErrorBoundary>
            )}
          />
          <Route path="/style-reference" element={<StyleReference />} />
          <Route path="/storage" element={<Storage />} />
          <Route path="/import" element={<ImportVod />} />
          <Route path="/settings" element={<Settings />} />
        </Routes>
      </main>
      <Toaster richColors closeButton position="bottom-right" />
    </div>
  );
}

const styles = {
  shell: {
    display: 'flex',
    height: '100vh',
    maxWidth: '100vw',
    overflow: 'hidden',
    background: colors.background,
  },
  main: {
    flex: 1,
    minWidth: 0,
    overflowY: 'auto',
    overflowX: 'hidden',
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
