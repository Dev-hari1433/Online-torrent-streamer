import React, { useState } from 'react';
import { AppLayout } from './layouts/AppLayout';
import { Home } from './pages/Home';
import { Details } from './pages/Details';
import { Player } from './pages/Player';
import { Analytics } from './pages/Analytics';
import { ToastProvider } from './components/UI/Toast';

type View = 'home' | 'details' | 'player' | 'analytics';

interface ViewParams {
  torrentId?: string;
  fileId?: string;
  fileName?: string;
  isTranscoding?: boolean;
  duration?: number;
}

const App: React.FC = () => {
  const [activeView, setActiveView] = useState<View>('home');
  const [viewParams, setViewParams] = useState<ViewParams>({});

  const handleNavigate = (newView: View, params: ViewParams = {}) => {
    setViewParams(params);
    setActiveView(newView);
  };

  const handleTabChange = (tab: 'home' | 'analytics') => {
    setActiveView(tab);
    setViewParams({});
  };

  const renderView = () => {
    switch (activeView) {
      case 'home':
        return <Home onNavigate={(v, p) => handleNavigate(v, p)} />;
      case 'details':
        return (
          <Details
            torrentId={viewParams.torrentId || ''}
            onBack={() => handleNavigate('home')}
            onNavigate={(v, p) => handleNavigate(v, p)}
          />
        );
      case 'player':
        return (
          <Player
            torrentId={viewParams.torrentId || ''}
            fileId={viewParams.fileId || ''}
            fileName={viewParams.fileName || ''}
            isTranscoding={!!viewParams.isTranscoding}
            duration={viewParams.duration}
            onBack={() => handleNavigate('details', { torrentId: viewParams.torrentId })}
          />
        );
      case 'analytics':
        return <Analytics />;
      default:
        return <Home onNavigate={(v, p) => handleNavigate(v, p)} />;
    }
  };

  // Maps navigation tabs in Header to general Views
  const layoutTab = activeView === 'analytics' ? 'analytics' : 'home';

  return (
    <ToastProvider>
      <AppLayout activeTab={layoutTab} onTabChange={handleTabChange}>
        {renderView()}
      </AppLayout>
    </ToastProvider>
  );
};

export default App;
