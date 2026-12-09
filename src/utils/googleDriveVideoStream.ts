import https from 'node:https';
import { PassThrough, type Readable } from 'stream';
import { URL } from 'node:url';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Response as ExpressResponse } from 'express';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function isHtmlContentType(contentType: string): boolean {
  return contentType.toLowerCase().includes('text/html');
}

function extractConfirmToken(html: string): string | null {
  const patterns = [
    /confirm=([0-9A-Za-z_]+)/,
    /name="confirm"\s+value="([0-9A-Za-z_]+)"/,
    /id="download-form"[^>]*action="[^"]*[?&]confirm=([0-9A-Za-z_]+)/,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function extractGoogleDriveFileId(url: string): string | null {
  if (!url) return null;
  const raw = String(url).trim();
  const fileMatch = raw.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (fileMatch?.[1]) return fileMatch[1];
  try {
    const parsed = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const id = parsed.searchParams.get('id');
    if (id && /^[a-zA-Z0-9_-]+$/.test(id)) return id;
  } catch {
    /* ignore */
  }
  return null;
}

function candidateUrls(fileId: string): string[] {
  const id = encodeURIComponent(fileId);
  return [
    `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&confirm=t&id=${id}`,
    `https://drive.google.com/uc?id=${id}&export=download`,
  ];
}

function mergeCookies(existing: string | undefined, setCookie: string | string[] | undefined): string {
  const jar = new Map<string, string>();
  const addPair = (pairRaw: string) => {
    const pair = pairRaw.split(';')[0]?.trim();
    if (!pair || !pair.includes('=')) return;
    const eq = pair.indexOf('=');
    jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  };
  if (existing) existing.split(';').forEach((part) => addPair(part.trim()));
  if (setCookie) {
    (Array.isArray(setCookie) ? setCookie : [setCookie]).forEach((entry) => addPair(entry));
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

type DriveResponse = {
  statusCode: number;
  headers: IncomingHttpHeaders;
  res: IncomingMessage;
  cookie: string;
};

function httpsGetRaw(
  url: string,
  opts: { rangeHeader?: string; cookie?: string; redirectsLeft?: number } = {},
): Promise<DriveResponse> {
  const redirectsLeft = opts.redirectsLeft ?? 8;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: '*/*',
      Connection: 'keep-alive',
    };
    if (opts.rangeHeader) headers.Range = opts.rangeHeader;
    if (opts.cookie) headers.Cookie = opts.cookie;

    const req = https.get(url, { rejectUnauthorized: false, headers }, (res) => {
      const statusCode = res.statusCode || 500;
      const cookie = mergeCookies(opts.cookie, res.headers['set-cookie']);

      if (statusCode >= 300 && statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        const nextUrl = new URL(res.headers.location, url).href;
        res.resume();
        httpsGetRaw(nextUrl, {
          rangeHeader: opts.rangeHeader,
          cookie,
          redirectsLeft: redirectsLeft - 1,
        })
          .then(resolve)
          .catch(reject);
        return;
      }

      resolve({ statusCode, headers: res.headers, res, cookie });
    });

    req.on('error', reject);
    req.setTimeout(45000, () => req.destroy(new Error('DRIVE_STREAM_TIMEOUT')));
  });
}

function readPrefix(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    };

    res.on('data', (chunk: Buffer) => {
      if (done) return;
      chunks.push(chunk);
      total += chunk.length;
      if (total >= maxBytes) {
        res.pause();
        finish();
      }
    });
    res.on('end', finish);
    res.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function continueAsReadable(res: IncomingMessage, prefix: Buffer): Readable {
  const out = new PassThrough();
  out.write(prefix);
  res.resume();
  res.pipe(out);
  return out;
}

type DriveMediaResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
};

function isProbablyMedia(contentType: string, prefix: Buffer): boolean {
  const ct = contentType.toLowerCase();
  if (isHtmlContentType(ct)) return false;
  if (
    ct.includes('video/') ||
    ct.includes('audio/') ||
    ct.includes('octet-stream') ||
    ct.includes('mp4') ||
    ct.includes('webm') ||
    ct.includes('binary')
  ) {
    return true;
  }
  if (prefix.length >= 8) {
    const box = prefix.slice(4, 8).toString('ascii');
    if (box === 'ftyp' || box === 'moov' || box === 'mdat') return true;
  }
  return prefix.length > 0 && !isHtmlContentType(ct);
}

async function openDriveUrl(
  url: string,
  rangeHeader?: string,
  cookie?: string,
): Promise<DriveMediaResponse | null> {
  const result = await httpsGetRaw(url, { rangeHeader, cookie });
  if (!(result.statusCode === 200 || result.statusCode === 206)) {
    result.res.resume();
    return null;
  }

  const contentType = String(result.headers['content-type'] || '');

  // لو واضح إنه ميديا، مرّر الاستجابة كما هي بدون تخريب البايتات
  if (
    contentType.includes('video/') ||
    contentType.includes('audio/') ||
    contentType.includes('octet-stream') ||
    contentType.includes('mp4') ||
    contentType.includes('webm')
  ) {
    return {
      status: result.statusCode,
      headers: result.headers,
      body: result.res,
    };
  }

  // HTML (صفحة تأكيد التحميل) أو نوع غير معروف → اقرأ مقدمة صغيرة فقط
  const prefix = await readPrefix(result.res, 8192);
  if (isHtmlContentType(contentType) || prefix.toString('utf8', 0, 64).toLowerCase().includes('<html')) {
    const html = prefix.toString('utf8');
    result.res.resume();
    const confirm = extractConfirmToken(html);
    if (!confirm) return null;
    const fileIdMatch = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    const fileId = fileIdMatch?.[1];
    if (!fileId) return null;
    const confirmedUrl = `https://drive.google.com/uc?export=download&confirm=${encodeURIComponent(confirm)}&id=${encodeURIComponent(fileId)}`;
    return openDriveUrl(confirmedUrl, rangeHeader, result.cookie);
  }

  if (!isProbablyMedia(contentType, prefix)) {
    result.res.resume();
    return null;
  }

  return {
    status: result.statusCode,
    headers: result.headers,
    body: continueAsReadable(result.res, prefix),
  };
}

/** يفتح بث فيديو Google Drive مع دعم Range للـ seeking في المشغّل */
export async function openGoogleDriveVideoStream(
  fileId: string,
  rangeHeader?: string,
): Promise<DriveMediaResponse> {
  let lastError: unknown = null;
  for (const url of candidateUrls(fileId)) {
    try {
      const opened = await openDriveUrl(url, rangeHeader);
      if (opened) return opened;
    } catch (error) {
      lastError = error;
    }
  }

  const detail = lastError instanceof Error ? lastError.message : '';
  throw new Error(detail ? `DRIVE_STREAM_UNAVAILABLE:${detail}` : 'DRIVE_STREAM_UNAVAILABLE');
}

export function applyDriveStreamHeaders(
  res: ExpressResponse,
  upstream: IncomingHttpHeaders,
  status: number,
) {
  // مهم: المتصفح/Plyr يحتاج video/mp4 عشان يطلب moov ويعرض الملف
  res.status(status);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', String(upstream['accept-ranges'] || 'bytes'));
  res.setHeader('Cache-Control', 'private, max-age=120');
  res.setHeader('Content-Disposition', 'inline; filename="lecture.mp4"');

  const contentLength = upstream['content-length'];
  if (contentLength) res.setHeader('Content-Length', String(contentLength));

  const contentRange = upstream['content-range'];
  if (contentRange) res.setHeader('Content-Range', String(contentRange));

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}
