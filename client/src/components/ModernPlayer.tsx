import React, { useEffect, useRef, useState, useCallback } from 'react';
import { apiService } from '../services/api';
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

function guessModeFromName(name: string): 'direct' | 'remux' | 'transcode' {
  const lower = (name || '').toLowerCase();
  if (/\.(mp4|webm|mp3|aac|wav|flac)$/.test(lower)) return 'direct';
  if (/\.(mkv|mov|avi|ts|flv|m4v)$/.test(lower)) return 'remux';
  return 'remux';
}

// Premium OTT player — authoritative playback config via /playback/:fileId
// Handles full timeline duration, real quality ladder, intelligent buffering, PiP, etc.
export const ModernPlayer: React.FC<ModernPlayerProps> = ({
  torrentId, fileId, fileName, subtitles: legacySubtitles, isTranscoding: legacyTranscoding, initialMode, traceId, playbackActionAt, onTheaterModeToggle
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const fallbackTraceRef = useRef(traceId || `play-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const actionAtRef = useRef(playbackActionAt || Date.now());
  const activeTraceId = traceId || fallbackTraceRef.current;

  const { data: playback } = usePlaybackInfo(torrentId, fileId, activeTraceId, actionAtRef.current);
  // P0: Avoid direct->remux reload on startup. The initial src must already use
  // the correct mode (from Details or filename guess) so the authoritative probe
  // arriving later does not reset the video element and waste downloaded pieces.
  const fallbackMode: 'direct' | 'remux' | 'transcode' =
    initialMode || (legacyTranscoding ? 'remux' : guessModeFromName(fileName));
  const [modeOverride, setModeOverride] = useState<'direct' | 'remux' | 'transcode' | null>(null);
  // Derive decision from authoritative playback config first, fallback to guessed mode
  const decision: 'direct'|'remux'|'transcode' = modeOverride || (playback?.playbackMode as any) || fallbackMode;
  const availability: string = playback?.availability || 'partial';
  const authoritativeDuration = playback?.duration ?? null;
  const probe = playback?.probe;
  const qualities = playback?.qualities || [];
  const audioTracks = playback?.audioTracks || [];
  // Merge legacy subtitles with playback subtitles (playback has full discovery)
  const subtitles = (playback?.subtitles?.length ? playback.subtitles : legacySubtitles) as SubtitleTrack[];

  // UI state (throttled)
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [current, setCurrent] = useState(0);
  const [durationState, setDurationState] = useState<number>(authoritativeDuration || 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const [theater, setTheater] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showSettings, setShowSettings] = useState(false);
  const [activeSubtitle, setActiveSubtitle] = useState<string>('off');
  const [_isFullscreen, setIsFullscreen] = useState(false);
  void _isFullscreen;
  const [startupPhase, setStartupPhase] = useState<'resolving'|'preparing'|'playing'|'error'>('resolving');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showPerf, setShowPerf] = useState(false);
  const [rebuffers, setRebuffers] = useState(0);
  const [lastBufferState, setLastBufferState] = useState<string>('HIGH');
  const [selectedQuality, setSelectedQuality] = useState<string>('Auto');
  const [audioDelayMs, setAudioDelayMs] = useState<number>(() => {
    const saved = Number(localStorage.getItem('player:audio-delay-ms') || 0);
    return Number.isFinite(saved) ? Math.max(-2000, Math.min(2000, Math.round(saved))) : 0;
  });
  const [scrubTime, setScrubTime] = useState<number | null>(null);

  const hideControlsTimeout = useRef<any>(null);
  const virtualStartRef = useRef(0);
  const lastSeekRef = useRef(0);
  const perfRef = useRef<{metaStart: number, firstByte?: number, loadedMetadata?: number, canPlay?: number, firstFrame?: number}>({ metaStart: performance.now() });
  const wasBuffering = useRef(false);
  const frameCallbackScheduledRef = useRef(false);
  const [seekState, setSeekState] = useState<{status:'seeking'|'buffering'|'playing', requestedTime:number, requestedAt:number} | null>(null);
  const lastRequestedTimeRef = useRef<number>(0);
  const scrubTimeRef = useRef<number | null>(null);
  const pointerScrubbingRef = useRef(false);
  const scrubCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekVerificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekGenerationRef = useRef(0);
  const reportedEventsRef = useRef(new Set<string>());
  const startupSchedulerStartedRef = useRef(false);
  const compatibilityFallbackAttemptedRef = useRef(false);

  const telemetrySnapshot = useCallback((overrides: Record<string, unknown> = {}) => {
    const video = videoRef.current;
    let ahead = 0;
    if (video?.buffered?.length) {
      try { ahead = Math.max(0, video.buffered.end(video.buffered.length - 1) - video.currentTime); } catch {}
    }
    const resolvedDuration = authoritativeDuration || (video && Number.isFinite(video.duration) ? video.duration : durationState) || 0;
    const estimatedBitrate = playback?.bitrate || playback?.totalBitrate || (playback?.size && resolvedDuration > 0 ? (playback.size * 8) / resolvedDuration : 0);
    return {
      userActionAt: actionAtRef.current,
      currentTime: Math.max(0, (video?.currentTime || 0) + virtualStartRef.current),
      requestedSeekTime: lastRequestedTimeRef.current || null,
      bufferedSeconds: ahead,
      mediaBitrate: estimatedBitrate || 0,
      duration: resolvedDuration,
      paused: video?.paused ?? true,
      seeking: video?.seeking ?? false,
      rebuffers,
      ...overrides,
    };
  }, [authoritativeDuration, durationState, playback?.bitrate, playback?.totalBitrate, playback?.size, rebuffers]);

  const reportTraceEvent = useCallback((event: string, data: Record<string, unknown> = {}, once = true) => {
    if (once && reportedEventsRef.current.has(event)) return;
    if (once) reportedEventsRef.current.add(event);
    apiService.reportPlaybackEvent(torrentId, fileId, activeTraceId, event, Date.now(), { ...telemetrySnapshot(), ...data }).catch(()=>{});
  }, [torrentId, fileId, activeTraceId, telemetrySnapshot]);

  // Auto-recover stuck 'preparing' when video is demonstrably playing (fixes center overlay lingering)
  useEffect(()=>{
    if (startupSchedulerStartedRef.current) return;
    startupSchedulerStartedRef.current = true;
    if(startupPhase !== 'playing' && !paused && current > 0.5) setStartupPhase('playing');
  },[paused, current, startupPhase]);

  // Quality handling — persist & apply
  useEffect(()=>{
    const saved = localStorage.getItem('player:quality');
    if(saved) setSelectedQuality(saved);
  },[]);
  useEffect(()=>{
    if(authoritativeDuration && authoritativeDuration>0) setDurationState(authoritativeDuration);
  },[authoritativeDuration]);
  useEffect(()=>{
    // Update duration when playback config arrives (handles fully seeded case)
    if(playback?.duration) setDurationState(playback.duration);
  },[playback?.duration]);

  // Start the authoritative scheduler immediately on player mount. Do not wait
  // for FFprobe/playback metadata before requesting the first playable pieces.
  useEffect(()=>{
    reportTraceEvent('T0_USER_ACTION', { userActionAt: actionAtRef.current });
    reportTraceEvent('T5_PLAYBACK_DATA_REQUESTED');
    console.log(`[STARTUP] trace=${activeTraceId} prioritize 0s immediately for ${fileName}`);
    apiService.prioritize(torrentId, fileId, 0, 'startup', {
      traceId: activeTraceId,
      userActionAt: actionAtRef.current,
      telemetry: telemetrySnapshot(),
    }).catch(()=>{});
  },[activeTraceId, fileId, fileName, reportTraceEvent, telemetrySnapshot, torrentId]);

  // Adaptive buffer controller — keeps playback-first, background torrent second
  useEffect(()=>{
    if(paused || durationState===0) return;
    const ahead = bufferedEnd - current;
    if(ahead < 5 && ahead >=0 && current > 0.5){
      const nextTime = Math.min(durationState - 1, current + ahead + 2);
      // Throttle to at most one prioritize per 3s
      const now = Date.now();
      if((window as any).__lastBufferPrio && now - (window as any).__lastBufferPrio < 3000) return;
      (window as any).__lastBufferPrio = now;
      console.log(`[BUFFER_CONTROLLER] ahead=${ahead.toFixed(1)}s LOW/CRITICAL → prioritize ${nextTime.toFixed(1)}s`);
      apiService.prioritize(torrentId, fileId, nextTime, 'buffer', {
        traceId: activeTraceId,
        userActionAt: actionAtRef.current,
        telemetry: telemetrySnapshot(),
      }).catch(()=>{});
    }
  },[activeTraceId, bufferedEnd, current, paused, durationState, torrentId, fileId, telemetrySnapshot]);

  // Build stream URL with decision + quality + startTime — avoid playback dep churn (only qualities/decison matter)
  const getUrl = useCallback((startTime: number = 0) => {
    return apiService.getStreamUrlWithDecision(torrentId, fileId, decision as any, startTime, undefined, activeTraceId, actionAtRef.current, audioDelayMs);
  }, [torrentId, fileId, decision, selectedQuality, qualities, activeTraceId, audioDelayMs]);

  const [src, setSrc] = useState<string>(() => getUrl(0));
  const lastSrcRef = useRef<string>(src);

  useEffect(() => {
    const next = getUrl(0);
    // Avoid resetting overlay while seamlessly playing (e.g. playback metadata arrival)
    if (next === lastSrcRef.current) return;
    // P0: Never interrupt a started stream for a late mode flip. If the video
    // already has progress or is playing, keep the current src — the initial
    // guessed mode is already correct in the common case, and a reload would
    // discard buffered pieces and restart TTFF.
    const video = videoRef.current;
    const hasProgress = current > 1 || (video && video.currentTime > 0.5) || (video && video.buffered.length > 0);
    if (hasProgress || startupPhase === 'playing') {
      lastSrcRef.current = next;
      return;
    }
    lastSrcRef.current = next;
    setSrc(next);
    virtualStartRef.current = 0;
    setStartupPhase('preparing');
    perfRef.current = { metaStart: performance.now() };
    frameCallbackScheduledRef.current = false;
  }, [getUrl]);

  // Handle quality change — preserve position
  const handleQualityChange = (label: string) => {
    const v = videoRef.current;
    const curPos = v ? (v.currentTime + virtualStartRef.current) : current;
    localStorage.setItem('player:quality', label);
    setSelectedQuality(label);
    setShowSettings(false);
    // Reload src at same position with new height
    if(v){
      // Need to defer so selectedQuality state updates before getUrl: compute url manually
      const newSrc = apiService.getStreamUrlWithDecision(torrentId, fileId, decision as any, (decision==='transcode'||decision==='remux') ? curPos : 0, undefined, activeTraceId, actionAtRef.current, audioDelayMs);
      lastSrcRef.current = newSrc;
      if(decision==='direct'){
        setSrc(newSrc);
        setTimeout(()=>v.play().catch(()=>{}),200);
      } else {
        virtualStartRef.current = curPos;
        setSrc(newSrc);
        setTimeout(()=>v.play().catch(()=>{}),300);
      }
    } else {
      setSrc(getUrl(0));
    }
  };

  const applyAudioDelay = useCallback((nextDelayMs: number) => {
    const next = Math.max(-2000, Math.min(2000, Math.round(nextDelayMs / 50) * 50));
    localStorage.setItem('player:audio-delay-ms', String(next));
    setAudioDelayMs(next);
    if (decision === 'direct') return;

    const video = videoRef.current;
    const resumeAt = Math.max(0, (video?.currentTime || 0) + virtualStartRef.current);
    const wasPlaying = video ? !video.paused : true;
    virtualStartRef.current = resumeAt;
    const nextSrc = apiService.getStreamUrlWithDecision(
      torrentId,
      fileId,
      decision,
      resumeAt,
      undefined,
      activeTraceId,
      actionAtRef.current,
      next,
    );
    lastSrcRef.current = nextSrc;
    setStartupPhase('preparing');
    setSrc(nextSrc);
    if (wasPlaying) window.setTimeout(() => videoRef.current?.play().catch(() => {}), 250);
    console.log(`[AUDIO_SYNC_ADJUST] manualDelayMs=${next} resumeAt=${resumeAt.toFixed(2)}`);
  }, [activeTraceId, decision, fileId, torrentId]);

  // Attach video events
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;

    const onPlay = () => setPaused(false);
    const onPause = () => setPaused(true);
    const onVolume = () => { setMuted(v.muted); setVolume(v.volume); localStorage.setItem('player:volume', String(v.volume)); localStorage.setItem('player:muted', String(v.muted)); };
    const onRate = () => setPlaybackRate(v.playbackRate);
    const onError = () => {
      const e = v.error;
      const incompatibleMedia = e?.code === MediaError.MEDIA_ERR_DECODE || e?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED;
      if (incompatibleMedia && decision === 'direct' && !compatibilityFallbackAttemptedRef.current) {
        compatibilityFallbackAttemptedRef.current = true;
        const resumeAt = Math.max(0, v.currentTime + virtualStartRef.current);
        console.warn(`[PLAYBACK_FALLBACK] ${decision}->lossless-remux mediaError=${e?.code} resumeAt=${resumeAt.toFixed(2)}s`);
        setErrorMsg(null);
        setStartupPhase('preparing');
        setModeOverride('remux');
        virtualStartRef.current = resumeAt;
        const fallbackUrl = apiService.getStreamUrlWithDecision(
          torrentId,
          fileId,
          'remux',
          resumeAt,
          undefined,
          activeTraceId,
          actionAtRef.current,
          audioDelayMs,
        );
        lastSrcRef.current = fallbackUrl;
        setSrc(fallbackUrl);
        window.setTimeout(() => v.play().catch(() => {}), 200);
        return;
      }
      setErrorMsg(e ? `PLAYBACK_ERROR ${e.code}: ${e.message}` : 'Unknown playback error');
      setStartupPhase('error');
    };
    const onLoaded = (event: Event) => {
      // Trust authoritative duration over video.duration for remux/transcode fragmented streams
      const auth = playback?.duration || authoritativeDuration;
      if(auth && auth>0) setDurationState(auth);
      else if(v.duration && isFinite(v.duration)) setDurationState(v.duration + virtualStartRef.current);
      if (event.type === 'loadedmetadata' && !perfRef.current.loadedMetadata) {
        perfRef.current.loadedMetadata = performance.now();
        reportTraceEvent('T10_VIDEO_METADATA_AVAILABLE', { duration: v.duration });
      }
      if (event.type === 'canplay' && !perfRef.current.canPlay) {
        perfRef.current.canPlay = performance.now();
        reportTraceEvent('T11_CANPLAY', { duration: v.duration });
      }
    };
    const onProgress = () => {
      if (!perfRef.current.firstByte && v.buffered.length > 0) perfRef.current.firstByte = performance.now();
    };
    const onWaiting = () => {
      if(!wasBuffering.current){ setRebuffers(c=>c+1); wasBuffering.current=true; }
      setLastBufferState('BUFFERING');
      reportTraceEvent('PLAYER_STATE', { seeking: v.seeking, paused: v.paused }, false);
      if(seekState?.status==='seeking') setSeekState(s=> s ? {...s, status:'buffering'} : s);
    };
    const onPlaying = () => {
      wasBuffering.current=false;
      setStartupPhase('playing');
      reportTraceEvent('T12_PLAYING', { duration: v.duration });
      if (!perfRef.current.firstFrame && !frameCallbackScheduledRef.current) {
        frameCallbackScheduledRef.current = true;
        const markFrame = (_now?: number, metadata?: VideoFrameCallbackMetadata) => {
          if (!perfRef.current.firstFrame) {
            perfRef.current.firstFrame = performance.now();
            const clickToFrameMs = Date.now() - actionAtRef.current;
            reportTraceEvent('T13_FIRST_FRAME', { duration: v.duration, mediaTime: metadata?.mediaTime ?? v.currentTime, clickToFrameMs });
            console.log(`[STARTUP_PROFILE_BROWSER] trace=${activeTraceId} networkData=${Math.round((perfRef.current.firstByte || perfRef.current.firstFrame) - perfRef.current.metaStart)}ms metadata=${Math.round((perfRef.current.loadedMetadata || perfRef.current.firstFrame) - perfRef.current.metaStart)}ms canPlay=${Math.round((perfRef.current.canPlay || perfRef.current.firstFrame) - perfRef.current.metaStart)}ms firstFrame=${Math.round(perfRef.current.firstFrame - perfRef.current.metaStart)}ms TTFF=${clickToFrameMs}ms mediaTime=${metadata?.mediaTime ?? v.currentTime}`);
          }
        };
        if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(markFrame);
        else requestAnimationFrame((now) => markFrame(now));
      }
      if(seekState) setSeekState({status:'playing', requestedTime: lastRequestedTimeRef.current, requestedAt: Date.now()});
      // Verify actual vs requested within tolerance
      if(lastRequestedTimeRef.current>10){
        const actual = v.currentTime + virtualStartRef.current;
        const diff = Math.abs(actual - lastRequestedTimeRef.current);
        console.log(`[PLAYBACK_CONFIRMED] via playing event requested=${lastRequestedTimeRef.current.toFixed(2)} actual=${actual.toFixed(2)} diff=${diff.toFixed(2)}`);
        if(diff>10) console.error(`[SEEK_FAILURE] playing event mismatch`);
      }
    };
    const onSeeking = () => {
      console.log(`[PLAYER_SEEK] seeking event currentTime=${v.currentTime.toFixed(2)} virtual=${virtualStartRef.current} target=${(v.currentTime+virtualStartRef.current).toFixed(2)}`);
      if(lastRequestedTimeRef.current) setSeekState({status:'seeking', requestedTime: lastRequestedTimeRef.current, requestedAt: Date.now()});
    };
    const onSeeked = () => {
      const actual = v.currentTime + virtualStartRef.current;
      console.log(`[PLAYBACK_CONFIRMED] seeked actual=${actual.toFixed(2)} requested=${lastRequestedTimeRef.current.toFixed(2)}`);
      setSeekState({status:'playing', requestedTime: lastRequestedTimeRef.current, requestedAt: Date.now()});
    };

    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    v.addEventListener('volumechange', onVolume);
    v.addEventListener('ratechange', onRate);
    v.addEventListener('error', onError);
    v.addEventListener('loadedmetadata', onLoaded);
    v.addEventListener('canplay', onLoaded);
    v.addEventListener('progress', onProgress);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('seeking', onSeeking);
    v.addEventListener('seeked', onSeeked);
    const savedVol = localStorage.getItem('player:volume');
    const savedMuted = localStorage.getItem('player:muted');
    const savedRate = localStorage.getItem('player:rate');
    if (savedVol) v.volume = parseFloat(savedVol);
    if (savedMuted) v.muted = savedMuted === 'true';
    if (savedRate) v.playbackRate = parseFloat(savedRate);

    // Subtitles
    const setupTracks = () => {
      const tracks = v.querySelectorAll('track');
      tracks.forEach(t => t.remove());
      subtitles.forEach(tr => {
        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = tr.language;
        track.srclang = tr.language.toLowerCase().slice(0,2);
        track.src = apiService.getSubtitleStreamUrl(torrentId, tr.fileId);
        track.default = false;
        v.appendChild(track);
      });
      applySubtitle(activeSubtitle);
    };
    setupTracks();

    // RAF loop for progress/buffer (250ms throttle, no per-frame React churn)
    let lastUiUpdate = 0;
    const loop = (ts: number) => {
      if (!v) return;
      try {
        if (v.buffered.length > 0) {
          const be = v.buffered.end(v.buffered.length - 1);
          if (ts - lastUiUpdate > 250) {
            const cur = v.currentTime + virtualStartRef.current;
            const buf = be + virtualStartRef.current;
            setBufferedEnd(buf);
            setCurrent(cur);
            // Duration: authoritative > video
            const auth = playback?.duration || authoritativeDuration;
            if(auth && auth>0) setDurationState(auth);
            else if (v.duration && !isNaN(v.duration) && isFinite(v.duration)) setDurationState(v.duration + virtualStartRef.current);
            // Buffer health states
            const ahead = buf - cur;
            let health: string = 'HIGH';
            if(ahead < 2) health='CRITICAL';
            else if(ahead < 5) health='LOW';
            else if(ahead < 15) health='HEALTHY';
            setLastBufferState(health);
            lastUiUpdate = ts;
          }
        } else if (ts - lastUiUpdate > 250) {
          setCurrent(v.currentTime + virtualStartRef.current);
          lastUiUpdate = ts;
        }
      } catch {}
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);

    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      if (e.code === 'ArrowRight') { e.preventDefault(); skip(10); }
      if (e.code === 'ArrowLeft') { e.preventDefault(); skip(-10); }
      if (e.code === 'KeyF') { e.preventDefault(); toggleFullscreen(); }
      if (e.code === 'KeyT') { e.preventDefault(); toggleTheater(); }
      if (e.code === 'KeyM') { e.preventDefault(); v.muted = !v.muted; }
      if (e.code === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.1); }
      if (e.code === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.1); }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', () => setIsFullscreen(!!document.fullscreenElement));

    return () => {
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('volumechange', onVolume);
      v.removeEventListener('ratechange', onRate);
      v.removeEventListener('error', onError);
      v.removeEventListener('loadedmetadata', onLoaded);
      v.removeEventListener('canplay', onLoaded);
      v.removeEventListener('progress', onProgress);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('seeking', onSeeking);
      v.removeEventListener('seeked', onSeeked);
      window.removeEventListener('keydown', onKey);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (scrubCommitTimerRef.current) clearTimeout(scrubCommitTimerRef.current);
      if (seekVerificationTimerRef.current) clearTimeout(seekVerificationTimerRef.current);
    };
  }, [subtitles, torrentId, fileId, playback, authoritativeDuration, activeTraceId, reportTraceEvent, decision, audioDelayMs]);

  useEffect(() => {
    const sendState = () => reportTraceEvent('PLAYER_STATE', telemetrySnapshot(), false);
    const timer = window.setInterval(sendState, 1000);
    return () => window.clearInterval(timer);
  }, [reportTraceEvent, telemetrySnapshot]);

  const applySubtitle = (mode: string) => {
    const v = videoRef.current;
    if (!v) return;
    const tracks = v.textTracks;
    for (let i=0;i<tracks.length;i++) tracks[i].mode = 'disabled';
    if (mode !== 'off') {
      const idx = parseInt(mode,10);
      if (!isNaN(idx) && tracks[idx]) tracks[idx].mode = 'showing';
      else {
        for (let i=0;i<tracks.length;i++) if ((tracks[i].label||'')===mode) tracks[i].mode='showing';
      }
      localStorage.setItem('player:subtitle', mode);
    } else {
      localStorage.setItem('player:subtitle', 'off');
    }
    setActiveSubtitle(mode);
  };

  useEffect(() => {
    const saved = localStorage.getItem('player:subtitle');
    if (saved) setTimeout(()=>applySubtitle(saved), 800);
    const savedRate = localStorage.getItem('player:rate');
    if(savedRate) setPlaybackRate(parseFloat(savedRate));
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(()=>setErrorMsg('Autoplay blocked — click play'));
    else v.pause();
    triggerShow();
  }, []);

  const skip = useCallback((sec: number) => {
    const v = videoRef.current;
    if (!v) return;
    const now = Date.now();
    if (now - lastSeekRef.current < 200) return;
    lastSeekRef.current = now;

    const dur = durationState || v.duration || authoritativeDuration || 0;
    const cur = (v.currentTime + virtualStartRef.current);
    let target = cur + sec;
    if (target < 0) target = 0;
    if (dur && target > dur - 1) target = dur - 1;

    console.log(`[SEEK_REQUEST] requestedTime=${target.toFixed(2)} cur=${cur.toFixed(2)} decision=${decision} avail=${availability}`);
    lastRequestedTimeRef.current = target;
    setSeekState({status:'seeking', requestedTime: target, requestedAt: Date.now()});
    // Proactive piece prioritization — do not block UI
    apiService.prioritize(torrentId, fileId, target, 'seek', { traceId: activeTraceId, userActionAt: actionAtRef.current, telemetry: telemetrySnapshot({ requestedSeekTime: target, seeking: true }) }).then(r=>console.log(`[PIECE_PRIORITY] prioritized`, r)).catch(()=>{});
    console.log(`[PLAYER_SEEK] currentTime=${target.toFixed(2)} virtualStart=${virtualStartRef.current}`);

    if (decision === 'transcode' || decision === 'remux') {
      if (Math.abs(target - cur) > 2) {
        console.log(`[TRANSCODE_REQUEST] startTime=${target} -> ${getUrl(target)}`);
        virtualStartRef.current = target;
        const newSrc = getUrl(target);
        lastSrcRef.current = newSrc;
        console.log(`[STREAM_REQUEST] url=${newSrc} mode=${decision}`);
        setSrc(newSrc);
        setTimeout(()=>{ v.play().catch(()=>{}); console.log(`[FIRST_MEDIA_DATA] expected position=${target}`); }, 300);
      } else {
        v.currentTime = target - virtualStartRef.current;
      }
    } else {
      console.log(`[STREAM_REQUEST] direct range seek target=${target} currentTime set`);
      v.currentTime = target;
    }
    triggerShow();
    // Verify after short delay
    setTimeout(()=>{
      const actual = (videoRef.current ? videoRef.current.currentTime + virtualStartRef.current : target);
      const diff = Math.abs(actual - target);
      console.log(`[PLAYBACK_CONFIRMED] requested=${target.toFixed(2)} actual=${actual.toFixed(2)} diff=${diff.toFixed(2)} ${diff>10 && target>10 ? 'CRITICAL_MISMATCH' : 'OK'}`);
      if(diff>10 && target>10) {
        console.error(`[SEEK_FAILURE] requested ${target} but actual ${actual} — fallback to 00:00 detected!`);
        setErrorMsg(`Seek mismatch: requested ${target.toFixed(0)}s but playing ${actual.toFixed(0)}s. Retrying...`);
        // Do not silently stay at 0: force re-prioritize and retry once
        apiService.prioritize(torrentId, fileId, target, 'seek', { traceId: activeTraceId, userActionAt: actionAtRef.current, telemetry: telemetrySnapshot({ requestedSeekTime: target, seeking: true }) }).catch(()=>{});
      } else {
        setSeekState({status:'playing', requestedTime: target, requestedAt: Date.now()});
      }
    }, 1200);
  }, [decision, durationState, getUrl, authoritativeDuration, availability, torrentId, fileId, activeTraceId, telemetrySnapshot]);

  const commitTimelineSeek = useCallback((val: number) => {
    const v = videoRef.current;
    if (!v) return;
    const generation = ++seekGenerationRef.current;
    console.log(`[SEEK_REQUEST] requestedTime=${val.toFixed(2)} via timeline decision=${decision}`);
    lastRequestedTimeRef.current = val;
    setSeekState({status:'seeking', requestedTime: val, requestedAt: Date.now()});
    apiService.prioritize(torrentId, fileId, val, 'seek', { traceId: activeTraceId, userActionAt: actionAtRef.current, telemetry: telemetrySnapshot({ requestedSeekTime: val, seeking: true }) }).then(r=>console.log(`[PIECE_PRIORITY] timeline`, r)).catch(()=>{});
    console.log(`[PLAYER_SEEK] currentTime=${val.toFixed(2)}`);
    if (decision === 'transcode' || decision === 'remux') {
      console.log(`[TRANSCODE_REQUEST] startTime=${val}`);
      virtualStartRef.current = val;
      const ns = getUrl(val);
      lastSrcRef.current = ns;
      console.log(`[STREAM_REQUEST] url=${ns}`);
      setSrc(ns);
      setTimeout(()=>{ v.play().catch(()=>{}); console.log(`[FIRST_MEDIA_DATA] expected ${val}`); }, 200);
    } else {
      console.log(`[STREAM_REQUEST] direct range seek ${val}`);
      v.currentTime = val;
    }
    if (seekVerificationTimerRef.current) clearTimeout(seekVerificationTimerRef.current);
    seekVerificationTimerRef.current = setTimeout(()=>{
      if (generation !== seekGenerationRef.current) return;
      const actual = (videoRef.current ? videoRef.current.currentTime + virtualStartRef.current : val);
      const diff = Math.abs(actual - val);
      console.log(`[PLAYBACK_CONFIRMED] requested=${val.toFixed(2)} actual=${actual.toFixed(2)} diff=${diff.toFixed(2)}`);
      if(diff>10 && val>10) console.error(`[SEEK_FAILURE] timeline mismatch`);
      else setSeekState({status:'playing', requestedTime: val, requestedAt: Date.now()});
      scrubTimeRef.current = null;
      setScrubTime(null);
    }, 1200);
  }, [decision, fileId, getUrl, torrentId, activeTraceId, telemetrySnapshot]);

  const scheduleTimelineSeek = (val: number) => {
    scrubTimeRef.current = val;
    setScrubTime(val);
    if (pointerScrubbingRef.current) return;
    if (scrubCommitTimerRef.current) clearTimeout(scrubCommitTimerRef.current);
    scrubCommitTimerRef.current = setTimeout(() => {
      scrubCommitTimerRef.current = null;
      const target = scrubTimeRef.current;
      if (target !== null) commitTimelineSeek(target);
    }, 120);
  };

  const onProgressSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    scheduleTimelineSeek(parseFloat(e.target.value));
  };

  const commitPointerScrub = () => {
    pointerScrubbingRef.current = false;
    if (scrubCommitTimerRef.current) clearTimeout(scrubCommitTimerRef.current);
    scrubCommitTimerRef.current = null;
    const target = scrubTimeRef.current;
    if (target !== null) commitTimelineSeek(target);
  };

  const toggleMute = () => { const v=videoRef.current; if(v) v.muted = !v.muted; };
  const toggleTheater = () => { const next=!theater; setTheater(next); onTheaterModeToggle?.(next); localStorage.setItem('player:theater', String(next)); };
  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else el.requestFullscreen().catch(()=>{});
  };
  const togglePip = async () => {
    const v = videoRef.current as any;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (v.requestPictureInPicture) await v.requestPictureInPicture();
    } catch {}
  };

  const triggerShow = () => {
    setShowControls(true);
    if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
    hideControlsTimeout.current = setTimeout(()=>setShowControls(false), 3000);
  };

  const formatTime = (s: number) => {
    if (!isFinite(s) || s<0 || s===null) return '0:00';
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = Math.floor(s%60);
    return h>0 ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}` : `${m}:${String(sec).padStart(2,'0')}`;
  };

  const playedPct = durationState ? (current/durationState)*100 : 0;
  const bufferedPct = durationState ? (bufferedEnd/durationState)*100 : 0;
  const bufferAhead = Math.max(0, bufferedEnd - current);
  // Determine color for buffer health badge
  const bufferColor = lastBufferState==='CRITICAL' ? 'text-red-400' : lastBufferState==='LOW' ? 'text-amber-400' : lastBufferState==='HEALTHY' ? 'text-emerald-400' : 'text-slate-400';

  // Resolve display qualities — only real ones (playback.qualities already filtered)
  const hasMultipleQualities = qualities.length > 2; // Auto + source => 2 means only source, no selector needed? But allow selector when source exists
  const displayQualities = qualities;

  // Source video is never downscaled or re-encoded. Slow-swarm state is shown
  // diagnostically rather than silently switching to a lossy rendition.
  const sourceBitrate = playback?.bitrate || playback?.totalBitrate || probe?.bitrate || 0;
  const swarmSpeed = playback?.downloadSpeed || 0;
  const slowSwarm = sourceBitrate > 0 && swarmSpeed > 0 && swarmSpeed < (sourceBitrate / 8) * 0.85;

  // Startup metrics
  const startupMs = (label: keyof typeof perfRef.current) => {
    const v = perfRef.current[label] as number | undefined;
    if(!v) return '-';
    return `${Math.round(v - perfRef.current.metaStart)}ms`;
  };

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
        src={src}
        className="w-full h-full aspect-video bg-black"
        crossOrigin="anonymous"
        playsInline
        autoPlay
        preload="auto"
        controls={false}
        onClick={togglePlay}
        onDoubleClick={(e)=>{
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          if (e.clientX - rect.left > rect.width/2) skip(10); else skip(-10);
        }}
      />

      {/* Loading / error — auto-hides once video is actually playing (fixes stuck overlay at 1:30) */}
      {startupPhase !== 'playing' && !errorMsg && paused && current < 0.5 && bufferedEnd < 2 && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 backdrop-blur-[2px] text-slate-200 gap-3">
          <div className="w-10 h-10 border-2 border-slate-600 border-t-primary rounded-full animate-spin" />
          <span className="text-xs font-semibold tracking-wider uppercase text-center px-6">
            {startupPhase==='resolving'?'Resolving torrent…':`Preparing ${decision} playback…`} • {fileName.slice(0,60)}
          </span>
          <span className="text-[10px] text-slate-400">
            {availability==='fully_available' ? 'Fully cached • Instant seek • Accurate timeline' : 'Peers syncing • Buffering first window'} • Mode: {decision}
          </span>
          {(authoritativeDuration || durationState > 0) ? <span className="text-[10px] text-emerald-400">Duration: {formatTime(authoritativeDuration || durationState)} • Full timeline ready</span> : <span className="text-[10px] text-amber-400">Resolving duration…</span>}
          <button onClick={()=>setStartupPhase('playing')} className="mt-2 text-[10px] px-3 py-1 rounded-full bg-white/10 hover:bg-white/20 border border-white/20 text-slate-200">Dismiss • Video is playing</button>
        </div>
      )}
      {errorMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 text-slate-200 gap-4 p-6 text-center">
          <p className="text-sm font-bold text-red-400">Playback failed ({decision})</p>
          <p className="text-xs font-mono bg-slate-900 p-3 rounded-lg border border-slate-800 max-w-lg break-all">{errorMsg}</p>
          <div className="flex gap-2">
            <button onClick={()=>{ setErrorMsg(null); setSrc(getUrl(0)); virtualStartRef.current=0; setStartupPhase('preparing'); setTimeout(()=>videoRef.current?.play().catch(()=>{}), 200); }} className="px-4 py-2 bg-primary hover:bg-red-600 text-white rounded-xl text-xs font-bold">Retry</button>
            <button onClick={()=>location.reload()} className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs">Reload</button>
          </div>
          {decision==='remux' && <p className="text-[10px] text-slate-500">Lossless remux unavailable. The source video codec may not be supported by this browser.</p>}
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

      {/* Seek state — visible during random-access seek */}
      {seekState && seekState.status !== 'playing' && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-slate-900/90 backdrop-blur border border-slate-800 rounded-full px-4 py-2 flex items-center gap-3 text-xs font-mono text-slate-200 shadow-xl z-10">
          <div className="w-3 h-3 border-2 border-slate-600 border-t-primary rounded-full animate-spin" />
          <span>{seekState.status==='seeking' ? 'Seeking...' : 'Buffering target...'}</span>
          <span className="text-white font-bold">{formatTime(seekState.requestedTime)}</span>
          <span className="text-slate-400">• {bufferAhead.toFixed(1)}s buffer</span>
          <span className={`text-[10px] px-2 py-0.5 rounded-full border ${availability==='fully_available'?'bg-blue-500/20 text-blue-400':'bg-amber-500/20 text-amber-400'}`}>{availability==='fully_available'?'FULLY_AVAILABLE':'PARTIAL'}</span>
        </div>
      )}

      {/* Center controls — visible when playing or when video has current time */}
      <div className={`absolute inset-0 flex items-center justify-center gap-6 bg-black/20 transition-opacity duration-300 ${showControls && (startupPhase==='playing' || (!paused && current>0.5)) ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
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
            <span className={`hidden xl:inline text-[10px] font-mono ${bufferColor}`}>{bufferAhead.toFixed(1)}s buffer • {lastBufferState}</span>
          </div>

          <div className="flex items-center gap-1">
            <button onClick={()=>setShowPerf(v=>!v)} className={`hidden sm:flex p-2 hover:bg-white/10 rounded-lg ${showPerf?'text-emerald-400 bg-emerald-500/10':'text-slate-300'}`} title="Diagnostics"><Gauge className="w-5 h-5" /></button>
            <div className="relative">
              <button onClick={()=>setShowSettings(v=>!v)} className={`p-2 hover:bg-white/10 rounded-lg ${showSettings?'text-white bg-white/10':'text-slate-300'}`}><Settings className="w-5 h-5" /></button>
              {showSettings && (
                <div className="absolute bottom-12 right-0 bg-slate-900 border border-slate-800 rounded-xl shadow-2xl p-3 w-72 flex flex-col gap-3 z-20">
                  {/* Quality */}
                  <div>
                    <span className="text-[10px] font-bold tracking-widest text-slate-500 uppercase flex items-center gap-1"><Film className="w-3 h-3" /> Quality {hasMultipleQualities? '' : '(source only)'}</span>
                    <div className="flex flex-col gap-1 mt-1">
                      {displayQualities.length===0 ? <span className="text-xs text-slate-500">Auto</span> :
                        displayQualities.map(q=>(
                          <button key={q.label} onClick={()=>handleQualityChange(q.label)} className={`text-left px-2 py-1.5 rounded-lg text-xs flex justify-between ${selectedQuality===q.label?'bg-primary text-white':'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>
                            <span>{q.label} {q.isAuto? '(Auto)': q.isSource? '• Source':''}</span>
                            <span className="text-[10px] opacity-70">{q.width? `${q.width}x${q.height}`:''}</span>
                          </button>
                        ))
                      }
                    </div>
                    {!hasMultipleQualities && <p className="text-[10px] text-slate-500 mt-1">Only source resolution exposed — no fake 1080p for 720p source.</p>}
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
                        {audioTracks.map((at, idx)=>(
                          <div key={idx} className="px-2 py-1 rounded-lg bg-slate-800 text-xs text-slate-300">{at.title} • {at.codec} {at.channels? `${at.channels}ch`:''}</div>
                        ))}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-1">Multiple audio tracks detected via ffprobe. Browser switching requires MSE/HLS.</p>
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
          <div><span className="text-slate-500">Startup</span><br/>network {startupMs('firstByte')} • meta {startupMs('loadedMetadata')} • canPlay {startupMs('canPlay')} • frame {startupMs('firstFrame')}</div>
          <div><span className="text-slate-500">Buffer health</span><br/><span className={bufferColor}>{lastBufferState}</span> • Rebuffers {rebuffers} • Seek {seekState?.status || 'idle'}</div>
          <div className="col-span-2 md:col-span-4 text-[10px] text-slate-500 border-t border-slate-800 pt-2">
            Qualities: {qualities.map(q=>q.label).join(', ')||'Auto'} • Duration: {authoritativeDuration? formatTime(authoritativeDuration):'loading...'} • Timeline: {durationState? formatTime(durationState):'0:00'} • Current {formatTime(current)} • Large-file fast start: only startup window prioritized, rest background
          </div>
        </div>
      )}

      <style>{`
        input[type="range"]::-webkit-slider-thumb { -webkit-appearance:none; width:14px; height:14px; border-radius:50%; background:#e50914; border:2px solid #fff; box-shadow:0 1px 6px rgba(0,0,0,0.5); cursor:pointer; }
        input[type="range"]::-moz-range-thumb { width:14px; height:14px; border-radius:50%; background:#e50914; border:2px solid #fff; cursor:pointer; }
      `}</style>
    </div>
  );
};
