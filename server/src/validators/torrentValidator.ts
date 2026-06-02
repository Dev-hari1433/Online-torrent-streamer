import { z } from 'zod';

// Regex validation for magnet links (supports Hex infoHash and Base32 infoHash)
const magnetRegex = /^magnet:\?xt=urn:btih:[a-zA-Z0-9]{32,40}/i;

export const magnetSchema = z.object({
  magnetUrl: z
    .string({
      required_error: 'Magnet link is required',
    })
    .regex(magnetRegex, {
      message: 'Invalid magnet link format. Must start with "magnet:?xt=urn:btih:" followed by a 32 or 40-character infoHash.',
    }),
});

export const streamParamsSchema = z.object({
  torrentId: z.string().uuid({ message: 'Invalid torrent ID' }),
  fileId: z.string().regex(/^\d+$/, { message: 'Invalid file ID, must be a number' }),
});

export const subtitlesParamsSchema = z.object({
  id: z.string().uuid({ message: 'Invalid torrent ID' }),
});

export type MagnetInput = z.infer<typeof magnetSchema>;
