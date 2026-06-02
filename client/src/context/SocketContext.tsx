import React, { createContext, useContext, useEffect, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { LiveStatsPayload } from '../types';

interface SocketContextProps {
  socket: Socket | null;
  stats: LiveStatsPayload | null;
  connected: boolean;
}

const SocketContext = createContext<SocketContextProps>({
  socket: null,
  stats: null,
  connected: false,
});

export const useSocket = () => useContext(SocketContext);

export const SocketProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [stats, setStats] = useState<LiveStatsPayload | null>(null);
  const [connected, setConnected] = useState(false);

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

    socketInstance.on('stats', (payload: LiveStatsPayload) => {
      setStats(payload);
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

  return (
    <SocketContext.Provider value={{ socket, stats, connected }}>
      {children}
    </SocketContext.Provider>
  );
};
