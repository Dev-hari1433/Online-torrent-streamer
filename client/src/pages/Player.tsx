import React, { useState } from 'react';
import { useTorrentSubtitles } from '../hooks/useTorrents';
import { VideoPlayer } from '../components/VideoPlayer';
import { ChevronLeft, Info, HelpCircle } from 'lucide-react';

import { ErrorBoundary } from '../components/ErrorBoundary';

interface PlayerProps {
  torrentId: string;
  fileId: string;
  fileName: string;
  isTranscoding: boolean;
  duration?: number;
  onBack: () => void;
}

export const Player: React.FC<PlayerProps> = ({
  torrentId,
  fileId,
  fileName,
  isTranscoding,
  duration,
  onBack,
}) => {
  const { data: subtitles = [] } = useTorrentSubtitles(torrentId);
  const [isTheater, setIsTheater] = useState(false);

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
          <p className="text-xs text-slate-400 mt-1">
            Mode: {isTranscoding ? 'FFmpeg Real-time Transcode' : 'Direct Play'}
          </p>
        </div>
      )}

      {/* Core Player Frame */}
      <div className={`w-full ${isTheater ? 'max-w-none px-0' : ''}`}>
        <ErrorBoundary>
          <VideoPlayer
            torrentId={torrentId}
            fileId={fileId}
            fileName={fileName}
            subtitles={subtitles}
            isTranscoding={isTranscoding}
            duration={duration}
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
                {isTranscoding
                  ? 'FFmpeg is transcoding this MKV/AVI video to MP4 on-the-fly. Seeking/dragging the scrubber bar will cause the server to re-transcode from the new position, causing a 1-2 second buffering lag.'
                  : 'This video is playing in Direct Play mode. Seeking and scrubbing should be immediate and smooth as it utilizes browser range requests directly.'}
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
