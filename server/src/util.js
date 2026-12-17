import { createHash, timingSafeEqual } from 'node:crypto';

export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

const VIDEO_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  ogg: 'video/ogg',
};

export function videoExt(filename) {
  const base = String(filename || '').split(/[/\\]/).pop() || '';
  const match = /\.([a-z0-9]{1,8})$/i.exec(base);
  if (!match) return null;
  const raw = match[1].toLowerCase();
  const mime = VIDEO_TYPES[raw];
  if (!mime) return null;
  const ext = raw === 'ogg' ? 'ogv' : raw === 'm4v' ? 'mp4' : raw;
  return { ext, mime };
}

export function sniffGif(buf) {
  if (!buf || buf.length < 6) return null;
  const head = buf.toString('ascii', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return null;
  return { ext: 'gif', mime: 'image/gif' };
}

export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export function uploadKeyOk(expected, provided) {
  if (!expected) return true;
  const a = createHash('sha256').update(String(expected), 'utf8').digest();
  const b = createHash('sha256').update(String(provided ?? ''), 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function contentDisposition(title, ext) {
  const ascii = title.replace(/[^\w.\- ()]+/g, '_').slice(0, 80) || 'video';
  const star = encodeURIComponent(`${title}.${ext}`);
  return `inline; filename="${ascii}.${ext}"; filename*=UTF-8''${star}`;
}
