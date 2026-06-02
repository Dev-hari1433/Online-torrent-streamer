import React, { useEffect, useRef, useState } from 'react';
import videojs from 'video.js';
import 'video.js/dist/video-js.css';
import { apiService } from '../services/api';
import { SubtitleTrack } from '../types';
import { Keyboard, Maximize, Minimize, Play, Pause, RotateCcw, RotateCw } from 'lucide-react';

interface VideoPlayerProps {
  torrentId: string;
  fileId: string;
  fileName: string;
  subtitles: SubtitleTrack[];
  isTranscoding: boolean;
  duration?: number;
  onTheaterModeToggle?: (isTheater: boolean) => void;
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  torrentId,
  fileId,
  fileName,
  subtitles,
  isTranscoding,
  duration,
  onTheaterModeToggle,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<any>(null);
  const [theaterMode, setTheaterMode] = useState(false);
  const [paused, setPaused] = useState(true);
  const [showCenterControls, setShowCenterControls] = useState(false);
  const controlsTimeoutRef = useRef<any>(null);

  // Virtual seeking tracking for transcoding streams
  const virtualStartTime = useRef<number>(0);
  const totalDuration = useRef<number>(duration || 0);
  const isReloadingSource = useRef<boolean>(false);

  // Get stream URL helper
  const getStreamUrl = (time: number = 0) => {
    return apiService.getStreamUrl(torrentId, fileId, isTranscoding, time);
  };

  // Sync duration ref if prop updates
  useEffect(() => {
    if (duration && duration > 0) {
      totalDuration.current = duration;
      if (playerRef.current) {
        playerRef.current.trigger('durationchange');
      }
    }
  }, [duration]);

