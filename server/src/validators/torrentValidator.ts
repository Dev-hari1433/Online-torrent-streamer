import { z } from 'zod';
import { parseMagnet } from '../torrent/MagnetHelper';

// Use MagnetHelper for robust validation (hex 40 + base32 32, trims whitespace)
export const magnetSchema = z.object({
  magnetUrl: z
    .string({
      required_error: 'Magnet link is required',
    })
    .superRefine((val, ctx) => {
      const p = parseMagnet(val);
      if (!p.isValid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: p.errorMessage || 'Invalid magnet link',
        });
      }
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
