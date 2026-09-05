import fs from 'fs';
import path from 'path';
import net from 'net';

interface Contact { host: string; port: number }
const MAX_CONTACTS = 64;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Small restart hint, not a trusted routing table. Restored nodes must answer
 * the DHT client's ping before they become routing contacts. No torrent hashes,
 * media, node identity or tracker credentials are persisted here. */
export class DhtRoutingCache {
  constructor(private readonly filename: string) {}

  private contacts(input: unknown): Contact[] {
    if (!Array.isArray(input)) return [];
    const seen = new Set<string>();
    return input.filter((node): node is Contact => {
      if (!node || typeof node.host !== 'string' || net.isIP(node.host) !== 4 || !Number.isInteger(node.port) || node.port < 1 || node.port > 65535) return false;
      const [a, b] = node.host.split('.').map(Number);
      if (a === 0 || a === 10 || a === 127 || a >= 224 ||
          (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
      const key = `${node.host}:${node.port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_CONTACTS).map(({ host, port }) => ({ host, port }));
  }

  restore(dht: any): number {
    try {
      if (fs.statSync(this.filename).size > 32 * 1024) return 0;
      const saved = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      if (!Number.isFinite(saved.savedAt) || Date.now() - saved.savedAt > MAX_AGE_MS || saved.savedAt > Date.now()) return 0;
      const nodes = this.contacts(saved.nodes);
      for (const node of nodes) dht.addNode(node); // No id: library verifies by ping.
      return nodes.length;
    } catch { return 0; } // Missing/stale state never prevents startup.
  }

  save(dht: any): number {
    try {
      const nodes = this.contacts(dht?.nodes?.toArray?.());
      if (!nodes.length) return 0; // Do not overwrite good hints with an empty table.
      fs.mkdirSync(path.dirname(this.filename), { recursive: true });
      const temporary = `${this.filename}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ savedAt: Date.now(), nodes }));
      fs.renameSync(temporary, this.filename);
      return nodes.length;
    } catch (error: any) {
      console.warn(`[DHT_CACHE_WRITE_FAILED] ${error?.code || 'unknown'}`);
      return 0;
    }
  }
}
