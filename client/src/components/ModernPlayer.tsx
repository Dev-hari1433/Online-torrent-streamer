import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Hls from 'hls.js';
import { apiService, HlsStatus } from '../services/api';
import { SubtitleTrack } from '../types';
import { usePlaybackInfo } from '../hooks/useTorrents';
import { Play, Pause, RotateCcw, RotateCw, Maximize, Minimize, Volume2, VolumeX, Settings, Captions, PictureInPicture2, Gauge, Film } from 'lucide-react';

interface ModernPlayerProps {
  torrentId: string;
  fileId: string;
  fileName: string;
  subtitles: SubtitleTrack[];
  isTranscoding?: boolean; // legacy prop, now derived from probe
  initialMode?: 'direct' | 'remux' | 'transcode';
  duration?: number;
  traceId?: string;
  playbackActionAt?: number;
  onTheaterModeToggle?: (isTheater: boolean) => void;
}

/** direct = native range requests; remux = lossless HLS produced by the server. */
type Engine = 'direct' | 'remux';

const MAX_RECOVERIES = 6;

const httpStatus = (error: unknown) => (error as { response?: { status?: number } })?.response?.status;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Seconds of media available without interruption from the current position. */
function bufferedAhead(video: HTMLVideoElement | null): number {
  if (!video) return 0;
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime + 0.25 && buffered.end(i) > currentTime) return buffered.end(i) - currentTime;
  }
  return 0;
}

/**
 * Decides when a stream may start without stalling moments later: at once when
 * it fills much faster than it plays, otherwise after a small cushion.
 */
async function untilSafeToPlay(video: HTMLVideoElement, cancelled: () => boolean, produced?: () => Promise<HlsStatus>): Promise<void> {
  // The server's own progress is the signal: the browser only learns about new
  // segments once per playlist refresh, which makes a fast stream look slow.
  const startedAt = performance.now();
  let first: { at: number; seconds: number } | null = null;
  while (!cancelled()) {
    const status = await produced?.().catch(() => null);
    const now = performance.now();
    const ahead = bufferedAhead(video);
    if (status) {
      first ??= { at: now, seconds: status.producedSeconds };
      const elapsed = (now - first.at) / 1000;
      const rate = (status.producedSeconds - first.seconds) / Math.max(elapsed, 0.1);
      if (ahead > 0.3 && (status.state === 'ended' || (elapsed >= 0.4 && rate >= 2))) return;
    }
    // For plain files the browser measures the rate itself (HAVE_ENOUGH_DATA).
    if (!produced && ahead >= 1 && video.readyState === 4) return;
    if (ahead >= 5 || now - startedAt > 12_000) return;
    await sleep(100);
  }
}

