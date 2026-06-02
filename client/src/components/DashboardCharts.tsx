import React, { useEffect, useState } from 'react';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { TorrentSession } from '../types';

interface DashboardChartsProps {
  sessions: TorrentSession[];
}

interface HistoryPoint {
  time: string;
  downloadSpeed: number; // in MB/s
  uploadSpeed: number;   // in MB/s
  peers: number;
}

export const DashboardCharts: React.FC<DashboardChartsProps> = ({ sessions }) => {
  const [history, setHistory] = useState<HistoryPoint[]>([]);

  // Collect history data points incrementally as updates arrive
  useEffect(() => {
    // Sum stats across all active torrent sessions
    const totalDlSpeed = sessions.reduce((acc, s) => acc + s.downloadSpeed, 0);
    const totalUlSpeed = sessions.reduce((acc, s) => acc + s.uploadSpeed, 0);
    const totalPeers = sessions.reduce((acc, s) => acc + s.numPeers, 0);

    const now = new Date();
    const timeLabel = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;

    const newPoint: HistoryPoint = {
      time: timeLabel,
      // Convert to MB/s for readability
      downloadSpeed: Number((totalDlSpeed / (1024 * 1024)).toFixed(2)),
      uploadSpeed: Number((totalUlSpeed / (1024 * 1024)).toFixed(2)),
      peers: totalPeers,
    };

    setHistory((prev) => {
      // Keep last 30 data points (representing last 30 seconds of activity)
      const updated = [...prev, newPoint];
      if (updated.length > 30) {
        return updated.slice(updated.length - 30);
      }
      return updated;
    });
  }, [sessions]);

  // Fallback if no history yet
  const chartData = history.length > 0 ? history : [
    { time: '00:00:00', downloadSpeed: 0, uploadSpeed: 0, peers: 0 }
  ];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 w-full">
      {/* Download / Upload Speed Chart */}
      <div className="glass p-6 rounded-2xl border border-slate-800/80 flex flex-col gap-4">
        <div>
          <h3 className="text-lg font-bold text-slate-100">Network Bandwidth</h3>
          <p className="text-xs text-slate-400">Real-time throughput in Megabytes per second (MB/s)</p>
        </div>

        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
              <defs>
                <linearGradient id="colorDl" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#e50914" stopOpacity={0.4}/>
                  <stop offset="95%" stopColor="#e50914" stopOpacity={0.0}/>
                </linearGradient>
                <linearGradient id="colorUl" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#38bdf8" stopOpacity={0.4}/>
                  <stop offset="95%" stopColor="#38bdf8" stopOpacity={0.0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" opacity={0.3} />
              <XAxis dataKey="time" stroke="#64748b" fontSize={10} tickLine={false} />
              <YAxis stroke="#64748b" fontSize={10} tickLine={false} />
              <Tooltip
                contentStyle={{ backgroundColor: '#0f1115', borderColor: '#1e293b', borderRadius: '12px' }}
                labelClassName="text-slate-400 font-medium text-xs"
              />
              <Area
                type="monotone"
                name="Download Speed"
                dataKey="downloadSpeed"
                stroke="#e50914"
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#colorDl)"
              />
              <Area
                type="monotone"
                name="Upload Speed"
                dataKey="uploadSpeed"
                stroke="#38bdf8"
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#colorUl)"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Peers Connection History Chart */}
      <div className="glass p-6 rounded-2xl border border-slate-800/80 flex flex-col gap-4">
        <div>
          <h3 className="text-lg font-bold text-slate-100">BitTorrent Swarm Connections</h3>
          <p className="text-xs text-slate-400">Total active peer connections across all torrent sessions</p>
        </div>

        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
              <defs>
                <linearGradient id="colorPeers" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#10b981" stopOpacity={0.4}/>
                  <stop offset="95%" stopColor="#10b981" stopOpacity={0.0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" opacity={0.3} />
              <XAxis dataKey="time" stroke="#64748b" fontSize={10} tickLine={false} />
              <YAxis stroke="#64748b" fontSize={10} tickLine={false} />
              <Tooltip
                contentStyle={{ backgroundColor: '#0f1115', borderColor: '#1e293b', borderRadius: '12px' }}
                labelClassName="text-slate-400 font-medium text-xs"
              />
              <Area
                type="monotone"
                name="Swarm Peers"
                dataKey="peers"
                stroke="#10b981"
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#colorPeers)"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
};
