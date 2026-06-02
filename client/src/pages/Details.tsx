import React from 'react';
import { useTorrentDetails } from '../hooks/useTorrents';
import { useSocket } from '../context/SocketContext';
import { Button } from '../components/UI/Button';
import { Progress } from '../components/UI/Progress';
import { ChevronLeft, FileVideo, FileAudio, ArrowRight, Loader } from 'lucide-react';

interface DetailsProps {
  torrentId: string;
  onBack: () => void;
  onNavigate: (view: 'player', params: { torrentId: string; fileId: string; fileName: string; isTranscoding: boolean; duration?: number }) => void;
}

export const Details: React.FC<DetailsProps> = ({ torrentId, onBack, onNavigate }) => {
  const { data: detailsData, isLoading, isError } = useTorrentDetails(torrentId);
  const { stats } = useSocket();

  // Find the live stats for this torrent from websocket
  const liveDetails = stats?.sessions?.find((s) => s.id === torrentId) || detailsData;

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
          <div className="glass p-8 rounded-2xl border border-slate-800/80 text-center flex flex-col items-center gap-3">
            <Loader className="w-6 h-6 text-primary animate-spin" />
            <p className="text-slate-400 text-sm">Resolving torrent peers and files list...</p>
          </div>
        ) : liveDetails.files.length === 0 ? (
          <div className="glass p-8 rounded-2xl border border-slate-800/80 text-center">
            <p className="text-slate-400 text-sm">No files discovered inside this torrent</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {liveDetails.files.map((file) => {
              const isVideo = file.mimeType.startsWith('video/');
              const isAudio = file.mimeType.startsWith('audio/');
              const isStreamable = isVideo || isAudio;

              // We transcode if not natively playable
              const requiresTranscode = isVideo && !file.isPlayable;

              return (
                <div
                  key={file.id}
                  className={`glass p-4 rounded-xl border border-slate-800/50 flex items-center justify-between gap-4 transition-all duration-200 ${
                    isStreamable ? 'hover:border-slate-700/50 bg-slate-900/10' : 'bg-slate-900/5 opacity-60'
                  }`}
                >
                  <div className="flex items-center gap-3 overflow-hidden">
                    <div className="p-2.5 bg-slate-900 rounded-lg text-slate-400 shrink-0">
                      {isAudio ? <FileAudio className="w-5 h-5" /> : <FileVideo className="w-5 h-5" />}
                    </div>
                    <div className="flex flex-col gap-0.5 overflow-hidden">
                      <span className="text-slate-200 text-sm font-semibold truncate" title={file.name}>
                        {file.name}
                      </span>
                      <span className="text-xs text-slate-400 font-sans">
                        Size: {formatBytes(file.size)} • Type: {file.mimeType.split('/')[1]?.toUpperCase() || 'File'}
                      </span>
                    </div>
                  </div>

                  {isStreamable ? (
                    <div className="flex items-center gap-3 shrink-0">
                      {requiresTranscode ? (
                        <span className="hidden sm:inline-block px-2.5 py-1 rounded bg-amber-500/10 border border-amber-500/20 text-amber-500 text-[10px] font-bold uppercase">
                          Transcoding Required
                        </span>
                      ) : (
                        <span className="hidden sm:inline-block px-2.5 py-1 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] font-bold uppercase">
                          Play Direct
                        </span>
                      )}
                      
                      <Button
                        onClick={() =>
                          onNavigate('player', {
                            torrentId,
                            fileId: file.id,
                            fileName: file.name,
                            isTranscoding: requiresTranscode,
                            duration: file.duration,
                          })
                        }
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
