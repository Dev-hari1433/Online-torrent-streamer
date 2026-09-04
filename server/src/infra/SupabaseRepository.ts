import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { config } from '../config';
import { TorrentSessionState } from '../torrent/types';

interface StreamHistoryInput {
  userId: string;
  sessionId: string;
  infoHash: string;
  fileName: string;
  positionSeconds?: number;
}

/** Server-only Supabase gateway. The privileged key is never exposed to Next.js. */
export class SupabaseRepository {
  private static client: SupabaseClient | null | undefined;

  public static get enabled(): boolean {
    return Boolean(config.SUPABASE_URL && (config.SUPABASE_SECRET_KEY || config.SUPABASE_SERVICE_ROLE_KEY));
  }

  private static getClient(): SupabaseClient | null {
    if (this.client !== undefined) return this.client;
    const secret = config.SUPABASE_SECRET_KEY || config.SUPABASE_SERVICE_ROLE_KEY;
    if (!config.SUPABASE_URL || !secret) {
      this.client = null;
      console.log('[SUPABASE_DISABLED] SUPABASE_URL and server secret key are not configured');
      return null;
    }
    this.client = createClient(config.SUPABASE_URL, secret, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    console.log('[SUPABASE_READY] server repository configured');
    return this.client;
  }

  public static async verifyAccessToken(token: string): Promise<User | null> {
    const client = this.getClient();
    if (!client || !token) return null;
    try {
      const { data, error } = await client.auth.getUser(token);
      if (error) return null;
      return data.user;
    } catch (error) {
      console.warn(`[SUPABASE_AUTH_FAILED] ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  public static async upsertTorrentCatalog(session: TorrentSessionState): Promise<void> {
    const client = this.getClient();
    if (!client || !session.infoHash) return;
    const { error } = await client.from('torrent_catalogs').upsert({
      info_hash: session.infoHash.toLowerCase(),
      name: session.name,
      total_size: session.size,
      metadata: {
        files: session.files.map((file) => ({ name: file.name, size: file.size, mimeType: file.mimeType })),
      },
      updated_at: new Date().toISOString(),
    }, { onConflict: 'info_hash' });
    if (error) console.warn(`[SUPABASE_CATALOG_FAILED] infoHash=${session.infoHash} error=${error.message}`);
  }

  public static async recordStream(input: StreamHistoryInput): Promise<void> {
    const client = this.getClient();
    if (!client) return;
    const { error } = await client.from('stream_history').upsert({
      user_id: input.userId,
      session_id: input.sessionId,
      info_hash: input.infoHash.toLowerCase(),
      file_name: input.fileName,
      position_seconds: Math.max(0, input.positionSeconds || 0),
      last_watched_at: new Date().toISOString(),
    }, { onConflict: 'user_id,info_hash,file_name' });
    if (error) console.warn(`[SUPABASE_HISTORY_FAILED] user=${input.userId} infoHash=${input.infoHash} error=${error.message}`);
  }
}
