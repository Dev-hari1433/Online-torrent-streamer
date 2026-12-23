import React, { useState, useRef, useEffect } from 'react';
import { useTorrents } from '../hooks/useTorrents';
import { useSocket } from '../context/SocketContext';
import { Button } from '../components/UI/Button';
import { Progress } from '../components/UI/Progress';
import { useToast } from '../components/UI/Toast';
import { Magnet, Upload, Trash2, Users, Download, UploadCloud, Film, Search, Wifi, AlertTriangle, RefreshCw, Clock } from 'lucide-react';

interface HomeProps {
  onNavigate: (view: 'details' | 'player' | 'analytics', params?: { torrentId?: string; fileId?: string; fileName?: string; autoPlay?: boolean }) => void;
}

export const Home: React.FC<HomeProps> = ({ onNavigate }) => {
  const { torrents, addMagnet, uploadTorrent, removeTorrent, isAddingMagnet, isUploadingTorrent } = useTorrents();
  const { stats } = useSocket();
  const { toast } = useToast();
  const [magnetUrl, setMagnetUrl] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [discovery, setDiscovery] = useState<{id?:string, stage:string, infoHash?:string, elapsedMs?:number, trackersMerged?:number, peersDiscovered?:number, peersConnected?:number, errorCode?:string, errorMsg?:string, show:boolean}>({stage:'IDLE', show:false});

  // Use websocket stats if connected, else fall back to React Query fetched data
  // An empty WebSocket list is authoritative. Falling back only when stats is
  // absent prevents a removed backend session from lingering as a stale card.
  const liveTorrents = stats?.sessions ?? torrents;

  const handleMagnetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!magnetUrl.trim()) return;
    const trimmed = magnetUrl.trim();
    // Immediate local validation preview
    setDiscovery({stage:'Validating magnet...', show:true});
    try {
      toast('Validating magnet...', 'info');
      setDiscovery({stage:'Validating magnet...', show:true});
      // Local quick check for infohash format before server
      if(!/^magnet:\?.*xt=urn:btih:/i.test(trimmed)){
        throw { response:{data:{error:'Invalid magnet: it must contain xt=urn:btih:', code:'INVALID_MAGNET'}}};
      }
      setDiscovery({stage:'Searching for torrent metadata...', show:true});
      toast('Searching peer network...', 'info');
      const res = await addMagnet(trimmed);
      toast(`Added torrent: ${res.name}`, 'success');
      setDiscovery({stage:'Torrent ready', show:false});
      setMagnetUrl('');
      onNavigate('details', { torrentId: res.torrentId, autoPlay: true });
    } catch (err: any) {
      const data = err.response?.data;
      const code = data?.code || '';
      const discoveryState = data?.discoveryState;
      let errMsg = data?.error || err.message || 'Failed to add magnet URL';
      let stage = 'Error';
      if(code==='INVALID_MAGNET') stage='Invalid magnet';
      else if(code==='NO_PEERS_FOUND_YET' || code==='TEMPORARY_DISCOVERY_TIMEOUT') stage='No peers found yet';
      else if(code==='PEERS_FOUND_BUT_UNREACHABLE') stage='Peers found but unreachable';
      else if(code==='METADATA_NOT_AVAILABLE') stage='Peers connected but metadata not available';
      else if(code==='LIKELY_INACTIVE_SWARM') stage='Likely inactive swarm';
      else if(discoveryState) stage=discoveryState.stage || stage;

      const isRetryable = ['NO_PEERS_FOUND_YET','TEMPORARY_DISCOVERY_TIMEOUT','PEERS_FOUND_BUT_UNREACHABLE','METADATA_NOT_AVAILABLE','LIKELY_INACTIVE_SWARM'].includes(code);
      setDiscovery({
        stage,
        infoHash: discoveryState?.infoHash,
        elapsedMs: discoveryState?.elapsedMs,
        trackersMerged: discoveryState?.trackersMerged,
        peersDiscovered: discoveryState?.peersDiscovered,
        peersConnected: discoveryState?.peersConnected,
        errorCode: code,
        errorMsg: errMsg,
        show:true,
      });
      toast(`${code ? '['+code+'] ' : ''}${errMsg}`, 'error');
      // If retryable, keep discovery visible with retry button; otherwise show for 6s
      if(!isRetryable) setTimeout(()=> setDiscovery(s=> s.show ? {...s, show:false}: s), 6000);
    }
  };

  const handleRetryDiscovery = async () => {
    if(!discovery.infoHash) return;
    // Find torrent id that failed? We don't have id yet because add failed before session creation.
    // For retry, user must resubmit magnet; we just clear and let them click Stream again with same magnet.
    toast('Retrying discovery — re-announcing trackers...', 'info');
    setDiscovery(s=> ({...s, stage:'Retrying discovery...'}));
    // Try to trigger retry via resubmitting same magnet (server will deduplicate if session exists)
    try {
      const res = await addMagnet(magnetUrl);
      toast(`Retry succeeded: ${res.name}`, 'success');
      setDiscovery({stage:'Torrent ready', show:false});
      setMagnetUrl('');
      onNavigate('details', { torrentId: res.torrentId, autoPlay: true });
    } catch(err:any){
      const data = err.response?.data;
      toast(data?.error || 'Retry failed', 'error');
      setDiscovery(s=> ({...s, stage: data?.code || 'Retry failed', errorMsg: data?.error}));
    }
  };

  // Poll discovery state for active session if needed (when details page not yet reached)
  useEffect(()=>{
    if(!discovery.show || !discovery.infoHash) return;
    // If we have no id, poll is not useful; otherwise poll discovery endpoint
    return;
  },[discovery]);

  const handleFileUpload = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.torrent')) {
      toast('Please upload a valid .torrent file', 'error');
      return;
    }

    try {
      toast('Uploading torrent file...', 'info');
      const res = await uploadTorrent(file);
      toast(`Uploaded torrent: ${res.name}`, 'success');
      onNavigate('details', { torrentId: res.torrentId, autoPlay: true });
    } catch (err: any) {
      const errMsg = err.response?.data?.error || err.message || 'Failed to upload torrent';
      toast(errMsg, 'error');
    }
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);

    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileUpload(e.dataTransfer.files[0]);
    }
  };

  const handleDelete = async (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation(); // Avoid triggering open card navigation
    if (confirm(`Are you sure you want to remove "${name}" and delete its downloaded cache?`)) {
      try {
        await removeTorrent(id);
        toast(`Removed torrent: ${name}`, 'success');
      } catch (err: any) {
        toast('Failed to remove torrent', 'error');
      }
    }
  };

  const formatSpeed = (bytesPerSecond: number) => {
    if (bytesPerSecond === 0) return '0 B/s';
    const k = 1024;
    const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    const i = Math.floor(Math.log(bytesPerSecond) / Math.log(k));
    return parseFloat((bytesPerSecond / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const getActivityLabel = (torrent: typeof liveTorrents[number]) => {
    if (!torrent.isReady) return 'Connecting to Swarm...';
    if (torrent.progress >= 100) return 'Fully cached • ready to play / seed';
    switch (torrent.peerHealth?.status) {
      case 'SEARCHING_PEERS': return 'Searching for reachable peers...';
      case 'WAITING_FOR_UNCHOKE': return 'Peers connected • waiting for upload slot';
      case 'PEERS_MISSING_WINDOW': return 'Peers connected • finding video pieces';
      case 'REQUESTING': return 'Requesting prioritized video pieces...';
      case 'DOWNLOADING': return 'Downloading prioritized video buffer';
      default: return 'Downloading / Seeding';
    }
  };

  return (
    <div className="flex flex-col gap-10">
      {/* Premium Hero section */}
      <section className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-red-950/20 via-slate-950 to-slate-950 border border-slate-900/80 p-8 md:p-12 flex flex-col gap-6">
        <div className="absolute top-0 right-0 w-80 h-80 bg-primary/10 rounded-full filter blur-[80px] pointer-events-none" />
        <div className="absolute bottom-0 left-20 w-60 h-60 bg-accent/5 rounded-full filter blur-[60px] pointer-events-none" />

        <div className="flex flex-col gap-3 max-w-2xl z-10">
          <span className="text-primary font-bold text-xs uppercase tracking-widest">Next Generation Torrent Streaming</span>
          <h1 className="text-4xl md:text-5xl font-extrabold text-white leading-tight">
            Stream movies and audio directly in your browser.
          </h1>
          <p className="text-slate-400 text-sm md:text-base leading-relaxed">
            No more waiting for downloads to finish. Paste a magnet link or drag in a torrent file to start watching instantly with premium media transcoding and sequential prioritization.
          </p>
        </div>
      </section>

      {/* Inputs Section */}
      <section className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        {/* Magnet link input */}
        <div className="lg:col-span-3 glass p-6 rounded-2xl border border-slate-800/80 flex flex-col justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h3 className="text-lg font-bold text-slate-100 flex items-center gap-2">
              <Magnet className="w-5 h-5 text-primary" /> Paste Magnet URI
            </h3>
            <p className="text-xs text-slate-400">Add a torrent stream instantly via any magnet link address.</p>
          </div>

          <form onSubmit={handleMagnetSubmit} className="flex gap-3">
            <input
              type="text"
              value={magnetUrl}
              onChange={(e) => setMagnetUrl(e.target.value)}
              placeholder="magnet:?xt=urn:btih:..."
              className="flex-1 bg-slate-900/80 border border-slate-800 rounded-xl px-4 py-3 text-sm text-slate-100 focus:outline-none focus:border-primary/50 transition-colors"
            />
            <Button type="submit" isLoading={isAddingMagnet}>
              Stream
            </Button>
          </form>
        </div>

        {/* File Drag and Drop */}
        <div
          onDragEnter={handleDrag}
          onDragOver={handleDrag}
          onDragLeave={handleDrag}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          className={`lg:col-span-2 border-2 border-dashed rounded-2xl p-6 flex flex-col items-center justify-center gap-3 cursor-pointer transition-all duration-300 ${
            dragActive
              ? 'border-primary bg-primary/5'
              : 'border-slate-800 hover:border-slate-700 hover:bg-slate-900/30'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".torrent"
            onChange={(e) => e.target.files?.[0] && handleFileUpload(e.target.files[0])}
            className="hidden"
          />
          <div className="bg-slate-900 p-3 rounded-xl border border-slate-800">
            <Upload className={`w-5 h-5 text-slate-400 ${isUploadingTorrent ? 'animate-bounce' : ''}`} />
          </div>
          <div className="text-center">
            <p className="text-sm font-semibold text-slate-200">Drag & Drop .torrent file</p>
            <p className="text-xs text-slate-400 mt-1">or click to browse local files (max 50MB)</p>
          </div>
        </div>
      </section>

      {/* Discovery live status — replaces generic timeout with staged UI */}
      {discovery.show && (
        <section className={`rounded-2xl border p-5 flex flex-col gap-4 ${discovery.errorCode ? 'bg-red-950/20 border-red-900/50' : 'bg-slate-900/50 border-slate-800'}`}>
          <div className="flex items-center gap-3">
            {discovery.errorCode ? <AlertTriangle className="w-5 h-5 text-red-400" /> : <Search className="w-5 h-5 text-primary animate-pulse" />}
            <div className="flex-1">
              <h4 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                {discovery.stage}
                {!discovery.errorCode && <span className="text-xs font-normal text-slate-400">— live discovery</span>}
              </h4>
              {discovery.infoHash && <p className="text-[11px] font-mono text-slate-500">infoHash {discovery.infoHash.slice(0,16)}…</p>}
            </div>
            {discovery.errorCode && (
              <span className="text-[10px] px-2 py-1 rounded bg-red-500/20 border border-red-500/30 text-red-300 font-mono">{discovery.errorCode}</span>
            )}
          </div>
          {discovery.errorCode ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs text-red-300 leading-relaxed">{discovery.errorMsg}</p>
              <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Trackers</span><br/><span className="text-slate-200">{discovery.trackersMerged ?? '-'}</span></div>
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Discovered</span><br/><span className="text-slate-200">{discovery.peersDiscovered ?? 0}</span></div>
                <div className="bg-slate-900 rounded-lg p-2 border border-slate-800"><span className="text-slate-500">Connected</span><br/><span className="text-slate-200">{discovery.peersConnected ?? 0}</span></div>
              </div>
              <div className="flex gap-2">
                <Button onClick={handleRetryDiscovery} className="flex items-center gap-1.5"><RefreshCw className="w-3.5 h-3.5" /> Retry Discovery</Button>
                <Button variant="ghost" onClick={()=> setDiscovery({stage:'IDLE', show:false})}>Dismiss</Button>
              </div>
              <p className="text-[11px] text-slate-500">We tried multiple trackers + DHT before declaring inactive. Check Docker UDP/WSS if trackers/DHT unreachable.</p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Clock className="w-3.5 h-3.5" />
                <span>Contacting trackers • Searching peer network • DHT lookup</span>
              </div>
              <div className="flex gap-2 text-[11px] font-mono">
                <span className="px-2 py-1 bg-slate-900 rounded border border-slate-800 text-slate-400 flex items-center gap-1"><Wifi className="w-3 h-3" /> Trackers {discovery.trackersMerged ?? '…'}</span>
                <span className="px-2 py-1 bg-slate-900 rounded border border-slate-800 text-slate-400">Peers {discovery.peersConnected ?? 0}/{discovery.peersDiscovered ?? 0}</span>
                {discovery.elapsedMs && <span className="px-2 py-1 bg-slate-900 rounded border border-slate-800 text-slate-400">{(discovery.elapsedMs/1000).toFixed(1)}s</span>}
              </div>
              <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
                <div className="h-full bg-primary animate-pulse" style={{width: discovery.stage.includes('Validating') ? '15%' : discovery.stage.includes('Searching') ? '55%' : '85%'}} />
              </div>
              <p className="text-[11px] text-slate-500">Valid magnet, multiple discovery (trackers/DHT) in progress — not marked inactive until full timeout.</p>
            </div>
          )}
        </section>
      )}

      {/* Active Torrent Streams List */}
      <section className="flex flex-col gap-4">
        <h2 className="text-xl font-bold text-slate-100 flex items-center gap-2">
          <Film className="w-5 h-5 text-primary" /> Active Torrent Streams
        </h2>

        {liveTorrents.length === 0 ? (
          <div className="glass p-12 rounded-2xl border border-slate-800/80 text-center flex flex-col items-center gap-4">
            <div className="p-4 bg-slate-900/50 rounded-full border border-slate-800">
              <Film className="w-8 h-8 text-slate-600" />
            </div>
            <div>
              <p className="text-slate-300 font-semibold text-sm">No Active Streams</p>
              <p className="text-slate-500 text-xs mt-1">Add a magnet link or torrent file above to initiate your first streaming session.</p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {liveTorrents.map((torrent) => (
              <div
                key={torrent.id}
                onClick={() => onNavigate('details', { torrentId: torrent.id })}
                className="glass glass-hover p-5 rounded-2xl border border-slate-800/80 flex flex-col gap-4 cursor-pointer transition-all duration-300"
              >
                {/* Header */}
                <div className="flex items-start justify-between gap-4">
                  <div className="flex flex-col gap-1 overflow-hidden">
                    <span className="font-bold text-slate-200 text-sm truncate" title={torrent.name}>
                      {torrent.name}
                    </span>
                    <span className="text-xs text-slate-400 font-sans">
                      Size: {formatBytes(torrent.size)}
                    </span>
                  </div>
                  <Button
                    variant="ghost"
                    onClick={(e) => handleDelete(e, torrent.id, torrent.name)}
                    className="p-2 hover:bg-slate-900 rounded-lg text-slate-400 hover:text-red-500 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>

                {/* Progress bar info */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex justify-between text-xs font-semibold text-slate-300">
                    <span>{getActivityLabel(torrent)}</span>
                    <span>{torrent.progress}%</span>
                  </div>
                  <Progress value={torrent.progress} color={torrent.progress === 100 ? 'success' : 'primary'} />
                </div>

                {/* Grid speed elements */}
                <div className="grid grid-cols-3 gap-2 border-t border-slate-900/80 pt-3">
                  <div className="flex flex-col gap-0.5 text-center">
                    <span className="text-[10px] text-slate-500 uppercase font-semibold">Peers</span>
                    <span className="text-xs font-bold text-slate-200 flex items-center justify-center gap-1">
                      <Users className="w-3.5 h-3.5 text-emerald-400" /> {torrent.numPeers}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5 text-center">
                    <span className="text-[10px] text-slate-500 uppercase font-semibold">Download</span>
                    <span className="text-xs font-bold text-slate-200 flex items-center justify-center gap-1">
                      <Download className="w-3.5 h-3.5 text-primary" /> {formatSpeed(torrent.downloadSpeed)}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5 text-center">
                    <span className="text-[10px] text-slate-500 uppercase font-semibold">Upload</span>
                    <span className="text-xs font-bold text-slate-200 flex items-center justify-center gap-1">
                      <UploadCloud className="w-3.5 h-3.5 text-accent" /> {formatSpeed(torrent.uploadSpeed)}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
