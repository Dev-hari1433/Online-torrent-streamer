'use client';

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { LiveStatsPayload } from '../types';

interface SocketContextProps {
  socket: WebSocket | null;
  stats: LiveStatsPayload | null;
  connected: boolean;
  playerStats: Record<string, unknown>;
  joinPlayer: (torrentId: string) => void;
  leavePlayer: (torrentId: string) => void;
}

const SocketContext = createContext<SocketContextProps>({
  socket: null,
  stats: null,
  connected: false,
  playerStats: {},
  joinPlayer: () => undefined,
  leavePlayer: () => undefined,
});

export const useSocket = () => useContext(SocketContext);

function getWebSocketUrl(): string {
  const configured = process.env.NEXT_PUBLIC_WS_URL
    || (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000')
    || window.location.origin;
  const url = new URL(configured);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = process.env.NEXT_PUBLIC_WS_PATH || '/ws';
  url.search = '';
  return url.toString();
}

export const SocketProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [stats, setStats] = useState<LiveStatsPayload | null>(null);
  const [connected, setConnected] = useState(false);
  const [playerStats, setPlayerStats] = useState<Record<string, unknown>>({});
  const desiredRooms = useRef(new Set<string>());
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = () => {
      if (stopped) return;
      const client = new WebSocket(getWebSocketUrl());
      socketRef.current = client;
      setSocket(client);

      client.addEventListener('open', () => {
        attempt = 0;
        setConnected(true);
        for (const torrentId of desiredRooms.current) {
          client.send(JSON.stringify({ type: 'subscribe', torrentId }));
        }
      });
      client.addEventListener('message', (event) => {
        try {
          const payload = JSON.parse(String(event.data));
          if (payload.type === 'stats') {
            setStats({ sessions: payload.sessions || [], cache: payload.cache, timestamp: payload.timestamp });
          } else if (payload.type === 'player-stats' && payload.torrentId) {
            setPlayerStats((previous) => ({ ...previous, [payload.torrentId]: payload.session }));
          }
        } catch (error) {
          console.warn('[WebSocket] Invalid telemetry message', error);
        }
      });
      client.addEventListener('close', () => {
        if (socketRef.current === client) socketRef.current = null;
        setConnected(false);
        if (!stopped) {
          const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt++, 5));
          retryTimer = setTimeout(connect, delay);
        }
      });
      client.addEventListener('error', () => client.close());
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      socketRef.current?.close(1000, 'Page closed');
      socketRef.current = null;
    };
  }, []);

  const joinPlayer = useCallback((torrentId: string) => {
    desiredRooms.current.add(torrentId);
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: 'subscribe', torrentId }));
    }
  }, []);

  const leavePlayer = useCallback((torrentId: string) => {
    desiredRooms.current.delete(torrentId);
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: 'unsubscribe', torrentId }));
    }
    setPlayerStats((previous) => {
      const next = { ...previous };
      delete next[torrentId];
      return next;
    });
  }, []);

  return (
    <SocketContext.Provider value={{ socket, stats, connected, playerStats, joinPlayer, leavePlayer }}>
      {children}
    </SocketContext.Provider>
  );
};
