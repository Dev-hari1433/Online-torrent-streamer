declare module 'webtorrent' {
  export interface Instance {
    add(input: string | Buffer, opts?: any, cb?: (torrent: Torrent) => void): Torrent;
    on(event: 'error', cb: (err: any) => void): this;
    torrents: Torrent[];
    destroy(cb?: () => void): void;
  }

  export interface TorrentFile {
    name: string;
    length: number;
    path: string;
    select(): void;
    deselect(): void;
    createReadStream(opts?: { start: number; end: number }): any;
  }

  export interface Torrent {
    name: string;
    infoHash: string;
    length: number;
    progress: number;
    downloadSpeed: number;
    uploadSpeed: number;
    numPeers: number;
    downloaded: number;
    uploaded: number;
    files: TorrentFile[];
    pieces: any[];
    pieceLength: number;
    select(start: number, end: number, priority: number): void;
    deselect(start: number, end: number, priority: number): void;
    destroy(cb?: () => void): void;
    on(event: 'metadata' | 'download' | 'upload' | 'done' | 'error', cb: (...args: any[]) => void): this;
  }

  export default class WebTorrent {
    constructor();
    add(input: string | Buffer, opts?: any, cb?: (torrent: Torrent) => void): Torrent;
    on(event: 'error', cb: (err: any) => void): this;
    torrents: Torrent[];
    destroy(cb?: () => void): void;
  }
}