export const ModernPlayer: React.FC<ModernPlayerProps> = ({
  torrentId, fileId, fileName, subtitles: legacySubtitles, isTranscoding: legacyTranscoding, initialMode, duration: initialDuration, traceId, playbackActionAt, onTheaterModeToggle
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [fallbackTraceId] = useState(() => `play-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const [actionAt] = useState(() => playbackActionAt || Date.now());
  const activeTraceId = traceId || fallbackTraceId;

  const { data: playback } = usePlaybackInfo(torrentId, fileId, activeTraceId, actionAt);
  const [decision, setDecision] = useState<Engine>(() => {
    if (initialMode) return initialMode === 'direct' ? 'direct' : 'remux';
    return !legacyTranscoding && /\.(mp4|webm|mp3|aac|wav|flac)$/i.test(fileName) ? 'direct' : 'remux';
  });
  const availability: string = playback?.availability || 'partial';
  const authoritativeDuration = playback?.duration ?? null;
  const probe = playback?.probe;
  const qualities = playback?.qualities || [];
  const audioTracks = playback?.audioTracks || [];
  const subtitles = (playback?.subtitles?.length ? playback.subtitles : legacySubtitles) as SubtitleTrack[];

  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [current, setCurrent] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const durationState = authoritativeDuration || initialDuration || mediaDuration;
  const [bufferAhead, setBufferAhead] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const [theater, setTheater] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showSettings, setShowSettings] = useState(false);
  const [activeSubtitle, setActiveSubtitle] = useState<string>(() => localStorage.getItem('player:subtitle') || 'off');
  const [audioTrack, setAudioTrack] = useState(0);
  const [startupPhase, setStartupPhase] = useState<'preparing'|'playing'|'error'>('preparing');
  const [waiting, setWaiting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showPerf, setShowPerf] = useState(false);
  const [rebuffers, setRebuffers] = useState(0);
  const [audioDelayMs, setAudioDelayMs] = useState<number>(() => {
    const saved = Number(localStorage.getItem('player:audio-delay-ms') || 0);
    return Number.isFinite(saved) ? Math.max(-2000, Math.min(2000, Math.round(saved))) : 0;
  });
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [seekTarget, setSeekTarget] = useState<number | null>(null);
  // Film time at 0 on the <video> clock. Non-zero after seeking a remux.
  const [mediaOffset, setMediaOffsetState] = useState(0);
  const mediaOffsetRef = useRef(0);
  const setMediaOffset = useCallback((value: number) => {
    mediaOffsetRef.current = value;
    setMediaOffsetState(value);
  }, []);

  const hlsRef = useRef<Hls | null>(null);
  const loadTokenRef = useRef(0);
  const recoveriesRef = useRef(0);
  const engineRef = useRef<Engine>(decision);
  const cushioningRef = useRef(false);
  const seekTargetRef = useRef<number | null>(null);
  const scrubTimeRef = useRef<number | null>(null);
  const pointerScrubbingRef = useRef(false);
  const scrubTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideControlsTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportedEventsRef = useRef(new Set<string>());
  const [perf, setPerf] = useState<Record<string, number>>({});

  // Event handlers read the newest render through this ref, so polling for
  // stats never re-subscribes the video element or restarts anything.
  const latest = useRef({ playback, durationState, rebuffers, audioTrack, audioDelayMs });
  useEffect(() => { latest.current = { playback, durationState, rebuffers, audioTrack, audioDelayMs }; });

  const position = useCallback(() => {
    if (seekTargetRef.current !== null) return seekTargetRef.current;
    return Math.max(0, (videoRef.current?.currentTime || 0) + mediaOffsetRef.current);
  }, []);

  const telemetrySnapshot = useCallback(() => {
    const video = videoRef.current;
    const { playback: info, durationState: duration, rebuffers: stalls } = latest.current;
    return {
      userActionAt: actionAt,
      currentTime: position(),
      requestedSeekTime: seekTargetRef.current,
      bufferedSeconds: bufferedAhead(video),
      mediaBitrate: info?.bitrate || info?.totalBitrate || (info?.size && duration > 0 ? (info.size * 8) / duration : 0),
      duration,
      paused: video?.paused ?? true,
      seeking: seekTargetRef.current !== null,
      rebuffers: stalls,
    };
  }, [actionAt, position]);

  const reportTraceEvent = useCallback((event: string, data: Record<string, unknown> = {}, once = true) => {
    if (once && reportedEventsRef.current.has(event)) return;
    if (once) {
      reportedEventsRef.current.add(event);
      setPerf((previous) => ({ ...previous, [event]: Date.now() - actionAt }));
    }
    apiService.reportPlaybackEvent(torrentId, fileId, activeTraceId, event, Date.now(), { ...telemetrySnapshot(), ...data }).catch(() => {});
  }, [torrentId, fileId, activeTraceId, actionAt, telemetrySnapshot]);

  const fail = useCallback((message: string) => {
    setErrorMsg(message);
    setStartupPhase('error');
    setWaiting(false);
  }, []);

  const play = useCallback(() => {
    // A rejected promise means the browser wants a tap; the play button is visible.
    videoRef.current?.play().catch(() => setPaused(true));
  }, []);

  /** Single entry point for (re)starting playback at any film time. */
  const loadSource = useCallback(async (engine: Engine, time: number, resume = true) => {
    const video = videoRef.current;
    if (!video) return;
    const token = ++loadTokenRef.current;
    const stale = () => token !== loadTokenRef.current;
    cushioningRef.current = false;
    engineRef.current = engine;
    setDecision(engine);
    setErrorMsg(null);
    hlsRef.current?.destroy();
    hlsRef.current = null;
    seekTargetRef.current = time;
    setSeekTarget(time);
    setCurrent(time);
    setBufferAhead(0);

    const begin = (startAt: number) => {
      if (startAt > 0) video.addEventListener('loadedmetadata', () => { if (!stale()) video.currentTime = startAt; }, { once: true });
      if (resume) play();
    };

    if (engine === 'direct') {
      setMediaOffset(0);
      video.src = apiService.getStreamUrl(torrentId, fileId, 'direct', 0, undefined, activeTraceId, actionAt);
      if (time > 0) video.addEventListener('loadedmetadata', () => { if (!stale()) video.currentTime = time; }, { once: true });
      if (!resume) return;
      cushioningRef.current = true;
      await untilSafeToPlay(video, stale);
      if (stale()) return;
      cushioningRef.current = false;
      play();
      return;
    }

    video.pause();
    video.removeAttribute('src');
    video.load();

    /** The server dropped this stream (restart, idle, evicted): reopen in place. */
    const recover = async (reason: string) => {
      if (stale()) return;
      if (++recoveriesRef.current > MAX_RECOVERIES) return fail(reason);
      console.warn(`[PLAYER_RECOVER] attempt=${recoveriesRef.current} reason=${reason}`);
      const resumeAt = position();
      await sleep(Math.min(8000, 500 * 2 ** (recoveriesRef.current - 1)));
      if (!stale()) void loadSource('remux', resumeAt, resume);
    };

    let status: HlsStatus;
    try {
      status = await apiService.startHls(torrentId, fileId, {
        time, viewer: activeTraceId, audio: latest.current.audioTrack, audioDelayMs: latest.current.audioDelayMs,
      });
      while (!stale() && status.state === 'starting') status = await apiService.getHlsStatus(torrentId, status.jobId);
    } catch (error) {
      if (stale()) return;
      const missing = (error as { response?: { data?: { code?: string } } })?.response?.data?.code === 'SESSION_NOT_FOUND';
      if (missing) return fail('This stream is no longer on the server (it restarted or was cleaned up). Go back and add the torrent again.');
      return recover('The streaming server is not responding.');
    }
    if (stale()) return;
    if (status.state === 'failed') return recover(status.error || 'The server could not read this video.');

    setMediaOffset(status.startTime);
    const startAt = Math.max(0, time - status.startTime);
    const url = apiService.absoluteUrl(status.playlist);
    const { default: HlsPlayer } = await import('hls.js');
    if (stale()) return;

    if (!HlsPlayer.isSupported()) { // iPhone: the system player reads HLS itself
      video.src = url;
      begin(startAt);
      return;
    }

    const patient = {
      default: {
        maxTimeToFirstByteMs: 30_000,
        maxLoadTimeMs: 120_000,
        timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 6, retryDelayMs: 500, maxRetryDelayMs: 8000 },
      },
    };
    const hls = new HlsPlayer({
      startPosition: startAt,
      // Deep client buffer: rides out swarm dips and short connection drops.
      maxBufferLength: 90,
      maxMaxBufferLength: 180,
      maxBufferSize: 120 * 1000 * 1000,
      backBufferLength: 60,
      maxBufferHole: 0.5,
      manifestLoadPolicy: patient,
      playlistLoadPolicy: patient,
      fragLoadPolicy: patient,
    });
    hlsRef.current = hls;
    let mediaRecoveries = 0;
    hls.on(HlsPlayer.Events.ERROR, (_event, data) => {
      if (stale()) return;
      const codec = latest.current.playback?.videoCodec?.toUpperCase();
      if (data.details === HlsPlayer.ErrorDetails.BUFFER_ADD_CODEC_ERROR
        || data.details === HlsPlayer.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
        hls.destroy();
        return fail(`This browser cannot decode ${codec || 'this video codec'}. Try Safari or Edge, or pick an H.264 (x264) release.`);
      }
      // An expired stream answers 404; retrying the same address cannot help.
      if (data.response?.code === 404) { hls.stopLoad(); void recover('The stream expired.'); return; }
      if (!data.fatal) return;
      if (data.type === HlsPlayer.ErrorTypes.MEDIA_ERROR && mediaRecoveries++ < 2) hls.recoverMediaError();
      else void recover(`Playback was interrupted (${data.details}).`);
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    if (!resume) return;
    cushioningRef.current = true;
    await untilSafeToPlay(video, stale, () => apiService.getHlsStatus(torrentId, status.jobId));
    if (stale()) return;
    cushioningRef.current = false;
    play();
  }, [activeTraceId, actionAt, fail, fileId, play, position, setMediaOffset, torrentId]);

  // Start once per title. Later polls must never move the download window back.
  useEffect(() => {
    reportTraceEvent('T0_USER_ACTION');
    reportTraceEvent('T5_PLAYBACK_DATA_REQUESTED');
    if (engineRef.current === 'direct') {
      apiService.prioritize(torrentId, fileId, 0, 'startup', { traceId: activeTraceId, userActionAt: actionAt }).catch(() => {});
    }
    const video = videoRef.current;
    void loadSource(engineRef.current, 0);
    return () => {
      loadTokenRef.current++;
      hlsRef.current?.destroy();
      hlsRef.current = null;
      video?.removeAttribute('src');
      video?.load(); // drops the open connection immediately
    };
  }, [activeTraceId, actionAt, fileId, loadSource, reportTraceEvent, torrentId]);

  // An MP4 can carry audio browsers cannot decode (AC3/DTS): it would play
  // silently, without any error. Switch as soon as the probe reveals it.
  useEffect(() => {
    if (probe?.decision === 'remux' && engineRef.current === 'direct') {
      console.log(`[PLAYER_ENGINE] direct->remux reason=${probe.reason}`);
      void loadSource('remux', position(), !videoRef.current?.paused || startupPhase !== 'playing');
    }
  }, [loadSource, position, probe?.decision, probe?.reason, startupPhase]);

  const seekTo = useCallback((requested: number) => {
    const video = videoRef.current;
    if (!video) return;
    const duration = latest.current.durationState;
    const target = Math.max(0, duration ? Math.min(requested, duration - 1) : requested);
    if (engineRef.current === 'direct') {
      seekTargetRef.current = target;
      setSeekTarget(target);
      setCurrent(target);
      apiService.prioritize(torrentId, fileId, target, 'seek', { traceId: activeTraceId, userActionAt: actionAt }).catch(() => {});
      video.currentTime = target;
      return;
    }
    // Anything the server already produced plays instantly from this stream.
    const local = target - mediaOffsetRef.current;
    const details = hlsRef.current?.levels?.[0]?.details;
    // The opening segments are cut between keyframes, so rewinding into them is
    // only clean while the browser still holds that data.
    const inBuffer = Array.from({ length: video.buffered.length }, (_, i) => i)
      .some((i) => local >= video.buffered.start(i) && local < video.buffered.end(i) - 0.5);
    const onServer = !!details?.fragments.length && local >= details.fragments[0].start && local < details.edge - 0.5;
    if (inBuffer || (onServer && local > 15)) {
      seekTargetRef.current = target;
      setSeekTarget(target);
      setCurrent(target);
      video.currentTime = local;
      return;
    }
    recoveriesRef.current = 0;
    void loadSource('remux', target);
  }, [actionAt, activeTraceId, fileId, loadSource, torrentId]);

  const triggerShow = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
    hideControlsTimeout.current = setTimeout(() => setShowControls(false), 3000);
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) play(); else video.pause();
    triggerShow();
  }, [play, triggerShow]);

  const skip = useCallback((seconds: number) => {
    seekTo(position() + seconds);
    triggerShow();
  }, [position, seekTo, triggerShow]);

  const toggleTheater = useCallback(() => {
    const next = !theater;
    setTheater(next);
    onTheaterModeToggle?.(next);
  }, [onTheaterModeToggle, theater]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (containerRef.current?.requestFullscreen) containerRef.current.requestFullscreen().catch(() => {});
    else (videoRef.current as unknown as { webkitEnterFullscreen?: () => void })?.webkitEnterFullscreen?.();
  }, []);

  // Video element events
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const savedVol = localStorage.getItem('player:volume');
    const savedRate = localStorage.getItem('player:rate');
    if (savedVol) v.volume = parseFloat(savedVol);
    v.muted = localStorage.getItem('player:muted') === 'true';
    if (savedRate) v.defaultPlaybackRate = v.playbackRate = parseFloat(savedRate);

    const settle = () => {
      if (v.seeking) return;
      seekTargetRef.current = null;
      setSeekTarget(null);
      setWaiting(false);
    };
    const handlers: Array<[string, () => void]> = [
      ['play', () => setPaused(false)],
      ['pause', () => setPaused(true)],
      ['ratechange', () => setPlaybackRate(v.playbackRate)],
      ['volumechange', () => {
        setMuted(v.muted);
        setVolume(v.volume);
        localStorage.setItem('player:volume', String(v.volume));
        localStorage.setItem('player:muted', String(v.muted));
      }],
      ['durationchange', () => {
        // A growing HLS playlist reports a partial duration; only trust direct files.
        if (engineRef.current === 'direct' && Number.isFinite(v.duration)) setMediaDuration(v.duration);
      }],
      ['loadedmetadata', () => reportTraceEvent('T10_VIDEO_METADATA_AVAILABLE')],
      ['canplay', () => { reportTraceEvent('T11_CANPLAY'); if (v.paused && !cushioningRef.current) { setStartupPhase('playing'); settle(); } }],
      ['waiting', () => {
        setWaiting(true);
        // Stalls caused by the viewer's own seek or by startup are not rebuffers.
        if (seekTargetRef.current === null && reportedEventsRef.current.has('T12_PLAYING')) setRebuffers((count) => count + 1);
      }],
      ['playing', () => {
        settle();
        setStartupPhase('playing');
        reportTraceEvent('T12_PLAYING');
        const frame = () => {
          recoveriesRef.current = 0;
          reportTraceEvent('T13_FIRST_FRAME');
        };
        if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(frame);
        else requestAnimationFrame(frame);
      }],
      ['seeked', () => { if (cushioningRef.current) return; if (!v.paused || v.readyState >= 3) settle(); }],
      ['error', () => {
        const error = v.error;
        if (!error || !v.getAttribute('src')) return;
        if (engineRef.current === 'direct') {
          console.warn(`[PLAYER_ENGINE] direct->remux mediaError=${error.code}`);
          void loadSource('remux', position());
        } else if (!hlsRef.current) {
          fail(error.message || 'This video could not be played.');
        }
      }],
    ];
    for (const [name, handler] of handlers) v.addEventListener(name, handler);
    return () => { for (const [name, handler] of handlers) v.removeEventListener(name, handler); };
  }, [fail, loadSource, position, reportTraceEvent]);

  // UI clock (4 Hz) and server telemetry (1 Hz)
  useEffect(() => {
    const clock = window.setInterval(() => {
      setCurrent(position());
      setBufferAhead(bufferedAhead(videoRef.current));
    }, 250);
    const telemetry = window.setInterval(() => reportTraceEvent('PLAYER_STATE', {}, false), 1000);
    return () => { window.clearInterval(clock); window.clearInterval(telemetry); };
  }, [position, reportTraceEvent]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range') return;
      const v = videoRef.current;
      if (!v || e.ctrlKey || e.metaKey || e.altKey) return;
      const actions: Record<string, () => void> = {
        Space: togglePlay,
        ArrowRight: () => skip(10),
        ArrowLeft: () => skip(-10),
        KeyF: toggleFullscreen,
        KeyT: toggleTheater,
        KeyM: () => { v.muted = !v.muted; },
        ArrowUp: () => { v.volume = Math.min(1, v.volume + 0.1); },
        ArrowDown: () => { v.volume = Math.max(0, v.volume - 0.1); },
      };
      if (!actions[e.code]) return;
      e.preventDefault();
      actions[e.code]();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [skip, toggleFullscreen, toggleTheater, togglePlay]);

  useEffect(() => () => {
    if (scrubTimerRef.current) clearTimeout(scrubTimerRef.current);
    if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
  }, []);

  // Subtitles: rebuilt only when the list or the media clock changes.
  const subtitleKey = useMemo(() => subtitles.map((track) => `${track.fileId}:${track.language}`).join('|'), [subtitles]);
  const activeSubtitleRef = useRef(activeSubtitle);
  const showSubtitle = useCallback((mode: string) => {
    const tracks = videoRef.current?.querySelectorAll('track') || [];
    tracks.forEach((element, index) => { element.track.mode = String(index) === mode ? 'showing' : 'disabled'; });
  }, []);
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !subtitleKey) return;
    const elements = subtitleKey.split('|').map((entry) => {
      const separator = entry.indexOf(':');
      const language = entry.slice(separator + 1);
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = language;
      track.srclang = language.toLowerCase().slice(0, 2);
      track.src = apiService.getSubtitleStreamUrl(torrentId, entry.slice(0, separator), mediaOffset);
      v.appendChild(track);
      return track;
    });
    showSubtitle(activeSubtitleRef.current);
    return () => elements.forEach((track) => track.remove());
  }, [mediaOffset, showSubtitle, subtitleKey, torrentId]);

  const applySubtitle = (mode: string) => {
    activeSubtitleRef.current = mode;
    setActiveSubtitle(mode);
    localStorage.setItem('player:subtitle', mode);
    showSubtitle(mode);
  };

  const applyAudioDelay = (nextDelayMs: number) => {
    const next = Math.max(-2000, Math.min(2000, Math.round(nextDelayMs / 50) * 50));
    localStorage.setItem('player:audio-delay-ms', String(next));
    setAudioDelayMs(next);
    latest.current.audioDelayMs = next;
    if (engineRef.current === 'remux') void loadSource('remux', position(), !videoRef.current?.paused);
  };

  const selectAudioTrack = (index: number) => {
    setAudioTrack(index);
    latest.current.audioTrack = index;
    setShowSettings(false);
    // Native MP4 playback cannot switch tracks, the remux can.
    void loadSource('remux', position(), !videoRef.current?.paused);
  };

  const commitScrub = () => {
    if (scrubTimerRef.current) clearTimeout(scrubTimerRef.current);
    scrubTimerRef.current = null;
    const target = scrubTimeRef.current;
    scrubTimeRef.current = null;
    setScrubTime(null);
    if (target !== null) seekTo(target);
  };
  const onProgressSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    scrubTimeRef.current = parseFloat(e.target.value);
    setScrubTime(scrubTimeRef.current);
    if (pointerScrubbingRef.current) return; // commit on release
    if (scrubTimerRef.current) clearTimeout(scrubTimerRef.current);
    scrubTimerRef.current = setTimeout(commitScrub, 120);
  };
  const commitPointerScrub = () => {
    pointerScrubbingRef.current = false;
    commitScrub();
  };

  const toggleMute = () => { const v = videoRef.current; if (v) v.muted = !v.muted; };
  const togglePip = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await videoRef.current?.requestPictureInPicture?.();
    } catch {}
  };

  const formatTime = (s: number) => {
    if (!isFinite(s) || s < 0) return '0:00';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
  };

  const playedPct = durationState ? (current / durationState) * 100 : 0;
  const bufferedPct = durationState ? ((current + bufferAhead) / durationState) * 100 : 0;
  const bufferState = bufferAhead < 2 ? 'CRITICAL' : bufferAhead < 5 ? 'LOW' : bufferAhead < 15 ? 'HEALTHY' : 'HIGH';
  const bufferColor = { CRITICAL: 'text-red-400', LOW: 'text-amber-400', HEALTHY: 'text-emerald-400', HIGH: 'text-emerald-400' }[bufferState];
  const sourceBitrate = playback?.bitrate || playback?.totalBitrate || probe?.bitrate || 0;
  const swarmSpeed = playback?.downloadSpeed || 0;
  // A full read-ahead window also slows the download, so only warn while starved.
  const slowSwarm = sourceBitrate > 0 && bufferAhead < 10 && availability !== 'fully_available' && swarmSpeed < (sourceBitrate / 8) * 0.85;
  const swarmLine = playback
    ? playback.numPeers > 0
      ? `${playback.numPeers} peers • ${(swarmSpeed / 1024 / 1024).toFixed(1)} MB/s`
      : 'Looking for peers…'
    : 'Connecting…';
  const startupMs = (event: string) => perf[event] === undefined ? '-' : `${(perf[event] / 1000).toFixed(1)}s`;

  return (
    <div
      ref={containerRef}
      className={`relative group bg-black rounded-2xl overflow-hidden shadow-2xl border border-slate-800/80 w-full ${theater?'max-w-none':''}`}
      style={{ minHeight: 400 }}
      onMouseMove={triggerShow}
      onMouseLeave={()=>setShowControls(false)}
    >
      <video
        ref={videoRef}
        className="lumora-video w-full h-full aspect-video bg-black"
        crossOrigin="anonymous"
        playsInline
        preload="auto"
        controls={false}
        onClick={togglePlay}
        onDoubleClick={(e)=>{
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          if (e.clientX - rect.left > rect.width/2) skip(10); else skip(-10);
        }}
      />

      {/* Startup */}
      {startupPhase === 'preparing' && !errorMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 text-slate-200 gap-3 pointer-events-none">
          <div className="w-12 h-12 border-2 border-slate-600 border-t-primary rounded-full animate-spin" />
          <span className="text-sm font-semibold text-center px-6">Starting playback…</span>
          <span className="text-xs text-slate-400">{swarmLine}</span>
        </div>
      )}
      {/* Mid-playback buffering or seeking */}
      {startupPhase === 'playing' && !errorMsg && (waiting || seekTarget !== null) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 pointer-events-none z-10">
          <div className="w-12 h-12 border-2 border-white/30 border-t-primary rounded-full animate-spin" />
          <span className="text-xs text-white bg-black/60 rounded-full px-3 py-1">{seekTarget !== null ? `${formatTime(seekTarget)} • ` : ''}{swarmLine}</span>
        </div>
      )}
      {errorMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 text-slate-200 gap-4 p-6 text-center">
          <p className="text-sm font-bold text-red-400">Playback stopped</p>
          <p className="text-sm text-slate-300 max-w-lg">{errorMsg}</p>
          <div className="flex gap-2">
            <button onClick={() => { recoveriesRef.current = 0; setStartupPhase('preparing'); void loadSource(engineRef.current, position()); }} className="px-4 py-2 bg-primary hover:bg-red-600 text-white rounded-xl text-xs font-bold">Retry</button>
            <button onClick={()=>location.reload()} className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs">Reload</button>
          </div>
        </div>
      )}

      {/* Slow-swarm warning — quality is intentionally never reduced. */}
      {slowSwarm && startupPhase === 'playing' && (
        <button
          onClick={() => { triggerShow(); }}
          className="absolute top-4 right-4 bg-amber-500/90 hover:bg-amber-400 backdrop-blur rounded-full px-4 py-2 text-xs font-bold text-black shadow-xl z-10"
          title={`Peers deliver ${(swarmSpeed / 1024).toFixed(0)} KB/s but source needs ${(sourceBitrate / 8 / 1024).toFixed(0)} KB/s`}
        >
          Slow swarm — preserving source quality
        </button>
      )}

      {/* Center controls — visible when playing or when video has current time */}
      <div className={`absolute inset-0 flex items-center justify-center gap-6 bg-black/20 transition-opacity duration-300 ${showControls && startupPhase==='playing' && !waiting && seekTarget === null ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
        <button onClick={(e)=>{e.stopPropagation(); skip(-10);}} className="bg-slate-900/80 hover:bg-slate-800 border border-slate-700/50 p-4 rounded-full text-slate-200 hover:text-white transition-transform hover:scale-105 active:scale-95"><RotateCcw className="w-6 h-6" /></button>
        <button onClick={(e)=>{e.stopPropagation(); togglePlay();}} className="bg-primary hover:bg-red-600 p-5 rounded-full text-white shadow-xl shadow-primary/20 transition-transform hover:scale-105 active:scale-95">{paused ? <Play className="w-8 h-8 fill-white" /> : <Pause className="w-8 h-8 fill-white" />}</button>
        <button onClick={(e)=>{e.stopPropagation(); skip(10);}} className="bg-slate-900/80 hover:bg-slate-800 border border-slate-700/50 p-4 rounded-full text-slate-200 hover:text-white transition-transform hover:scale-105 active:scale-95"><RotateCw className="w-6 h-6" /></button>
      </div>

      {/* Bottom bar */}
      <div className={`absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/95 via-black/60 to-transparent px-4 pt-8 pb-4 flex flex-col gap-3 transition-opacity duration-300 ${showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
        {/* Timeline */}
        <div className="relative w-full group/timeline">
          <div className="absolute inset-0 h-1.5 bg-slate-700/60 rounded-full top-1/2 -translate-y-1/2 pointer-events-none" />
          <div className="absolute h-1.5 bg-slate-500/60 rounded-full top-1/2 -translate-y-1/2 pointer-events-none" style={{ width: `${Math.min(100, bufferedPct)}%` }} />
          <div className="absolute h-1.5 bg-primary rounded-full top-1/2 -translate-y-1/2 pointer-events-none" style={{ width: `${Math.min(100, playedPct)}%` }} />
          <input
            type="range"
            min={0}
            max={durationState || 100}
            step={0.1}
            value={Math.min(scrubTime ?? current, durationState || 0)}
            onChange={onProgressSeek}
            onPointerDown={() => {
              pointerScrubbingRef.current = true;
              scrubTimeRef.current = current;
              setScrubTime(current);
            }}
            onPointerUp={commitPointerScrub}
            onPointerCancel={commitPointerScrub}
            className="relative w-full h-1.5 appearance-none bg-transparent accent-primary cursor-pointer"
            disabled={!durationState}
          />
        </div>

        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button onClick={togglePlay} className="p-2 hover:bg-white/10 rounded-lg text-white transition-colors">{paused ? <Play className="w-5 h-5 fill-white" /> : <Pause className="w-5 h-5 fill-white" />}</button>
            <button onClick={()=>skip(-10)} className="hidden sm:flex p-2 hover:bg-white/10 rounded-lg text-slate-200 text-xs font-bold gap-1 items-center"><RotateCcw className="w-4 h-4" />10</button>
            <button onClick={()=>skip(10)} className="hidden sm:flex p-2 hover:bg-white/10 rounded-lg text-slate-200 text-xs font-bold gap-1 items-center"><RotateCw className="w-4 h-4" />10</button>
            <div className="flex items-center gap-2 group/vol">
              <button onClick={toggleMute} className="p-2 hover:bg-white/10 rounded-lg text-white">{muted || volume===0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}</button>
              <input type="range" min={0} max={1} step={0.05} value={muted?0:volume} onChange={e=>{ const v=videoRef.current; if(v){ v.volume = parseFloat(e.target.value); v.muted=false; }}} className="hidden group-hover/vol:block w-20 accent-primary h-1" />
            </div>
            <span className="text-xs font-mono text-slate-300">{formatTime(current)} / {formatTime(durationState)}</span>
            <span className={`hidden md:inline text-[10px] px-2 py-1 rounded-full border font-bold uppercase tracking-wider ${decision==='direct'?'bg-emerald-500/20 border-emerald-500/30 text-emerald-400':decision==='remux'?'bg-amber-500/20 border-amber-500/30 text-amber-400':'bg-primary/20 border-primary/30 text-red-400'}`}>{decision}</span>
            <span className={`hidden lg:inline text-[10px] px-2 py-1 rounded-full border ${availability==='fully_available'?'bg-blue-500/20 border-blue-500/30 text-blue-400':'bg-slate-700/20 border-slate-700/30 text-slate-400'}`}>{availability==='fully_available'?'FULLY AVAILABLE':'PARTIAL'}</span>
            <span className={`hidden xl:inline text-[10px] font-mono ${bufferColor}`}>{bufferAhead.toFixed(0)}s buffer</span>
          </div>

          <div className="flex items-center gap-1">
            <button onClick={()=>setShowPerf(v=>!v)} className={`hidden sm:flex p-2 hover:bg-white/10 rounded-lg ${showPerf?'text-emerald-400 bg-emerald-500/10':'text-slate-300'}`} title="Diagnostics"><Gauge className="w-5 h-5" /></button>
            <div className="relative">
              <button onClick={()=>setShowSettings(v=>!v)} className={`p-2 hover:bg-white/10 rounded-lg ${showSettings?'text-white bg-white/10':'text-slate-300'}`}><Settings className="w-5 h-5" /></button>
              {showSettings && (
                <div className="absolute bottom-12 right-0 bg-slate-900 border border-slate-800 rounded-xl shadow-2xl p-3 w-72 flex flex-col gap-3 z-20">
                  <div>
                    <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase flex items-center gap-1"><Film className="w-3 h-3" /> Quality</span>
                    <p className="text-xs text-slate-300 mt-1">{probe?.height ? `${probe.height}p original` : 'Original'} — never re-encoded</p>
                  </div>
                  {decision !== 'direct' && (
                    <div>
                      <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase">A/V Sync</span>
                      <div className="grid grid-cols-3 gap-1 mt-1">
                        <button
                          onClick={() => applyAudioDelay(audioDelayMs - 50)}
                          className="px-2 py-1.5 rounded-lg text-xs bg-slate-800 text-slate-300 hover:bg-slate-700"
                          title="Play audio earlier"
                        >Audio earlier</button>
                        <button
                          onClick={() => applyAudioDelay(0)}
                          className="px-2 py-1.5 rounded-lg text-xs bg-slate-800 text-white hover:bg-slate-700"
                          title="Reset manual audio offset"
                        >{audioDelayMs > 0 ? '+' : ''}{audioDelayMs} ms</button>
                        <button
                          onClick={() => applyAudioDelay(audioDelayMs + 50)}
                          className="px-2 py-1.5 rounded-lg text-xs bg-slate-800 text-slate-300 hover:bg-slate-700"
                          title="Delay audio when it plays ahead of video"
                        >Audio later</button>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-1">If voices arrive first, choose Audio later. Each step is 50 ms and resumes at the same position.</p>
                    </div>
                  )}
                  <div>
                    <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase">Playback Speed</span>
                    <div className="grid grid-cols-4 gap-1 mt-1">
                      {[0.5,0.75,1,1.25,1.5,1.75,2].map(r=>(
                        <button key={r} onClick={()=>{ const v=videoRef.current; if(v) {v.playbackRate=r; localStorage.setItem('player:rate', String(r));} setPlaybackRate(r); setShowSettings(false); }} className={`px-2 py-1 rounded-lg text-xs font-semibold ${playbackRate===r?'bg-primary text-white':'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>{r}x</button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase">Subtitles</span>
                    <div className="flex flex-col gap-1 mt-1 max-h-32 overflow-auto">
                      <button onClick={()=>applySubtitle('off')} className={`text-left px-2 py-1.5 rounded-lg text-xs ${activeSubtitle==='off'?'bg-primary text-white':'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>Off</button>
                      {subtitles.length===0 ? <span className="text-[10px] text-slate-500 px-2">No tracks</span> : subtitles.map((t, idx)=>(
                        <button key={t.fileId} onClick={()=>applySubtitle(String(idx))} className={`text-left px-2 py-1.5 rounded-lg text-xs truncate ${activeSubtitle===String(idx)?'bg-primary text-white':'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>{t.language} • {t.name.slice(0,24)}</button>
                      ))}
                    </div>
                  </div>
                  {audioTracks.length>1 && (
                    <div>
                      <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase">Audio Tracks ({audioTracks.length})</span>
                      <div className="flex flex-col gap-1 mt-1 max-h-24 overflow-auto">
                        {audioTracks.map((at, idx) => (
                          <button key={at.index} onClick={() => selectAudioTrack(idx)} className={`text-left px-2 py-1.5 rounded-lg text-xs ${audioTrack === idx ? 'bg-primary text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>{at.title} • {at.codec} {at.channels ? `${at.channels}ch` : ''}</button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="border-t border-slate-800 pt-2 flex justify-between text-[10px] text-slate-500">
                    <span>Mode: {decision} {availability==='fully_available'?'• Fully cached':''}</span>
                    <span>{probe?.width ? `${probe.width}x${probe.height} ${probe.videoCodec}/${probe.audioCodec}` : fileName.split('.').pop()?.toUpperCase()}</span>
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {probe?.fps? `${probe.fps.toFixed(2)}fps`:''} {probe?.bitrate? `${(probe.bitrate/1e6).toFixed(1)}Mbps`:''} {probe?.isHDR? '• HDR':''}
                  </div>
                </div>
              )}
            </div>
            <button onClick={()=>applySubtitle(activeSubtitle==='off'?'0':'off')} className={`p-2 hover:bg-white/10 rounded-lg ${activeSubtitle!=='off'?'text-white':'text-slate-400'}`} title="CC"><Captions className="w-5 h-5" /></button>
            <button onClick={togglePip} className="hidden sm:flex p-2 hover:bg-white/10 rounded-lg text-slate-300 hover:text-white" title="PiP"><PictureInPicture2 className="w-5 h-5" /></button>
            <button onClick={toggleTheater} className="p-2 hover:bg-white/10 rounded-lg text-slate-300 hover:text-white" title="Theater (T)">{theater ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}</button>
            <button onClick={toggleFullscreen} className="p-2 hover:bg-white/10 rounded-lg text-slate-300 hover:text-white" title="Fullscreen (F)"><Maximize className="w-5 h-5" /></button>
          </div>
        </div>
      </div>

      {/* Performance Dashboard — includes large-file startup metrics */}
      {showPerf && (
        <div className="absolute top-4 left-4 right-4 bg-slate-900/95 backdrop-blur border border-slate-800 rounded-xl p-4 text-xs font-mono text-slate-300 grid grid-cols-2 md:grid-cols-4 gap-3 z-20">
          <div><span className="text-slate-500">Mode</span><br/><span className="text-white font-bold">{decision.toUpperCase()} {availability==='fully_available'?'• FULLY_CACHED':''}</span></div>
          <div><span className="text-slate-500">Progress</span><br/><span className="text-emerald-400">{playback?.progress ?? '-'}% • Peers {playback?.numPeers ?? '-'}</span> {(playback as any)?.startupMetrics && <span className="text-[10px] text-slate-500"><br/>meta {(playback as any).startupMetrics.elapsedMeta?.toFixed(1) ?? '-'}s • firstPiece {(playback as any).startupMetrics.elapsedFirstPiece?.toFixed(1) ?? '-'}s</span>}</div>
          <div><span className="text-slate-500">Download</span><br/>{playback?.downloadSpeed ? `${(playback.downloadSpeed/1024/1024).toFixed(1)} MB/s` : '-'} • Buffer {bufferAhead.toFixed(1)}s</div>
          <div><span className="text-slate-500">Bitrate</span><br/>{probe?.bitrate ? `${(probe.bitrate/1e6).toFixed(1)} Mbps` : '-'} • {probe?.width? `${probe.width}x${probe.height}`:'-'} • {(playback?.size ? (playback.size/1024/1024/1024).toFixed(1)+'GB' : '-')}</div>
          <div><span className="text-slate-500">Codec</span><br/>{probe?.videoCodec||'-'}/{probe?.audioCodec||'-'} {probe?.isHDR?' HDR':''}</div>
          <div><span className="text-slate-500">FPS</span><br/>{probe?.fps? probe.fps.toFixed(2):'-'} • Container {probe?.container||'-'}</div>
          <div><span className="text-slate-500">Startup</span><br/>metadata {startupMs('T10_VIDEO_METADATA_AVAILABLE')} • canPlay {startupMs('T11_CANPLAY')} • first frame {startupMs('T13_FIRST_FRAME')}</div>
          <div><span className="text-slate-500">Buffer health</span><br/><span className={bufferColor}>{bufferState}</span> • Rebuffers {rebuffers}</div>
          <div className="col-span-2 md:col-span-4 text-[10px] text-slate-500 border-t border-slate-800 pt-2">
            Qualities: {qualities.map(q=>q.label).join(', ')||'Auto'} • Duration: {authoritativeDuration? formatTime(authoritativeDuration):'loading...'} • Timeline: {durationState? formatTime(durationState):'0:00'} • Current {formatTime(current)}
          </div>
        </div>
      )}

      <style>{`
        /* Keep the controls on screen on laptops; fill it in fullscreen. */
        .lumora-video { max-height: 78vh; }
        :fullscreen .lumora-video { max-height: none; height: 100%; }
        input[type="range"]::-webkit-slider-thumb { -webkit-appearance:none; width:14px; height:14px; border-radius:50%; background:#e50914; border:2px solid #fff; box-shadow:0 1px 6px rgba(0,0,0,0.5); cursor:pointer; }
        input[type="range"]::-moz-range-thumb { width:14px; height:14px; border-radius:50%; background:#e50914; border:2px solid #fff; cursor:pointer; }
      `}</style>
    </div>
  );
};
