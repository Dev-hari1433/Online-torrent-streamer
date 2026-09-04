import React from 'react';
import { useSocket } from '../context/SocketContext';
import { Activity, HardDrive, Wifi, WifiOff } from 'lucide-react';

interface AppLayoutProps {
  children: React.ReactNode;
  activeTab: 'home' | 'analytics';
  onTabChange: (tab: 'home' | 'analytics') => void;
}

export const AppLayout: React.FC<AppLayoutProps> = ({ children, activeTab, onTabChange }) => {
  const { stats, connected } = useSocket();

  const formatBytes = (bytes: number, decimals = 2) => {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  const cachePercent = stats?.cache?.percentage || 0;
  const cacheUsed = stats?.cache?.usedBytes || 0;
  const cacheLimit = stats?.cache?.limitBytes || 0;

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      {/* Immersive Header bar */}
      <header className="sticky top-0 z-40 bg-background/80 backdrop-blur-md border-b border-slate-900/80 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-8">
          <div className="flex items-center gap-2 cursor-pointer select-none" onClick={() => onTabChange('home')}>
            <img src="/logo-mark.svg" alt="Lumora" className="w-9 h-9 rounded-xl shadow-lg" />
            <span className="font-extrabold text-lg tracking-wider text-slate-100 font-sans">
              LUM<span className="text-transparent bg-clip-text" style={{backgroundImage:'linear-gradient(90deg,#ff2e55,#ffb84d)'}}>O</span>RA
            </span>
            <span className="hidden sm:inline text-[10px] tracking-[0.28em] font-semibold text-slate-500 ml-1">CINEMATIC STREAM</span>
          </div>

          {/* Navigation Items */}
          <nav className="hidden md:flex items-center gap-1">
            <button
              onClick={() => onTabChange('home')}
              className={`px-4 py-2 text-sm font-semibold rounded-lg transition-all duration-200 ${
                activeTab === 'home'
                  ? 'bg-slate-900 text-white border border-slate-800'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/30'
              }`}
            >
              Browse Torrents
            </button>
            <button
              onClick={() => onTabChange('analytics')}
              className={`px-4 py-2 text-sm font-semibold rounded-lg transition-all duration-200 flex items-center gap-1.5 ${
                activeTab === 'analytics'
                  ? 'bg-slate-900 text-white border border-slate-800'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/30'
              }`}
            >
              <Activity className="w-4 h-4 text-emerald-400" />
              Live Dashboard
            </button>
          </nav>
        </div>

        {/* Global Connection & Cache Indicators */}
        <div className="flex items-center gap-6">
          {/* Cache Status Gauge */}
          {stats && (
            <div className="hidden lg:flex items-center gap-3">
              <div className="flex flex-col items-end text-xs">
                <span className="text-slate-400 flex items-center gap-1">
                  <HardDrive className="w-3.5 h-3.5" /> Disk Cache Usage
                </span>
                <span className="text-slate-200 font-medium font-sans">
                  {formatBytes(cacheUsed)} / {formatBytes(cacheLimit)} ({cachePercent}%)
                </span>
              </div>
              <div className="w-20 bg-slate-800 h-2 rounded-full overflow-hidden border border-slate-700/30">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${
                    cachePercent > 90
                      ? 'bg-primary'
                      : cachePercent > 70
                      ? 'bg-amber-500'
                      : 'bg-accent'
                  }`}
                  style={{ width: `${cachePercent}%` }}
                />
              </div>
            </div>
          )}

          {/* Connection Indicator */}
          <div className="flex items-center gap-2">
            {connected ? (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-950/40 border border-emerald-900/50 text-emerald-400 text-xs font-semibold select-none">
                <Wifi className="w-3.5 h-3.5 animate-pulse" />
                <span>Streaming Live</span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-red-950/40 border border-red-900/50 text-red-400 text-xs font-semibold select-none">
                <WifiOff className="w-3.5 h-3.5" />
                <span>Reconnecting...</span>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-6 md:p-8 flex flex-col gap-8">
        {children}
      </main>

      {/* Footer bar */}
      <footer className="border-t border-slate-900/80 py-6 text-center text-xs text-slate-500 flex flex-col items-center gap-2">
        <div className="flex items-center gap-2">
          <img src="/logo-mark.svg" alt="Lumora" className="w-5 h-5 rounded-md" />
          <span className="font-semibold tracking-widest text-slate-400">LUMORA</span>
          <span className="text-slate-600">•</span>
          <span>Premium Cinematic Streaming</span>
        </div>
        <p>© 2026 LUMORA. Luminous speed • Crafted for cinema.</p>
      </footer>
    </div>
  );
};
