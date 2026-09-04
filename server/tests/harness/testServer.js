/**
 * Test Server Harness for Torrent Streamer E2E Test Suite
 * Boots an in-memory or ephemeral Express server mounting torrentRoutes,
 * allowing opaque-box HTTP testing of streaming, range requests, and prioritization.
 */

const http = require('http');
const express = require('express');
const path = require('path');

let torrentRoutes;
let TorrentManager;

try {
  const routesMod = require('../../dist/routes/torrentRoutes');
  torrentRoutes = routesMod.default || routesMod;
  const mgrMod = require('../../dist/torrent/TorrentManager');
  TorrentManager = mgrMod.TorrentManager;
} catch (e) {
  console.warn('[TestHarness] Could not load dist modules directly:', e.message);
}

class TestServer {
  constructor(options = {}) {
    this.server = null;
    this.port = 0;
    this.baseUrl = options.baseUrl || process.env.TEST_SERVER_URL || null;
    this.managedSessions = new Set();
  }

  async start() {
    if (this.baseUrl) {
      console.log(`[TestHarness] Using external server at: ${this.baseUrl}`);
      return this;
    }

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));

    if (torrentRoutes) {
      app.use('/api/torrents', torrentRoutes);
    }

    // Health / root endpoints
    app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

    // Global test error handler
    app.use((err, _req, res, _next) => {
      res.status(err.status || 500).json({ error: err.message || 'Internal Server Error', code: err.code });
    });

    return new Promise((resolve, reject) => {
      this.server = http.createServer(app);
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address();
        this.port = typeof addr === 'object' ? addr.port : 0;
        this.baseUrl = `http://127.0.0.1:${this.port}`;
        resolve(this);
      });
      this.server.on('error', reject);
    });
  }

  /**
   * Registers a mock or synthetic session into TorrentManager singleton.
   */
  registerSession(session) {
    if (TorrentManager) {
      const manager = TorrentManager.getInstance();
      if (manager && manager.sessions) {
        manager.sessions.set(session.id, session);
        this.managedSessions.add(session.id);
      }
    }
  }

  /**
   * Removes session from manager.
   */
  removeSession(id) {
    if (TorrentManager) {
      const manager = TorrentManager.getInstance();
      if (manager && manager.sessions) {
        manager.sessions.delete(id);
        this.managedSessions.delete(id);
      }
    }
  }

  /**
   * Performs an HTTP request against the test server.
   */
  async request(method, reqPath, options = {}) {
    const url = new URL(reqPath, this.baseUrl);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, String(v));
        }
      }
    }

    return new Promise((resolve, reject) => {
      const reqOptions = {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: options.headers || {},
      };

      const req = http.request(reqOptions, (res) => {
        const chunks = [];
        let totalLength = 0;

        res.on('data', (chunk) => {
          chunks.push(chunk);
          totalLength += chunk.length;
          // Option to abort early after reading N bytes (for infinite chunked transcode streams)
          if (options.maxBytes && totalLength >= options.maxBytes) {
            req.destroy();
          }
        });

        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let body = buffer.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            json,
            buffer,
          });
        });

        res.on('close', () => {
          // If aborted early via maxBytes
          const buffer = Buffer.concat(chunks);
          let body = buffer.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            json,
            buffer,
          });
        });
      });

      req.on('error', (err) => {
        // Handle client abort gracefully
        if (options.maxBytes && err.code === 'ECONNRESET') {
          resolve({ status: 200, headers: {}, body: '', json: null, buffer: Buffer.alloc(0) });
          return;
        }
        reject(err);
      });

      if (options.timeout) {
        req.setTimeout(options.timeout, () => {
          req.destroy(new Error('Request timed out'));
        });
      }

      if (options.body) {
        if (typeof options.body === 'object' && !Buffer.isBuffer(options.body)) {
          req.setHeader('Content-Type', 'application/json');
          req.write(JSON.stringify(options.body));
        } else {
          req.write(options.body);
        }
      }

      req.end();
    });
  }

  async get(reqPath, query, headers) {
    return this.request('GET', reqPath, { query, headers });
  }

  async post(reqPath, body, query, headers) {
    return this.request('POST', reqPath, { body, query, headers });
  }

  async head(reqPath, query, headers) {
    return this.request('HEAD', reqPath, { query, headers });
  }

  async close() {
    for (const id of this.managedSessions) {
      this.removeSession(id);
    }
    if (this.server) {
      return new Promise((resolve) => {
        this.server.close(() => resolve());
      });
    }
  }
}

module.exports = {
  TestServer,
};
