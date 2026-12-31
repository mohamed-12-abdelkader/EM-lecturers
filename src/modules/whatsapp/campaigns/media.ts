import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { buildFileUrl } from '../../../config/appUrls';
import { ensureUploadsDir } from '../../../services/localImageStorage';
import { HttpError } from '../../../utils';

const DIR = 'wa-campaigns';
const PREFIX = `/uploads/${DIR}/`;

/** Validate and re-encode an uploaded image as JPEG. Returns the stored relative path. */
export async function saveCampaignImage(buffer: Buffer): Promise<string> {
  let output: Buffer;
  try {
    const image = sharp(buffer, { limitInputPixels: 50_000_000 });
    const meta = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(meta.format || '')) throw new Error('format');
    output = await image
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 88 })
      .toBuffer();
  } catch {
    throw new HttpError(400, 'الصورة غير صالحة. استخدم JPG أو PNG أو WEBP');
  }
  const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.jpg`;
  await fs.promises.writeFile(path.join(ensureUploadsDir(DIR), name), output);
  return `${PREFIX}${name}`;
}

function localFile(stored: string): string | null {
  if (!stored.startsWith(PREFIX)) return null;
  return path.join(ensureUploadsDir(DIR), path.basename(stored));
}

export function campaignImageExists(stored: string | null): boolean {
  const file = stored ? localFile(stored) : null;
  return Boolean(file && fs.existsSync(file));
}

export function campaignImageUrl(stored: string): string | null {
  return buildFileUrl(stored);
}

export function removeCampaignImage(stored: string | null): void {
  const file = stored ? localFile(stored) : null;
  if (file) fs.promises.unlink(file).catch(() => undefined);
}
