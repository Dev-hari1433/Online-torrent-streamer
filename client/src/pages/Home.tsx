import React, { useState, useRef } from 'react';
import { useTorrents } from '../hooks/useTorrents';
import { useSocket } from '../context/SocketContext';
import { Button } from '../components/UI/Button';
import { Progress } from '../components/UI/Progress';
import { useToast } from '../components/UI/Toast';
import { Magnet, Upload, Trash2, Users, Download, UploadCloud, Film } from 'lucide-react';

interface HomeProps {
  onNavigate: (view: 'details' | 'player' | 'analytics', params?: { torrentId?: string; fileId?: string; fileName?: string }) => void;
}

export const Home: React.FC<HomeProps> = ({ onNavigate }) => {
  const { torrents, addMagnet, uploadTorrent, removeTorrent, isAddingMagnet, isUploadingTorrent } = useTorrents();
  const { stats } = useSocket();
  const { toast } = useToast();
  const [magnetUrl, setMagnetUrl] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Use websocket stats if connected, else fall back to React Query fetched data
  const liveTorrents = stats?.sessions && stats.sessions.length > 0 ? stats.sessions : torrents;

  const handleMagnetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!magnetUrl.trim()) return;

    try {
      toast('Resolving torrent metadata...', 'info');
      const res = await addMagnet(magnetUrl);
      toast(`Added torrent: ${res.name}`, 'success');
      setMagnetUrl('');
      onNavigate('details', { torrentId: res.torrentId });
    } catch (err: any) {
      const errMsg = err.response?.data?.error || err.message || 'Failed to add magnet URL';
      toast(errMsg, 'error');
    }
  };

  const handleFileUpload = async (file: File) => {
    if (!file.name.endsWith('.torrent')) {
      toast('Please upload a valid .torrent file', 'error');
      return;
    }

    try {
      toast('Uploading torrent file...', 'info');
      const res = await uploadTorrent(file);
      toast(`Uploaded torrent: ${res.name}`, 'success');
      onNavigate('details', { torrentId: res.torrentId });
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
                    <span>{torrent.isReady ? 'Downloading / Seeding' : 'Connecting to Swarm...'}</span>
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
