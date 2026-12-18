import type { IncomingMessage, ServerResponse, OutgoingHttpHeaders } from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const mediaTypes: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};
const contentTypes: Record<string, string> = {
  ...mediaTypes,
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};

const extension = (file: string) => path.extname(file).toLowerCase();
export const fileContentType = (file: string) => contentTypes[extension(file)] ?? 'application/octet-stream';
export const mediaContentType = (file: string) => mediaTypes[extension(file)] ?? 'application/octet-stream';

function isRelativeFilePath(relative: string) {
  return relative.length > 0 && !path.isAbsolute(relative) && !/[\\\0]/.test(relative)
    && !/^[a-z]:/i.test(relative) && !relative.split('/').includes('..');
}

function isInside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative.length > 0 && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

// Null means the requested path is outside the serving root. Undefined means the file is missing.
export function resolveLocalFile(root: string, relative: string) {
  const file = path.resolve(root, relative);
  if (!isRelativeFilePath(relative) || !isInside(path.resolve(root), file)) return null;
  if (!existsSync(file)) return undefined;
  try {
    const realFile = realpathSync(file);
    if (!isInside(realpathSync(root), realFile)) return null;
    return statSync(realFile).isFile() ? realFile : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function serveLibraryMedia(
  req: IncomingMessage, res: ServerResponse, file: string, headers: OutgoingHttpHeaders = {},
) {
  const { size, mtimeMs } = await fs.stat(file);
  const etag = `W/"${size}-${Math.trunc(mtimeMs)}"`;
  headers = { 'Content-Type': mediaTypes[extension(file)] ?? 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', ETag: etag, ...headers };
  if (!req.headers.range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
    return res.end();
  }
  let start = 0;
  let end = size - 1;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (match && (match[1] || match[2])) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    } else start = size;
    if (start > end || start >= size || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(req.headers.range ? 206 : 200, { ...headers, 'Content-Length': Math.max(0, end - start + 1) });
  if (req.method === 'HEAD' || size === 0) return res.end();
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
