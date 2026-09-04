import React, { createContext, useContext, useEffect, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { LiveStatsPayload } from '../types';

interface SocketContextProps {
  socket: Socket | null;
  stats: LiveStatsPayload | null;
  connected: boolean;
  playerStats: Record<string, any>;
  joinPlayer: (torrentId: string) => void;
  leavePlayer: (torrentId: string) => void;
}

const SocketContext = createContext<SocketContextProps>({
  socket: null,
  stats: null,
  connected: false,
  playerStats: {},
  joinPlayer: () => {},
  leavePlayer: () => {},
});

export const useSocket = () => useContext(SocketContext);

export const SocketProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [stats, setStats] = useState<LiveStatsPayload | null>(null);
  const [connected, setConnected] = useState(false);
  const [playerStats, setPlayerStats] = useState<Record<string, any>>({});

  useEffect(() => {
    // Port 5000 is where the Express and Socket.IO server is running by default
    const socketUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000';
    const socketInstance = io(socketUrl, {
      transports: ['websocket'],
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
    });

    socketInstance.on('connect', () => {
      console.log('[WebSocket] Connected to stats stream');
      setConnected(true);
    });

    socketInstance.on('stats', (payload: any) => {
      // Compat: server now sends compact sessions; normalize to LiveStatsPayload
      // Prefer sessionsFull if present for Details page that needs files[]
      const normalized: LiveStatsPayload = {
        sessions: payload.sessionsFull || payload.sessions,
        cache: payload.cache,
        timestamp: payload.timestamp,
      };
      // Also keep compact for header
      (normalized as any).compact = payload.sessions;
      setStats(normalized);
    });

    socketInstance.on('player-stats', (payload: any) => {
      setPlayerStats(prev => ({ ...prev, [payload.torrentId]: payload.session }));
    });

    socketInstance.on('disconnect', () => {
      console.log('[WebSocket] Disconnected from stats stream');
      setConnected(false);
    });

    setSocket(socketInstance);

    return () => {
      socketInstance.disconnect();
    };
  }, []);

  const joinPlayer = (torrentId: string) => {
    if (socket) socket.emit('join-player', torrentId);
  };
  const leavePlayer = (torrentId: string) => {
    if (socket) socket.emit('leave-player', torrentId);
  };

  return (
    <SocketContext.Provider value={{ socket, stats, connected, playerStats, joinPlayer, leavePlayer }}>
      {children}
    </SocketContext.Provider>
  );
};