  useEffect(() => {
    if (!containerRef.current) return;
    console.log('[VideoPlayer] Initializing for:', fileName, 'with duration:', duration);

    // React 18 Strict Mode cleanup: remove any leftover video elements
    containerRef.current.innerHTML = '';

    // Create the video element programmatically to avoid strict mode disposal bugs
    const videoElement = document.createElement('video');
    videoElement.className = 'video-js vjs-big-play-centered w-full h-full aspect-video';
    videoElement.setAttribute('crossorigin', 'anonymous');
    videoElement.setAttribute('playsinline', 'true');
    containerRef.current.appendChild(videoElement);

    // Video.js options
    const options = {
      autoplay: true,
      controls: true,
      responsive: true,
      fluid: true,
      sources: [
        {
          src: getStreamUrl(0),
          type: 'video/mp4',
        },
      ],
      userActions: {
        hotkeys: true, // Native Hotkeys support
      },
    };

    // Initialize Video.js
    const player = videojs(videoElement, options, () => {
      console.log('[VideoPlayer] Player is ready');
    });

    playerRef.current = player;
    virtualStartTime.current = 0;
    isReloadingSource.current = false;
    if (duration && duration > 0) {
      totalDuration.current = duration;
    }

    // Connect play/pause states to React state
    player.on('play', () => setPaused(false));
    player.on('pause', () => setPaused(true));

    // Load subtitles
    const setupSubtitles = () => {
      const existingTracks = player.remoteTextTracks() as any;
      if (existingTracks) {
        let i = existingTracks.length;
        while (i--) {
          player.removeRemoteTextTrack(existingTracks[i]);
        }
      }

      subtitles.forEach((track) => {
        player.addRemoteTextTrack(
          {
            kind: 'subtitles',
            src: apiService.getSubtitleStreamUrl(torrentId, track.fileId),
            srclang: track.language.toLowerCase().substring(0, 2),
            label: track.language,
            default: false,
          },
          true
        );
      });
    };

    setupSubtitles();

    // Configure offsets/overrides for transcoding streams
    if (isTranscoding) {
      const p = player as any;

      // Override player duration getter to return virtual total duration
      const originalDuration = p.duration;
      p.duration = function() {
        return totalDuration.current > 0 ? totalDuration.current : originalDuration.call(p);
      };

      // Override player currentTime getter/setter to handle virtual seeks
      const originalCurrentTime = p.currentTime;
      p.currentTime = function(val?: number) {
        if (val === undefined) {
          // Getter: return actual segment time + virtual offset
          const nativeTime = originalCurrentTime.call(p) || 0;
          return nativeTime + virtualStartTime.current;
        } else {
          // Setter: handle timeline seeks
          if (isReloadingSource.current) {
            // Ignore native reset calls
            originalCurrentTime.call(p, val);
            return this;
          }
          
          const currentPos = originalCurrentTime.call(p) || 0;
          const virtualPos = currentPos + virtualStartTime.current;
          
          if (Math.abs(val - virtualPos) > 3) {
            console.log(`[VideoPlayer] Custom seeking to ${val}s`);
            isReloadingSource.current = true;
            virtualStartTime.current = val;
            
            // Set source to new transcode offset URL
            p.src({
              src: getStreamUrl(val),
              type: 'video/mp4',
            });
            p.play();
          } else {
            // Fallback for tiny seeks
            originalCurrentTime.call(p, val - virtualStartTime.current);
          }
          return this;
        }
      };

      // Override buffered getter to shift buffers by virtualStartTime
      const originalBuffered = p.buffered;
      p.buffered = function() {
        const buffered = originalBuffered.call(p);
        if (!buffered || buffered.length === 0) {
          return buffered;
        }
        return {
          length: buffered.length,
          start: (idx: number) => buffered.start(idx) + virtualStartTime.current,
          end: (idx: number) => buffered.end(idx) + virtualStartTime.current,
        };
      };

      // Reset reloading flag on content load
      const resetReloading = () => {
        isReloadingSource.current = false;
      };

      p.on('loadedmetadata', resetReloading);
      p.on('canplay', resetReloading);
      p.on('playing', resetReloading);

      // Capture the original total duration on initial load metadata event
      p.on('loadedmetadata', () => {
        const dur = originalDuration.call(p) || 0;
        if (virtualStartTime.current === 0 && dur > 0 && totalDuration.current === 0) {
          totalDuration.current = dur;
          console.log('[VideoPlayer] Captured total duration:', dur);
          p.trigger('durationchange');
        }
      });
    }

    // Hotkey handler overrides for keyboard navigation
    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA') {
        return;
      }
      
      const p = playerRef.current;
      if (!p) return;

      if (e.code === 'KeyT') {
        e.preventDefault();
        toggleTheaterMode();
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        handleSkip(30);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        handleSkip(-30);
      } else if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'KeyF') {
        e.preventDefault();
        if (p.isFullscreen()) {
          p.exitFullscreen();
        } else {
          p.requestFullscreen();
        }
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        const curVol = p.volume();
        p.volume(Math.min(1, curVol + 0.1));
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        const curVol = p.volume();
        p.volume(Math.max(0, curVol - 0.1));
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        p.muted(!p.muted());
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    // Clean up
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (playerRef.current && !playerRef.current.isDisposed()) {
        playerRef.current.dispose();
        playerRef.current = null;
      }
      if (containerRef.current) {
        containerRef.current.innerHTML = '';
      }
    };
  }, [torrentId, fileId, isTranscoding, subtitles]);

  // Handle Play/Pause triggers
  const togglePlay = () => {
    const p = playerRef.current;
    if (!p) return;
    if (p.paused()) {
      p.play();
    } else {
      p.pause();
    }
    triggerControlsVisibility();
  };

  // Handle skip actions
  const handleSkip = (seconds: number) => {
    const p = playerRef.current;
    if (!p) return;
    const current = p.currentTime() || 0;
    let target = current + seconds;

    const durationLimit = totalDuration.current > 0 ? totalDuration.current : (p.duration() || 0);
    if (target < 0) target = 0;
    if (durationLimit > 0 && target > durationLimit) target = durationLimit - 1;

    p.currentTime(target);
    triggerControlsVisibility();
  };

  // Trigger controls overlay visibility
  const triggerControlsVisibility = () => {
    setShowCenterControls(true);
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = setTimeout(() => {
      setShowCenterControls(false);
    }, 2000);
  };

  const handleMouseMove = () => {
    triggerControlsVisibility();
  };

  // Handle double clicks on left/right overlay halves for seeks
  const handleOverlayDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return; // Prevent double clicks on buttons
    const p = playerRef.current;
    if (!p) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const width = rect.width;
    const midX = width / 2;

    if (clickX > midX) {
      console.log('[VideoPlayer] Double click right: skip forward 30s');
      handleSkip(30);
    } else {
      console.log('[VideoPlayer] Double click left: skip backward 30s');
      handleSkip(-30);
    }
  };

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      togglePlay();
    }
  };

  const toggleTheaterMode = () => {
    const nextMode = !theaterMode;
    setTheaterMode(nextMode);
    if (onTheaterModeToggle) {
      onTheaterModeToggle(nextMode);
    }
  };

  return (
    <div 
      className="relative group bg-black rounded-2xl overflow-hidden shadow-2xl border border-slate-800/80 w-full"
      style={{ minHeight: '400px' }}
      onMouseMove={handleMouseMove}
    >
      {/* VideoJS container */}
      <div ref={containerRef} className="w-full h-full aspect-video" />

      {/* Center Skip & Play controls overlay - restricted height to leave controls uncovered */}
      <div 
        onClick={handleOverlayClick}
        onDoubleClick={handleOverlayDoubleClick}
        className={`absolute top-0 left-0 right-0 bottom-[4.5rem] flex items-center justify-center gap-8 bg-black/40 transition-opacity duration-300 pointer-events-auto cursor-pointer ${
          showCenterControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            handleSkip(-30);
          }}
          className="bg-slate-900/80 hover:bg-slate-800 border border-slate-700/50 p-4 rounded-full text-slate-300 hover:text-white transition-all transform hover:scale-105 active:scale-95 shadow-lg pointer-events-auto"
          title="Rewind 30s (Left Arrow)"
        >
          <RotateCcw className="w-6 h-6" />
        </button>
        
        <button
          onClick={(e) => {
            e.stopPropagation();
            togglePlay();
          }}
          className="bg-primary hover:bg-red-600 p-5 rounded-full text-white transition-all transform hover:scale-105 active:scale-95 shadow-xl shadow-primary/20 pointer-events-auto"
          title="Play/Pause (Space)"
        >
          {paused ? <Play className="w-8 h-8 fill-white" /> : <Pause className="w-8 h-8 fill-white" />}
        </button>

        <button
          onClick={(e) => {
            e.stopPropagation();
            handleSkip(30);
          }}
          className="bg-slate-900/80 hover:bg-slate-800 border border-slate-700/50 p-4 rounded-full text-slate-300 hover:text-white transition-all transform hover:scale-105 active:scale-95 shadow-lg pointer-events-auto"
          title="Forward 30s (Right Arrow)"
        >
          <RotateCw className="w-6 h-6" />
        </button>
      </div>

      {/* Floating custom theater controls */}
      <div className="absolute top-4 left-4 z-10 opacity-0 group-hover:opacity-100 transition-opacity duration-300">
        <button
          onClick={toggleTheaterMode}
          className="glass hover:bg-slate-800 p-2 rounded-lg text-slate-300 hover:text-white transition-colors"
          title="Toggle Theater Mode (T)"
        >
          {theaterMode ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
        </button>
      </div>

      {/* Keyboard guide overlay */}
      <div className="absolute top-4 right-4 z-10 opacity-0 group-hover:opacity-100 transition-opacity duration-300 pointer-events-none">
        <div className="glass px-3 py-1.5 rounded-lg flex items-center gap-1.5 text-xs text-slate-400">
          <Keyboard className="w-3.5 h-3.5" />
          <span>Press <kbd className="text-white bg-slate-800 px-1 rounded">F</kbd> Fullscreen • <kbd className="text-white bg-slate-800 px-1 rounded">T</kbd> Theater • <kbd className="text-white bg-slate-800 px-1 rounded">← / →</kbd> Seek 30s</span>
        </div>
      </div>

      {/* Inject custom styled CSS overrides */}
      <style>{`
        .video-js {
          font-family: 'Outfit', sans-serif !important;
          background-color: #000 !important;
        }
        .vjs-poster {
          background-size: cover !important;
        }
        .video-js .vjs-big-play-button {
          background-color: rgba(229, 9, 20, 0.95) !important; /* Netflix red */
          border: none !important;
          border-radius: 50% !important;
          width: 4rem !important;
          height: 4rem !important;
          line-height: 4rem !important;
          margin-top: -2rem !important;
          margin-left: -2rem !important;
          box-shadow: 0 0 25px rgba(229, 9, 20, 0.5) !important;
          transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1) !important;
          display: none !important; /* Hide original button as we use our overlay controls */
        }
        .video-js .vjs-control-bar {
          background: linear-gradient(to top, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.5) 75%, transparent 100%) !important;
          height: 4.5rem !important;
          padding-top: 1.5rem !important;
          border-bottom-left-radius: 1rem !important;
          border-bottom-right-radius: 1rem !important;
          border-top: 1px solid rgba(255, 255, 255, 0.05) !important;
          z-index: 20 !important; /* Ensure control bar sits above any layout overlays */
        }
        .video-js .vjs-slider {
          background-color: rgba(255, 255, 255, 0.15) !important;
          border-radius: 3px !important;
        }
        .video-js .vjs-load-progress {
          background-color: rgba(255, 255, 255, 0.25) !important;
          border-radius: 3px !important;
        }
        .video-js .vjs-play-progress {
          background-color: #e50914 !important; /* Netflix red progress */
          border-radius: 3px !important;
        }
        .video-js .vjs-play-progress:before {
          color: #fff !important;
          top: -0.25em !important;
        }
        .video-js .vjs-volume-level {
          background-color: #e50914 !important;
        }
        .video-js .vjs-volume-bar {
          border-radius: 3px !important;
        }
        .video-js .vjs-text-track-display {
          bottom: 4.5rem !important;
        }
        .video-js .vjs-text-track-cue {
          background-color: rgba(0, 0, 0, 0.75) !important;
          font-family: 'Inter', sans-serif !important;
          font-size: 1.25rem !important;
          font-weight: 500 !important;
          padding: 0.25rem 0.75rem !important;
          border-radius: 0.375rem !important;
        }
      `}</style>
    </div>
  );
};
