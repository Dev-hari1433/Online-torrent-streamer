import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TorrentFile } from '../types';
import { useTorrentDetails, useDiscoveryState } from '../hooks/useTorrents';
import { useSocket } from '../context/SocketContext';
import { Button } from '../components/UI/Button';
import { Progress } from '../components/UI/Progress';
import { apiService } from '../services/api';
import { ChevronLeft, FileVideo, FileAudio, ArrowRight, Loader, Search, Wifi, Clock, AlertTriangle, RefreshCw } from 'lucide-react';

interface DetailsProps {
  torrentId: string;
  /** Start the main video as soon as the file list is known. */
  autoPlay?: boolean;
  onBack: () => void;
  onNavigate: (view: 'player', params: { torrentId: string; fileId: string; fileName: string; isTranscoding: boolean; initialMode: 'direct' | 'remux' | 'transcode'; duration?: number; traceId: string; playbackActionAt: number }) => void;
}

export const Details: React.FC<DetailsProps> = ({ torrentId, autoPlay, onBack, onNavigate }) => {
  const { data: detailsData, isLoading, isError } = useTorrentDetails(torrentId);
  const { stats } = useSocket();
  const { data: discovery, refetch: refetchDiscovery } = useDiscoveryState(torrentId, !detailsData?.isReady);
  const [isRetrying, setIsRetrying] = useState(false);

  const startPlayback = useCallback((file: TorrentFile) => {
    const playbackActionAt = Date.now();
    const traceId = globalThis.crypto?.randomUUID?.() || `play-${playbackActionAt}-${Math.random().toString(16).slice(2)}`;
    const mode = file.playbackMode || 'direct';
    onNavigate('player', {
      torrentId,
      fileId: file.id,
      fileName: file.name,
      isTranscoding: mode === 'transcode',
      initialMode: mode,
      duration: file.duration,
      traceId,
      playbackActionAt,
    });
  }, [onNavigate, torrentId]);

  // Paste link -> film starts. Season packs still show the list to choose from.
  const autoPlayed = useRef(false);
  useEffect(() => {
    if (!autoPlay || autoPlayed.current || !detailsData?.isReady) return;
    autoPlayed.current = true;
    const videos = detailsData.files.filter((file) => file.mimeType.startsWith('video/')).sort((a, b) => b.size - a.size);
    if (videos.length && (videos.length === 1 || videos[0].size > videos[1].size * 3)) startPlayback(videos[0]);
  }, [autoPlay, detailsData, startPlayback]);

  // Find the live stats for this torrent from websocket
  const liveSession = stats?.sessions?.find((s) => s.id === torrentId);
  // Dashboard messages intentionally omit files; keep the API metadata while
  // overlaying the 500 ms swarm counters from WebSocket.
  const liveDetails = detailsData
    ? { ...detailsData, ...liveSession, files: detailsData.files }
    : liveSession;

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatSpeed = (bytesPerSec: number) => {
    if (bytesPerSec === 0) return '0 B/s';
    const k = 1024;
    const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    const i = Math.floor(Math.log(bytesPerSec) / Math.log(k));
    return parseFloat((bytesPerSec / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
        <Loader className="w-8 h-8 text-primary animate-spin" />
        <p className="text-slate-400 text-sm">Loading torrent file structure...</p>
      </div>
    );
  }

  if (isError || !liveDetails) {
    return (
      <div className="glass p-12 rounded-2xl border border-slate-800 text-center flex flex-col items-center gap-4">
        <p className="text-red-400 font-semibold text-sm">Failed to load torrent session details</p>
        <Button onClick={onBack}>Back to Home</Button>
      </div>
    );
  }

  const isReady = liveDetails.isReady;

  return (
    <div className="flex flex-col gap-6">
      {/* Back action */}
      <div>
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-slate-400 hover:text-white transition-colors text-sm font-semibold focus:outline-none"
        >
          <ChevronLeft className="w-4 h-4" /> Back to Browse
        </button>
      </div>

      {/* Main Stats Summary */}
      <section className="glass p-6 rounded-2xl border border-slate-800/80 flex flex-col md:flex-row justify-between gap-6">
        <div className="flex flex-col gap-2 overflow-hidden flex-1">
          <span className="text-primary font-bold text-xs uppercase tracking-widest">Metadata Loaded</span>
          <h2 className="text-2xl font-extrabold text-white truncate" title={liveDetails.name}>
            {liveDetails.name}
          </h2>
          <span className="text-xs text-slate-400 font-sans">
            Hash: {liveDetails.infoHash || 'Pending resolution'}
          </span>
        </div>

        {/* Live specs details */}
        <div className="flex flex-wrap gap-4 items-center shrink-0">
          <div className="flex flex-col bg-slate-900/50 border border-slate-800/50 rounded-xl px-4 py-2 text-center min-w-[100px]">
            <span className="text-[10px] text-slate-500 font-semibold uppercase">Peers</span>
            <span className="text-sm font-bold text-emerald-400">{liveDetails.numPeers}</span>
          </div>
          <div className="flex flex-col bg-slate-900/50 border border-slate-800/50 rounded-xl px-4 py-2 text-center min-w-[100px]">
            <span className="text-[10px] text-slate-500 font-semibold uppercase">Size</span>
            <span className="text-sm font-bold text-slate-200">{formatBytes(liveDetails.size)}</span>
          </div>
          <div className="flex flex-col bg-slate-900/50 border border-slate-800/50 rounded-xl px-4 py-2 text-center min-w-[100px]">
            <span className="text-[10px] text-slate-500 font-semibold uppercase">Download</span>
            <span className="text-sm font-bold text-primary">{formatSpeed(liveDetails.downloadSpeed)}</span>
          </div>
        </div>
      </section>

      {/* Progress Card */}
      <section className="glass p-6 rounded-2xl border border-slate-800/80 flex flex-col gap-3">
        <div className="flex justify-between items-center text-sm font-semibold text-slate-300">
          <span>Overall Download Progress</span>
          <span>{liveDetails.progress}%</span>
        </div>
        <Progress value={liveDetails.progress} color={liveDetails.progress === 100 ? 'success' : 'primary'} />
      </section>

      {/* Media file list discovery */}
      <section className="flex flex-col gap-4">
        <h3 className="text-lg font-bold text-slate-100">Browse Files</h3>

        {!isReady ? (
          <div className="glass p-6 rounded-2xl border border-slate-800/80 flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <Loader className="w-6 h-6 text-primary animate-spin" />
              <div>
                <p className="text-slate-200 text-sm font-semibold flex items-center gap-2"><Search className="w-4 h-4 text-primary" /> {discovery?.stage || 'Searching for torrent metadata...'}</p>
                <p className="text-slate-500 text-xs">
                  {discovery?.infoHash ? `infoHash ${discovery.infoHash.slice(0,16)}… • ` : ''}
                  {discovery?.elapsedMs ? `${(discovery.elapsedMs/1000).toFixed(1)}s elapsed` : 'Contacting trackers • DHT lookup'} • peers {discovery?.peersConnected ?? liveDetails.numPeers ?? 0}/{discovery?.peersDiscovered ?? 0}
                </p>
              </div>
            </div>
            {discovery && (
              <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Trackers</span><br/><span className="text-slate-200 flex items-center gap-1"><Wifi className="w-3 h-3 text-emerald-400" />{discovery.trackersMerged ?? '-'}</span></div>
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Discovered</span><br/><span className="text-slate-200">{discovery.peersDiscovered ?? 0}</span></div>
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Connected</span><br/><span className="text-slate-200">{discovery.peersConnected ?? 0}</span></div>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                disabled={isRetrying}
                onClick={async ()=>{
                  setIsRetrying(true);
                  try { await apiService.retryDiscovery(torrentId); await refetchDiscovery(); } catch{} finally { setIsRetrying(false); }
                }}
                className="text-xs flex items-center gap-1"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRetrying?'animate-spin':''}`} /> Retry Discovery
              </Button>
              <span className="text-[11px] text-slate-500 flex items-center gap-1"><Clock className="w-3 h-3" /> Stage: {discovery?.stage || 'DISCOVERING_PEERS'}</span>
            </div>
            {discovery?.lastError && (
              <div className="bg-red-950/20 border border-red-900/50 rounded-lg p-3 flex gap-2">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div>
                  <p className="text-xs font-bold text-red-300">{discovery.stage}</p>
                  <p className="text-xs text-red-400">{discovery.lastError}</p>
                  <p className="text-[11px] text-slate-500 mt-1">Multiple trackers + DHT tried. If Docker, ensure UDP/WSS outbound allowed.</p>
                </div>
              </div>
            )}
          </div>
        ) : liveDetails.files.length === 0 ? (
          <div className="glass p-8 rounded-2xl border border-slate-800/80 text-center">
            <p className="text-slate-400 text-sm">This torrent contains no video or audio that can be played</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {liveDetails.files.map((file) => {
              const isVideo = file.mimeType.startsWith('video/');
              const isAudio = file.mimeType.startsWith('audio/');
              const isStreamable = isVideo || isAudio;
              const mode = (file as any).playbackMode || (isVideo && !file.isPlayable ? 'transcode' : isVideo && (file as any).container && !['mp4','webm'].includes((file as any).container) ? 'remux' : 'direct');
              const isFully = (file as any).availability === 'fully_available' || liveDetails.progress===100;
              const dur = (file as any).duration;
              const formatDur = (s:number)=> {
                if(!s) return '';
                const h=Math.floor(s/3600), m=Math.floor((s%3600)/60), sec=Math.floor(s%60);
                return h>0? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`: `${m}:${String(sec).padStart(2,'0')}`;
              };
              return (
                <div
                  key={file.id}
                  className={`glass p-4 rounded-xl border flex items-center justify-between gap-4 transition-all duration-200 ${
                    isStreamable ? 'border-slate-800/50 hover:border-slate-700/50 bg-slate-900/10' : 'bg-slate-900/5 opacity-60 border-slate-800/20'
                  }`}
                >
                  <div className="flex items-center gap-3 overflow-hidden">
                    <div className="p-2.5 bg-slate-900 rounded-lg text-slate-400 shrink-0">
                      {isAudio ? <FileAudio className="w-5 h-5" /> : <FileVideo className="w-5 h-5" />}
                    </div>
                    <div className="flex flex-col gap-1 overflow-hidden">
                      <span className="text-slate-200 text-sm font-semibold truncate" title={file.name}>
                        {file.name}
                      </span>
                      <span className="text-xs text-slate-400 font-sans flex flex-wrap gap-2 items-center">
                        <span>Size: {formatBytes(file.size)}</span>
                        <span>• {(file as any).container?.toUpperCase() || file.mimeType.split('/')[1]?.toUpperCase() || 'File'}</span>
                        {(file as any).width && <span>• {(file as any).width}x{(file as any).height} {(file as any).videoCodec||''}</span>}
                        {dur ? <span className="text-emerald-400 font-mono">• {formatDur(dur)} Full Timeline</span> : <span className="text-amber-400">• Resolving timeline…</span>}
                        {dur && isFully && <span className="px-1.5 py-0.5 rounded bg-blue-500/10 border border-blue-500/20 text-blue-400 text-[10px] font-bold uppercase">Fully Cached</span>}
                      </span>
                    </div>
                  </div>

                  {isStreamable ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`hidden lg:inline-block px-2.5 py-1 rounded border text-[10px] font-bold uppercase ${mode==='direct'?'bg-emerald-500/10 border-emerald-500/20 text-emerald-400':mode==='remux'?'bg-amber-500/10 border-amber-500/20 text-amber-400':'bg-red-500/10 border-red-500/20 text-red-400'}`}>{mode}</span>
                      {isFully && <span className="hidden sm:inline-block px-2 py-1 rounded bg-blue-500/10 border border-blue-500/20 text-blue-400 text-[10px] font-bold uppercase">Instant Seek</span>}
                      <Button
                        onClick={() => startPlayback(file)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-slate-900 border border-slate-700/50 text-slate-200 hover:bg-primary hover:text-white hover:border-transparent transition-all"
                      >
                        <span>Stream</span> <ArrowRight className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <span className="text-xs text-slate-500 shrink-0 font-medium">Non-media File</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
