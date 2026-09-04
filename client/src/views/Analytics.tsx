import React from 'react';
import { useSocket } from '../context/SocketContext';
import { DashboardCharts } from '../components/DashboardCharts';
import { Activity, Download, Upload, Cpu, Users, HardDrive } from 'lucide-react';

export const Analytics: React.FC = () => {
  const { stats, connected } = useSocket();

  const sessions = stats?.sessions || [];
  
  // Computations
  const totalDownloadSpeed = sessions.reduce((acc, s) => acc + s.downloadSpeed, 0);
  const totalUploadSpeed = sessions.reduce((acc, s) => acc + s.uploadSpeed, 0);
  const totalPeers = sessions.reduce((acc, s) => acc + s.numPeers, 0);

  const formatSpeed = (bytesPerSec: number) => {
    if (bytesPerSec === 0) return '0 B/s';
    const k = 1024;
    const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    const i = Math.floor(Math.log(bytesPerSec) / Math.log(k));
    return parseFloat((bytesPerSec / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const cachePercent = stats?.cache?.percentage || 0;
  const cacheUsed = stats?.cache?.usedBytes || 0;
  const cacheLimit = stats?.cache?.limitBytes || 0;

  return (
    <div className="flex flex-col gap-8">
      {/* Top Section */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-extrabold text-slate-100 flex items-center gap-2">
            <Activity className="w-6 h-6 text-emerald-400" /> Real-time Platform Analytics
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Monitor active bandwidth throughput, peer connections, and disk cache occupancy.
          </p>
        </div>
      </div>

      {/* Grid of Metric Cards */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Total Download */}
        <div className="glass p-5 rounded-2xl border border-slate-800/80 flex flex-col gap-2">
          <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5">
            <Download className="w-3.5 h-3.5 text-primary" /> Download Speed
          </span>
          <span className="text-xl md:text-2xl font-extrabold text-slate-200">
            {formatSpeed(totalDownloadSpeed)}
          </span>
          <span className="text-[10px] text-slate-500">Across {sessions.length} active session(s)</span>
        </div>

        {/* Total Upload */}
        <div className="glass p-5 rounded-2xl border border-slate-800/80 flex flex-col gap-2">
          <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5">
            <Upload className="w-3.5 h-3.5 text-accent" /> Upload Speed
          </span>
          <span className="text-xl md:text-2xl font-extrabold text-slate-200">
            {formatSpeed(totalUploadSpeed)}
          </span>
          <span className="text-[10px] text-slate-500">Seeding back to BitTorrent</span>
        </div>

        {/* Total Peers */}
        <div className="glass p-5 rounded-2xl border border-slate-800/80 flex flex-col gap-2">
          <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-emerald-400" /> Connected Peers
          </span>
          <span className="text-xl md:text-2xl font-extrabold text-slate-200">{totalPeers}</span>
          <span className="text-[10px] text-slate-500">Active peer swarm nodes</span>
        </div>

        {/* Disk cache */}
        <div className="glass p-5 rounded-2xl border border-slate-800/80 flex flex-col gap-2">
          <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5">
            <HardDrive className="w-3.5 h-3.5 text-sky-400" /> Cache Occupied
          </span>
          <span className="text-xl md:text-2xl font-extrabold text-slate-200">{cachePercent}%</span>
          <span className="text-[10px] text-slate-500 truncate">
            {formatBytes(cacheUsed)} of {formatBytes(cacheLimit)}
          </span>
        </div>
      </section>

      {/* Dynamic charts component */}
      <section className="flex flex-col gap-4">
        <h3 className="text-lg font-bold text-slate-100">Live Statistics Timeline</h3>
        {connected ? (
          <DashboardCharts sessions={sessions} />
        ) : (
          <div className="glass p-12 rounded-2xl border border-slate-800 text-center flex flex-col items-center justify-center gap-2">
            <Cpu className="w-8 h-8 text-slate-600 animate-pulse" />
            <p className="text-slate-400 text-sm font-semibold">Websocket Stream Offline</p>
            <p className="text-slate-500 text-xs">Waiting for websocket connections to refresh chart grids.</p>
          </div>
        )}
      </section>
    </div>
  );
};
