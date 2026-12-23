import React, { useState } from 'react';
import { AppLayout } from './layouts/AppLayout';
import { Home } from './views/Home';
import { Details } from './views/Details';
import { Player } from './views/Player';
import { Analytics } from './views/Analytics';
import { ToastProvider } from './components/UI/Toast';

type View = 'home' | 'details' | 'player' | 'analytics';

interface ViewParams {
  torrentId?: string;
  fileId?: string;
  fileName?: string;
  isTranscoding?: boolean;
  initialMode?: 'direct' | 'remux' | 'transcode';
  duration?: number;
  traceId?: string;
  playbackActionAt?: number;
  autoPlay?: boolean;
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
            autoPlay={!!viewParams.autoPlay}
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
            initialMode={viewParams.initialMode}
            duration={viewParams.duration}
            traceId={viewParams.traceId}
            playbackActionAt={viewParams.playbackActionAt}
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
