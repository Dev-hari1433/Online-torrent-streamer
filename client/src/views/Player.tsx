import React, { useState, useEffect } from 'react';
import { useTorrentSubtitles, usePlaybackInfo } from '../hooks/useTorrents';
import { ModernPlayer } from '../components/ModernPlayer';
import { ChevronLeft, Info, HelpCircle } from 'lucide-react';
import { useSocket } from '../context/SocketContext';

import { ErrorBoundary } from '../components/ErrorBoundary';

interface PlayerProps {
  torrentId: string;
  fileId: string;
  fileName: string;
  isTranscoding: boolean;
  initialMode?: 'direct' | 'remux' | 'transcode';
  duration?: number;
  traceId?: string;
  playbackActionAt?: number;
  onBack: () => void;
}

export const Player: React.FC<PlayerProps> = ({
  torrentId,
  fileId,
  fileName,
  isTranscoding,
  initialMode,
  duration,
  traceId,
  playbackActionAt,
  onBack,
}) => {
  const { data: subtitles = [] } = useTorrentSubtitles(torrentId);
  const { data: playback } = usePlaybackInfo(torrentId, fileId, traceId, playbackActionAt);
  const { joinPlayer, leavePlayer } = useSocket();
  const [isTheater, setIsTheater] = useState(false);
  useEffect(() => { joinPlayer(torrentId); return () => leavePlayer(torrentId); }, [torrentId]);
  const decision = (playback?.playbackMode as any) || (isTranscoding ? 'remux' : 'direct');
  const probe = playback?.probe;
  const availability = playback?.availability;

  return (
    <div className="flex flex-col gap-6">
      {/* Back navigation */}
      {!isTheater && (
        <div>
          <button
            onClick={onBack}
            className="flex items-center gap-1.5 text-slate-400 hover:text-white transition-colors text-sm font-semibold focus:outline-none"
          >
            <ChevronLeft className="w-4 h-4" /> Back to Files List
          </button>
        </div>
      )}

      {/* Video Title Header */}
      {!isTheater && (
        <div>
          <h2 className="text-xl md:text-2xl font-extrabold text-white truncate" title={fileName}>
            {fileName}
          </h2>
          <p className="text-xs text-slate-400 mt-1 flex items-center gap-2 flex-wrap">
            <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase tracking-wider ${decision==='direct'?'bg-emerald-500/10 border-emerald-500/30 text-emerald-400':decision==='remux'?'bg-amber-500/10 border-amber-500/30 text-amber-400':'bg-primary/10 border-primary/30 text-red-400'}`}>{decision}</span>
            {availability==='fully_available' && <span className="px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase tracking-wider bg-blue-500/10 border-blue-500/30 text-blue-400">Fully Cached</span>}
            {playback?.duration && <span className="px-2 py-0.5 rounded-full border text-[10px] font-mono bg-slate-800 border-slate-700 text-slate-300">{Math.floor(playback.duration/3600)>0? `${Math.floor(playback.duration/3600)}:${String(Math.floor(playback.duration%3600/60)).padStart(2,'0')}:${String(Math.floor(playback.duration%60)).padStart(2,'0')}`: `${Math.floor(playback.duration/60)}:${String(Math.floor(playback.duration%60)).padStart(2,'0')}`} • Full Timeline</span>}
            <span>{probe ? `${probe.container} • ${probe.videoCodec||'unknown'}/${probe.audioCodec||'unknown'}${probe.width?` • ${probe.width}x${probe.height}`:''} • ${probe.reason}` : (isTranscoding ? 'FFmpeg Lossless Remux' : 'Direct Play')}</span>
          </p>
        </div>
      )}

      {/* Core Player Frame — ModernPlayer (Vidstack-style native) */}
      <div className={`w-full ${isTheater ? 'max-w-none px-0' : ''}`}>
        <ErrorBoundary>
          <ModernPlayer
            torrentId={torrentId}
            fileId={fileId}
            fileName={fileName}
            subtitles={subtitles}
            isTranscoding={isTranscoding}
            initialMode={initialMode}
            duration={duration}
            traceId={traceId}
            playbackActionAt={playbackActionAt}
            onTheaterModeToggle={(mode) => setIsTheater(mode)}
          />
        </ErrorBoundary>
      </div>

      {/* Info & Help Guidelines */}
      {!isTheater && (
        <section className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-4">
          {/* Status Warnings */}
          <div className="glass p-5 rounded-2xl border border-slate-800/80 flex gap-4">
            <div className="bg-primary/10 border border-primary/20 p-2.5 h-10 w-10 flex items-center justify-center rounded-xl text-primary shrink-0">
              <Info className="w-5 h-5" />
            </div>
            <div className="flex flex-col gap-1">
              <h4 className="font-bold text-slate-200 text-sm">Streaming Performance Tips</h4>
              <p className="text-xs text-slate-400 leading-relaxed">
                {decision==='transcode'
                  ? 'Legacy compatibility request uses lossless video stream-copy; resolution and native video bitrate are preserved.'
                  : decision==='remux' ? 'Synchronized remux: video stream-copy plus AAC audio timestamp correction. No video quality loss.'
                  : 'Direct range streaming — seeks instant, zero server CPU. Bitrate-adaptive piece scheduler prioritizes next window.'}
              </p>
            </div>
          </div>

          {/* Subtitle track tips */}
          <div className="glass p-5 rounded-2xl border border-slate-800/80 flex gap-4">
            <div className="bg-sky-500/10 border border-sky-500/20 p-2.5 h-10 w-10 flex items-center justify-center rounded-xl text-sky-400 shrink-0">
              <HelpCircle className="w-5 h-5" />
            </div>
            <div className="flex flex-col gap-1">
              <h4 className="font-bold text-slate-200 text-sm">Subtitles & Audio Settings</h4>
              <p className="text-xs text-slate-400 leading-relaxed">
                We auto-scanned this torrent for subtitle tracks (.srt, .vtt). If subtitles were found, they will appear inside the player’s CC/Subtitle selector menu. SRT tracks are converted to WebVTT dynamically.
              </p>
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
