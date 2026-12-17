import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import express from 'express';
import Busboy from 'busboy';
import { loadConfig, resolveStorage, storageProblems } from './config.js';
import { createStorage } from './storage/index.js';
import { createMeta, nickKey } from './meta.js';
import { createSocial, validateNick } from './social.js';
import { privacyPolicyHtml } from './privacy.js';
import {
  STATE_RE,
  TICKET_TTL_MS,
  DESKTOP_SUCCESS,
  authPageHtml,
  authorizeUrl,
  callbackUrl,
  exchangeGoogleCode,
  googleConfigured,
  missingGoogleMessage,
  resolveBaseUrl,
  safeHttpsUrl,
} from './google.js';
import { createRateLimiter } from './ratelimit.js';
import {
  cleanText,
  videoExt,
  sniffImage,
  sniffGif,
  uploadKeyOk,
  contentDisposition,
} from './util.js';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asNodeStream(body) {
  if (body && typeof body.pipe === 'function') return body;
  if (body && typeof body.transformToWebStream === 'function') {
    return Readable.fromWeb(body.transformToWebStream());
  }
  if (body && typeof body.getReader === 'function') return Readable.fromWeb(body);
  throw new Error('Поток недоступен');
}

function idList(value) {
  return Array.isArray(value) ? value : [];
}

function profileAvatarUrl(profile) {
  if (!profile) return null;
  if (profile.avatarExt) {
    return `/api/profiles/${profile.id}/avatar?v=${encodeURIComponent(profile.updatedAt || '')}`;
  }
  return safeHttpsUrl(profile.pictureUrl) || null;
}

function toPublic(video, deviceId, profile) {
  const likedBy = idList(video.likedBy);
  const viewedBy = idList(video.viewedBy);
  const nickname = profile?.nickname || video.nickname;
  const avatarUrl = profileAvatarUrl(profile);
  return {
    id: video.id,
    title: video.title,
    nickname,
    createdAt: video.createdAt,
    size: video.size,
    mime: video.mime,
    hasThumbnail: Boolean(video.hasThumbnail),
    streamUrl: `/api/videos/${video.id}/stream`,
    thumbnailUrl: video.hasThumbnail ? `/api/videos/${video.id}/thumbnail` : null,
    likes: likedBy.length,
    views: viewedBy.length,
    liked: Boolean(deviceId && likedBy.includes(deviceId)),
    profileId: video.profileId || null,
    avatarUrl,
  };
}

function profileStats(profile, videos) {
  const mine = videos.filter((video) => video.profileId === profile.id
    || (!video.profileId && nickKey(video.nickname) === nickKey(profile.nickname)));
  const likeCount = mine.reduce((sum, video) => sum + idList(video.likedBy).length, 0);
  return {
    id: profile.id,
    nickname: profile.nickname,
    displayName: profile.displayName || profile.nickname,
    bio: profile.bio || '',
    hasAvatar: Boolean(profile.avatarExt || safeHttpsUrl(profile.pictureUrl)),
    avatarUrl: profileAvatarUrl(profile),
    banner: profile.banner || '#ff5a36',
    videoCount: mine.length,
    likeCount,
    createdAt: profile.createdAt,
  };
}

function thumbMime(ext) {
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

function pipeOut(res, nodeStream) {
  const stop = () => {
    if (!res.writableFinished) nodeStream.destroy();
  };
  res.on('close', stop);
  nodeStream.on('error', () => {
    res.removeListener('close', stop);
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  nodeStream.pipe(res);
}

const wrap = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export async function createApp(options = {}) {
  const config = resolveStorage(options.config ?? loadConfig());
  const problems = storageProblems(config);
  const storage = problems.length ? null : await createStorage(config);
  const meta = storage ? createMeta(storage) : null;
  const social = storage && meta ? createSocial(storage, meta) : null;
  const google = config.google || { clientId: '', clientSecret: '', publicBaseUrl: '' };
  const googleHttp = options.googleFetch || fetch;
  const tickets = new Map();
  const limiter = createRateLimiter({
    perIp: config.rateLimitUploads,
    globalLimit: config.rateLimitGlobal,
    windowMs: config.rateLimitWindowMs,
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Upload-Key, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use((req, res, next) => {
    const streaming = req.method !== 'OPTIONS' && /\/(stream|thumbnail)$/.test(req.path);
    if (!streaming) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  function unavailable(res) {
    res.status(503).json({
      error: `Хранилище не настроено. Задайте переменные: ${problems.join(', ')}`,
    });
  }

  app.get('/privacy', (_req, res) => {
    res.redirect(302, '/privacy-policy');
  });

  app.get('/privacy-policy', (_req, res) => {
    res.status(200).type('html').send(privacyPolicyHtml());
  });

  app.get('/', (_req, res) => {
    res.json({
      name: 'МяуТап',
      health: '/health',
      videos: '/api/videos',
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'meowtap',
      storage: config.storageBackend,
      configured: problems.length === 0,
      maxUploadMb: config.maxUploadMb,
      uploadKeyRequired: Boolean(config.uploadKey),
      auth: 'google',
      googleAuth: googleConfigured(google),
    });
  });

  const jsonBody = express.json({ limit: '32kb' });
  const authLimiter = createRateLimiter({
    perIp: 20,
    globalLimit: 200,
    windowMs: 15 * 60 * 1000,
  });
  const GIF_MAX = 2 * 1024 * 1024;

  function bearerToken(req) {
    const header = String(req.get('authorization') || '');
    const match = /^Bearer\s+([A-Fa-f0-9]{64})$/.exec(header.trim());
    return match ? match[1] : '';
  }

  async function requireAccount(req, res) {
    if (!social) {
      unavailable(res);
      return null;
    }
    const account = await social.accountFromRequest(req);
    if (!account) {
      res.status(401).json({ error: 'Войдите в МяуТап' });
      return null;
    }
    return account;
  }

  function socialError(err, res, next) {
    if (err.code === 'NICK_TAKEN') return res.status(409).json({ error: 'Этот ник уже занят' });
    if (err.code === 'AUTH') return res.status(401).json({ error: err.message || 'Войдите в МяуТап' });
    if (err.code === 'BAD_INPUT') return res.status(400).json({ error: err.message });
    if (err.code === 'LIMIT') return res.status(429).json({ error: err.message });
    if (err.code === 'GOOGLE_FAILED') return res.status(502).json({ error: err.message });
    return next(err);
  }

  function deviceIdOf(req) {
    const raw = req.body?.deviceId || req.query.deviceId || '';
    return typeof raw === 'string' ? raw.trim() : '';
  }

  function requireDevice(req, res) {
    const deviceId = deviceIdOf(req);
    if (!ID_RE.test(deviceId)) {
      res.status(400).json({ error: 'Некорректный идентификатор устройства' });
      return null;
    }
    return deviceId;
  }

  async function present(video, deviceId) {
    const profile = video.profileId ? await meta.getProfile(video.profileId) : null;
    return toPublic(video, deviceId, profile);
  }

  async function presentList(videos, deviceId) {
    const profiles = await meta.listProfiles();
    const byProfile = new Map(profiles.map((profile) => [profile.id, profile]));
    return videos.map((video) => toPublic(
      video,
      deviceId,
      video.profileId ? byProfile.get(video.profileId) : null,
    ));
  }

  app.get('/api/videos', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    const videos = await meta.list();
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : '';
    res.json({ videos: await presentList(videos, deviceId) });
  }));

  app.get('/api/videos/:id', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const video = await meta.get(req.params.id);
    if (!video) return res.status(404).json({ error: 'Видео не найдено' });
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : '';
    res.json({ video: await present(video, deviceId) });
  }));

  app.get('/api/videos/:id/thumbnail', wrap(async (req, res) => {
    if (!storage || !meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const video = await meta.get(req.params.id);
    if (!video?.hasThumbnail) return res.status(404).json({ error: 'Превью нет' });
    const opened = await storage.open(`thumbs/${video.id}.${video.thumbExt || 'jpg'}`, null);
    if (!opened || opened.unsatisfiable) return res.status(404).json({ error: 'Превью нет' });
    res.status(200);
    res.setHeader('Content-Type', thumbMime(video.thumbExt));
    res.setHeader('Content-Length', String(opened.contentLength));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    pipeOut(res, asNodeStream(opened.stream));
  }));

  const streamVideo = wrap(async (req, res) => {
    if (!storage || !meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const video = await meta.get(req.params.id);
    if (!video) return res.status(404).json({ error: 'Видео не найдено' });

    if (req.method === 'HEAD') {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', video.mime);
      res.setHeader('Content-Length', String(video.size));
      return res.status(200).end();
    }

    const opened = await storage.open(`videos/${video.id}.${video.ext}`, req.headers.range, video.size);
    if (!opened) return res.status(404).json({ error: 'Файл видео не найден' });
    if (opened.unsatisfiable) {
      res.setHeader('Content-Range', `bytes */${opened.size}`);
      return res.status(416).end();
    }

    res.status(opened.partial ? 206 : 200);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', video.mime);
    res.setHeader('Content-Length', String(opened.contentLength));
    if (opened.partial) {
      res.setHeader('Content-Range', `bytes ${opened.start}-${opened.end}/${opened.size}`);
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', contentDisposition(video.title, video.ext));
    pipeOut(res, asNodeStream(opened.stream));
  });

  app.get('/api/videos/:id/stream', streamVideo);
  app.head('/api/videos/:id/stream', streamVideo);

  app.post('/api/videos', (req, res, next) => {
    if (!storage || !meta || !social) {
      req.resume();
      return unavailable(res);
    }
    requireAccount(req, res).then((account) => {
      if (!account) {
        req.resume();
        return undefined;
      }
      return acceptVideoUpload(req, res, account);
    }).catch(next);
  });

  function acceptVideoUpload(req, res, account) {

    const declared = Number(req.headers['content-length']);
    const maxBody = config.maxUploadBytes + config.maxThumbBytes + 2 * 1024 * 1024;
    if (Number.isFinite(declared) && declared > maxBody) {
      req.resume();
      return res.status(413).json({ error: 'Файл больше допустимого размера' });
    }

    if (!limiter.allow(req.ip || 'unknown')) {
      req.resume();
      return res.status(429).json({ error: 'Слишком много загрузок. Попробуйте позже.' });
    }

    const headerKey = req.get('x-upload-key');
    if (config.uploadKey && headerKey != null && headerKey !== '' && !uploadKeyOk(config.uploadKey, headerKey)) {
      req.resume();
      return res.status(401).json({ error: 'Неверный ключ загрузки' });
    }

    let settled = false;
    let clientGone = false;
    const send = (status, payload) => {
      if (settled || res.writableEnded) return;
      settled = true;
      res.status(status).json(payload);
    };

    res.on('close', () => {
      if (!res.writableFinished) clientGone = true;
    });

    const fields = {
      title: typeof req.query.title === 'string' ? req.query.title : '',
      nickname: typeof req.query.nickname === 'string' ? req.query.nickname : '',
      profileId: typeof req.query.profileId === 'string' ? req.query.profileId : '',
      uploadKey: '',
    };

    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: {
          files: 3,
          fields: 12,
          fieldSize: 8 * 1024,
          parts: 20,
          fileSize: config.maxUploadBytes,
        },
      });
    } catch (err) {
      console.error(err);
      req.resume();
      return send(400, { error: 'Некорректный запрос загрузки' });
    }

    const thumb = { buffer: null, info: null, error: null, chunks: [], size: 0 };
    let videoTruncated = false;
    let videoPromise = null;
    let videoBytes = 0;
    let storedKey = null;
    let videoId = null;
    let videoInfo = null;
    let sawVideo = false;

    const safeRemove = async () => {
      if (!storedKey) return;
      const key = storedKey;
      storedKey = null;
      await storage.remove(key).catch((err) => console.error('cleanup', err));
    };

    parser.on('field', (name, value) => {
      if (name === 'title' || name === 'nickname' || name === 'uploadKey' || name === 'profileId') {
        fields[name] = value;
      }
    });

    parser.on('file', (name, stream, info) => {
      if (name === 'thumbnail') {
        stream.on('data', (chunk) => {
          if (thumb.error) return;
          thumb.size += chunk.length;
          if (thumb.size > config.maxThumbBytes) {
            thumb.error = 'Превью больше допустимого размера';
            thumb.chunks = [];
            return;
          }
          thumb.chunks.push(chunk);
        });
        stream.on('limit', () => {
          thumb.error = 'Превью больше допустимого размера';
          thumb.chunks = [];
        });
        stream.on('end', () => {
          if (thumb.error) return;
          const buffer = Buffer.concat(thumb.chunks);
          thumb.chunks = [];
          const sniffed = sniffImage(buffer);
          if (!sniffed) {
            thumb.error = 'Превью должно быть JPEG, PNG или WebP';
            return;
          }
          thumb.buffer = buffer;
          thumb.info = sniffed;
        });
        return;
      }

      if (name !== 'video' || sawVideo) {
        stream.resume();
        return;
      }
      sawVideo = true;
      videoInfo = videoExt(info.filename);
      // Text fields may arrive before or after the file. Store a valid video
      // immediately and drop it in `finish` if the form is rejected.
      if (!videoInfo) {
        stream.resume();
        return;
      }

      stream.on('limit', () => {
        videoTruncated = true;
      });
      videoId = randomUUID();
      storedKey = `videos/${videoId}.${videoInfo.ext}`;
      videoPromise = storage.putStream(storedKey, stream, { contentType: videoInfo.mime });
    });

    parser.on('error', (err) => {
      console.error(err);
      safeRemove().finally(() => {
        if (!clientGone) send(400, { error: 'Некорректный запрос загрузки' });
      });
    });

    parser.on('finish', async () => {
      try {
        if (videoPromise) {
          try {
            videoBytes = await videoPromise;
          } catch (err) {
            await safeRemove();
            if (clientGone || settled) return;
            console.error(err);
            return send(500, { error: 'Не удалось сохранить видео' });
          }
        }

        if (clientGone) {
          await safeRemove();
          return;
        }
        if (videoTruncated) {
          await safeRemove();
          return send(413, { error: 'Файл больше допустимого размера' });
        }
        if (thumb.error) {
          await safeRemove();
          return send(400, { error: thumb.error });
        }

        const title = cleanText(fields.title, 140);
        let nickname = account.nickname;
        const profileId = account.id;
        if (!title) {
          await safeRemove();
          return send(400, { error: 'Укажите название' });
        }
        if (!nickname) {
          await safeRemove();
          return send(400, { error: 'Укажите ник' });
        }
        if (!uploadKeyOk(config.uploadKey, headerKey || fields.uploadKey)) {
          await safeRemove();
          return send(401, { error: 'Неверный ключ загрузки' });
        }
        if (profileId) {
          try {
            const existing = await meta.getProfile(profileId);
            const saved = await meta.upsertProfile({
              id: profileId,
              nickname,
              bio: existing?.bio || '',
              avatarExt: existing ? existing.avatarExt : null,
            });
            nickname = saved.nickname;
          } catch (err) {
            await safeRemove();
            if (err.code === 'NICK_TAKEN') return send(409, { error: 'Этот ник уже занят' });
            console.error(err);
            return send(500, { error: 'Не удалось сохранить профиль' });
          }
        }
        if (!sawVideo) {
          return send(400, { error: 'Добавьте видеофайл' });
        }
        if (!videoInfo || !videoId) {
          await safeRemove();
          return send(400, { error: 'Поддерживаются MP4, WebM, MOV и OGV' });
        }
        if (!videoBytes) {
          await safeRemove();
          return send(400, { error: 'Файл видео пустой' });
        }

        let hasThumbnail = false;
        let thumbExt = null;
        if (thumb.buffer && thumb.info) {
          thumbExt = thumb.info.ext;
          await storage.putBuffer(`thumbs/${videoId}.${thumbExt}`, thumb.buffer, {
            contentType: thumb.info.mime,
          });
          hasThumbnail = true;
        }

        const record = {
          id: videoId,
          title,
          nickname,
          profileId,
          createdAt: new Date().toISOString(),
          size: videoBytes,
          mime: videoInfo.mime,
          ext: videoInfo.ext,
          hasThumbnail,
          thumbExt,
          likes: 0,
          views: 0,
          likedBy: [],
          viewedBy: [],
        };

        try {
          await meta.add(record);
        } catch (err) {
          console.error(err);
          await safeRemove();
          if (hasThumbnail) await storage.remove(`thumbs/${videoId}.${thumbExt}`).catch(() => {});
          return send(500, { error: 'Не удалось сохранить каталог видео' });
        }

        console.log(`загружено ${record.id} (${record.size} байт)`);
        const profile = profileId ? await meta.getProfile(profileId) : null;
        return send(201, { video: toPublic(record, '', profile) });
      } catch (err) {
        console.error(err);
        await safeRemove();
        if (!clientGone) send(500, { error: 'Не удалось сохранить видео' });
      }
    });

    req.pipe(parser);
  }

  async function react(req, res, kind, enabled) {
    if (!meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    if (kind === 'like') {
      const account = await requireAccount(req, res);
      if (!account) return undefined;
    }
    const deviceId = requireDevice(req, res);
    if (!deviceId) return undefined;
    const video = await meta.setReaction(req.params.id, deviceId, kind, enabled);
    if (!video) return res.status(404).json({ error: 'Видео не найдено' });
    const likedBy = idList(video.likedBy);
    const viewedBy = idList(video.viewedBy);
    if (kind === 'like') {
      return res.json({ likes: likedBy.length, liked: likedBy.includes(deviceId) });
    }
    return res.json({ views: viewedBy.length, counted: viewedBy.includes(deviceId) });
  }

  app.post('/api/videos/:id/like', jsonBody, wrap((req, res) => react(req, res, 'like', true)));
  app.post('/api/videos/:id/unlike', jsonBody, wrap((req, res) => react(req, res, 'like', false)));
  app.post('/api/videos/:id/view', jsonBody, wrap((req, res) => react(req, res, 'view', true)));

  function cleanBanner(value) {
    if (value == null || value === '') return '';
    const banner = String(value).trim().toLowerCase();
    if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(banner)) return null;
    return banner;
  }

  function cleanProfileBody(body) {
    const nick = validateNick(body?.nickname);
    if (nick.error) return { error: nick.error };
    const bio = cleanText(body?.bio || '', 280);
    const hasDisplay = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'displayName'));
    const displayName = hasDisplay ? cleanText(body.displayName || '', 60) : undefined;
    const hasBanner = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'banner') && body.banner != null && String(body.banner) !== '');
    const banner = hasBanner ? cleanBanner(body.banner) : '';
    if (hasBanner && !banner) return { error: 'Выберите цвет обложки' };
    return { nickname: nick.nickname, bio, displayName, banner };
  }

  async function presentProfile(profile, viewerId) {
    const videos = await meta.list();
    const base = profileStats(profile, videos);
    if (!social) return base;
    const extra = await social.profileExtras(profile.id, viewerId || '');
    return { ...base, ...extra };
  }

  async function viewerId(req) {
    if (!social) return '';
    const account = await social.accountFromRequest(req);
    return account?.id || '';
  }

  async function assertOwner(req, res, id) {
    if (!social) return true;
    const owner = await social.accountById(id);
    if (!owner) return true;
    const session = await social.accountFromRequest(req);
    if (!session || session.id !== id) {
      res.status(401).json({ error: 'Этот профиль можно менять только после входа' });
      return false;
    }
    return true;
  }

  app.get('/api/profiles/lookup', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    const nickname = cleanText(typeof req.query.nickname === 'string' ? req.query.nickname : '', 40);
    if (!nickname) return res.status(400).json({ error: 'Укажите ник' });
    const profile = await meta.profileByNickname(nickname);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    res.json({ profile: await presentProfile(profile, await viewerId(req)) });
  }));

  app.get('/api/profiles/:id/videos', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const profile = await meta.getProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    const videos = await meta.list();
    const mine = videos.filter((video) => video.profileId === profile.id
      || (!video.profileId && nickKey(video.nickname) === nickKey(profile.nickname)));
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : '';
    res.json({ videos: await presentList(mine, deviceId) });
  }));

  app.get('/api/profiles/:id/avatar', wrap(async (req, res) => {
    if (!storage || !meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const profile = await meta.getProfile(req.params.id);
    if (!profile?.avatarExt) return res.status(404).json({ error: 'Аватара нет' });
    const opened = await storage.open(`avatars/${profile.id}.${profile.avatarExt}`, null);
    if (!opened || opened.unsatisfiable) return res.status(404).json({ error: 'Аватара нет' });
    res.status(200);
    res.setHeader('Content-Type', thumbMime(profile.avatarExt));
    res.setHeader('Content-Length', String(opened.contentLength));
    res.setHeader('Cache-Control', 'public, max-age=60');
    pipeOut(res, asNodeStream(opened.stream));
  }));

  app.get('/api/profiles/:id', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const profile = await meta.getProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    res.json({ profile: await presentProfile(profile, await viewerId(req)) });
  }));

  async function saveProfile(id, { nickname, bio, displayName, banner, avatar }) {
    const existing = await meta.getProfile(id);
    let avatarExt = existing ? existing.avatarExt : null;
    if (avatar) {
      avatarExt = avatar.ext;
      await storage.putBuffer(`avatars/${id}.${avatar.ext}`, avatar.buffer, { contentType: avatar.mime });
    }
    return meta.upsertProfile({
      id,
      nickname,
      bio,
      displayName: displayName != null ? displayName : (existing?.displayName || ''),
      banner: banner || existing?.banner || '#ff5a36',
      avatarExt,
      pictureUrl: existing?.pictureUrl || '',
    });
  }

  app.put('/api/profiles/:id', (req, res, next) => {
    if (!storage || !meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
    }
    const type = String(req.headers['content-type'] || '');
    if (type.includes('application/json')) {
      return jsonBody(req, res, () => {
        const cleaned = cleanProfileBody(req.body);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error });
        assertOwner(req, res, req.params.id)
          .then(async (allowed) => {
            if (!allowed || res.headersSent) return null;
            if (social && await social.nickTakenByOtherAccount(req.params.id, cleaned.nickname)) {
              return res.status(409).json({ error: 'Этот ник уже занят' });
            }
            const profile = await saveProfile(req.params.id, cleaned);
            if (social && await social.accountById(req.params.id)) {
              await social.syncNickname(req.params.id, profile.nickname);
            }
            return res.json({ profile: await presentProfile(profile, req.params.id) });
          })
          .catch((err) => {
            if (err.code === 'NICK_TAKEN') return res.status(409).json({ error: 'Этот ник уже занят' });
            next(err);
          });
        return undefined;
      });
    }
    if (!type.includes('multipart/form-data')) {
      return res.status(415).json({ error: 'Нужен JSON или форма' });
    }

    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: { files: 1, fields: 8, fieldSize: 8 * 1024, parts: 8, fileSize: config.maxThumbBytes },
      });
    } catch (err) {
      console.error(err);
      return res.status(400).json({ error: 'Некорректный запрос' });
    }
    const fields = {};
    const avatar = { buffer: null, info: null, error: null, chunks: [], size: 0 };
    parser.on('field', (name, value) => {
      if (name === 'nickname' || name === 'bio' || name === 'displayName' || name === 'banner') fields[name] = value;
    });
    parser.on('file', (name, stream) => {
      if (name !== 'avatar') {
        stream.resume();
        return;
      }
      stream.on('data', (chunk) => {
        if (avatar.error) return;
        avatar.size += chunk.length;
        if (avatar.size > config.maxThumbBytes) {
          avatar.error = 'Аватар больше допустимого размера';
          avatar.chunks = [];
          return;
        }
        avatar.chunks.push(chunk);
      });
      stream.on('limit', () => {
        avatar.error = 'Аватар больше допустимого размера';
        avatar.chunks = [];
      });
      stream.on('end', () => {
        if (avatar.error) return;
        const buffer = Buffer.concat(avatar.chunks);
        avatar.chunks = [];
        const sniffed = sniffImage(buffer);
        if (!sniffed) {
          avatar.error = 'Аватар должен быть JPEG, PNG или WebP';
          return;
        }
        avatar.buffer = buffer;
        avatar.info = sniffed;
      });
    });
    parser.on('error', (err) => {
      console.error(err);
      if (!res.headersSent) res.status(400).json({ error: 'Некорректный запрос' });
    });
    parser.on('finish', async () => {
      try {
        if (avatar.error) return res.status(400).json({ error: avatar.error });
        const cleaned = cleanProfileBody(fields);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error });
        if (!(await assertOwner(req, res, req.params.id))) return undefined;
        if (social && await social.nickTakenByOtherAccount(req.params.id, cleaned.nickname)) {
          return res.status(409).json({ error: 'Этот ник уже занят' });
        }
        const profile = await saveProfile(req.params.id, {
          ...cleaned,
          avatar: avatar.buffer ? { buffer: avatar.buffer, ...avatar.info } : null,
        });
        if (social && await social.accountById(req.params.id)) {
          await social.syncNickname(req.params.id, profile.nickname);
        }
        return res.json({ profile: await presentProfile(profile, req.params.id) });
      } catch (err) {
        if (err.code === 'NICK_TAKEN') return res.status(409).json({ error: 'Этот ник уже занят' });
        return next(err);
      }
    });
    return req.pipe(parser);
  });

  function wantsJson(req) {
    if (String(req.query.format || '') === 'json') return true;
    const accept = String(req.get('accept') || '');
    return accept.includes('application/json') && !accept.includes('text/html');
  }

  function sendAuthError(req, res, status, message) {
    if (wantsJson(req)) return res.status(status).json({ error: message });
    return res.status(status).type('html').send(authPageHtml({ title: 'Вход не выполнен', message }));
  }

  function sweepTickets() {
    const now = Date.now();
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt <= now) tickets.delete(key);
    }
  }

  function readTicket(state) {
    sweepTickets();
    if (!STATE_RE.test(state || '')) return null;
    return tickets.get(state) || null;
  }

  app.get('/api/auth/google/start', wrap(async (req, res) => {
    if (!social) return unavailable(res);
    if (!googleConfigured(google)) return sendAuthError(req, res, 503, missingGoogleMessage());
    const state = String(req.query.state || '');
    if (!STATE_RE.test(state)) {
      return sendAuthError(req, res, 400, 'Некорректный запрос входа. Откройте «Войти через Google» ещё раз.');
    }
    if (!authLimiter.allow(req.ip || 'unknown')) {
      return sendAuthError(req, res, 429, 'Слишком много попыток входа. Подождите и попробуйте снова.');
    }
    const mode = req.query.mode === 'desktop' ? 'desktop' : 'web';
    const baseUrl = resolveBaseUrl(req, google);
    const redirectUri = callbackUrl(baseUrl);
    tickets.set(state, {
      state,
      mode,
      baseUrl,
      redirectUri,
      createdAt: Date.now(),
      expiresAt: Date.now() + TICKET_TTL_MS,
      token: '',
      account: null,
    });
    return res.redirect(302, authorizeUrl({
      clientId: google.clientId,
      redirectUri,
      state,
    }));
  }));

  app.get('/api/auth/google/callback', wrap(async (req, res, next) => {
    if (!social) return unavailable(res);
    if (!googleConfigured(google)) return sendAuthError(req, res, 503, missingGoogleMessage());
    const state = String(req.query.state || '');
    const ticket = readTicket(state);
    if (!ticket) {
      return sendAuthError(req, res, 400, 'Сессия входа не найдена или истекла. Нажмите «Войти через Google» ещё раз.');
    }
    if (req.query.error) {
      tickets.delete(state);
      return sendAuthError(req, res, 400, 'Вход через Google отменён.');
    }
    const code = String(req.query.code || '');
    if (!code) return sendAuthError(req, res, 400, 'Google не прислал код входа.');
    try {
      const identity = await exchangeGoogleCode({
        code,
        redirectUri: ticket.redirectUri,
        google,
        fetchImpl: googleHttp,
      });
      const result = await social.loginWithGoogle(identity);
      ticket.token = result.token;
      ticket.account = result.account;
      ticket.expiresAt = Date.now() + TICKET_TTL_MS;
      if (ticket.mode === 'desktop') {
        return res.status(200).type('html').send(authPageHtml({
          title: 'Готово',
          message: DESKTOP_SUCCESS,
          ok: true,
        }));
      }
      const hash = new URLSearchParams({ token: result.token, state });
      return res.redirect(302, `${ticket.baseUrl}/auth/complete#${hash.toString()}`);
    } catch (err) {
      if (!wantsJson(req) && (err.code === 'GOOGLE_FAILED' || err.code === 'BAD_INPUT' || err.code === 'NICK_TAKEN' || err.code === 'AUTH')) {
        const status = err.code === 'NICK_TAKEN' ? 409 : err.code === 'GOOGLE_FAILED' ? 502 : 400;
        return sendAuthError(req, res, status, err.message);
      }
      return socialError(err, res, next);
    }
  }));

  app.get('/api/auth/google/poll', wrap(async (req, res) => {
    if (!social) return unavailable(res);
    if (!googleConfigured(google)) return res.status(503).json({ error: missingGoogleMessage() });
    const state = String(req.query.state || '');
    const ticket = readTicket(state);
    if (!ticket) {
      return res.status(404).json({ error: 'Сессия входа уже использована или истекла. Войдите через Google ещё раз.' });
    }
    if (!ticket.token) return res.json({ ok: true, status: 'pending' });
    const payload = { ok: true, status: 'ready', token: ticket.token, account: ticket.account };
    tickets.delete(state);
    return res.json(payload);
  }));

  app.get('/auth/complete', (req, res) => {
    res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Вход выполнен — МяуТап</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #090a0d; color: #f6f3ee;
      font: 16px/1.5 "Segoe UI", sans-serif; }
    main { width: min(440px, calc(100% - 32px)); padding: 36px 28px; border-radius: 28px; text-align: center;
      background: rgba(18, 19, 24, 0.9); border: 1px solid rgba(255,255,255,0.08); }
    h1 { margin: 0 0 10px; font-size: 28px; letter-spacing: -0.04em; }
    p { margin: 0; color: #d9d3cb; }
  </style>
</head>
<body>
  <main>
    <p style="letter-spacing:.16em;text-transform:uppercase;font-size:12px;color:#b9b3aa;">МяуТап</p>
    <h1>Вход выполнен</h1>
    <p id="lead">Вход в МяуТап выполнен. Можно вернуться в приложение.</p>
  </main>
  <script>
    (function () {
      var params = new URLSearchParams(location.hash.slice(1));
      var token = params.get('token') || '';
      if (!/^[a-f0-9]{64}$/i.test(token)) return;
      var key = 'videolenta-settings';
      var cur = {};
      try { cur = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { cur = {}; }
      cur.authToken = token;
      cur.guest = false;
      localStorage.setItem(key, JSON.stringify(cur));
      history.replaceState(null, '', location.pathname + location.search);
    }());
  </script>
</body>
</html>`);
  });

  app.post('/api/auth/logout', wrap(async (req, res) => {
    if (!social) return unavailable(res);
    await social.logout(bearerToken(req));
    return res.json({ ok: true });
  }));

  app.get('/api/me', wrap(async (req, res) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    const profile = await meta.getProfile(account.id);
    return res.json({
      account,
      profile: profile ? await presentProfile(profile, account.id) : null,
    });
  }));

  app.put('/api/me/preferences', jsonBody, wrap(async (req, res, next) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    try {
      const nextAccount = await social.setPreferences(account.id, req.body || {});
      return res.json({ account: nextAccount });
    } catch (err) {
      return socialError(err, res, next);
    }
  }));

  app.post('/api/me/plan', jsonBody, wrap(async (req, res) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const forbidden = ['card', 'pan', 'cvc', 'cvv', 'number'];
    if (Object.keys(body).some((key) => forbidden.includes(String(key).toLowerCase()))) {
      return res.status(400).json({ error: 'Номер карты не принимается и не хранится' });
    }
    if (body.plan !== 'premium' && body.plan !== 'free') {
      return res.status(400).json({ error: 'Нужен план premium или free' });
    }
    const next = await social.setPlan(account.id, body.plan);
    return res.json({ account: next });
  }));

  app.get('/api/me/inbox', wrap(async (req, res) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    const rows = await social.inbox(account.id);
    const shares = [];
    for (const row of rows) {
      const video = await meta.get(row.videoId);
      if (!video) continue;
      shares.push({
        ...row,
        title: video.title,
      });
    }
    return res.json({ shares });
  }));

  app.post('/api/profiles/:id/follow', wrap(async (req, res, next) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Некорректный идентификатор' });
    const profile = await meta.getProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    try {
      await social.follow(account.id, profile.id, true);
      return res.json({ profile: await presentProfile(profile, account.id) });
    } catch (err) {
      return socialError(err, res, next);
    }
  }));

  app.post('/api/profiles/:id/unfollow', wrap(async (req, res, next) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Некорректный идентификатор' });
    const profile = await meta.getProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    try {
      await social.follow(account.id, profile.id, false);
      return res.json({ profile: await presentProfile(profile, account.id) });
    } catch (err) {
      return socialError(err, res, next);
    }
  }));

  app.get('/api/videos/:id/comments', wrap(async (req, res) => {
    if (!social || !meta) return unavailable(res);
    if (!(await meta.get(req.params.id))) return res.status(404).json({ error: 'Видео не найдено' });
    return res.json({ comments: await social.commentsFor(req.params.id) });
  }));

  app.post('/api/videos/:id/comments', (req, res, next) => {
    if (!social || !meta || !storage) return unavailable(res);
    const type = String(req.headers['content-type'] || '');
    const finish = async ({ text, gif }) => {
      try {
        const account = await requireAccount(req, res);
        if (!account) return undefined;
        if (!(await meta.get(req.params.id))) return res.status(404).json({ error: 'Видео не найдено' });
        const cleaned = cleanText(text || '', 500);
        if (!cleaned && !gif) return res.status(400).json({ error: 'Напишите комментарий или приложите GIF' });
        if (gif && !account.premium) {
          return res.status(402).json({ error: 'GIF в комментариях доступны в МяуТап+' });
        }
        const comment = await social.addComment({
          videoId: req.params.id,
          accountId: account.id,
          text: cleaned,
          hasGif: Boolean(gif),
        });
        if (gif) {
          await storage.putBuffer(`gifs/${comment.id}.gif`, gif.buffer, { contentType: 'image/gif' });
        }
        const listed = await social.commentsFor(req.params.id);
        return res.status(201).json({ comment: listed.find((item) => item.id === comment.id) });
      } catch (err) {
        return socialError(err, res, next);
      }
    };
    if (type.includes('application/json')) {
      return jsonBody(req, res, () => {
        finish({ text: req.body?.text, gif: null });
      });
    }
    if (!type.includes('multipart/form-data')) {
      return res.status(415).json({ error: 'Нужен JSON или форма' });
    }
    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: { files: 1, fields: 4, fieldSize: 8 * 1024, parts: 4, fileSize: GIF_MAX },
      });
    } catch (err) {
      console.error(err);
      return res.status(400).json({ error: 'Некорректный запрос' });
    }
    const fields = {};
    const gif = { buffer: null, error: null, chunks: [], size: 0 };
    parser.on('field', (name, value) => {
      if (name === 'text') fields.text = value;
    });
    parser.on('file', (name, stream) => {
      if (name !== 'gif') {
        stream.resume();
        return;
      }
      stream.on('data', (chunk) => {
        if (gif.error) return;
        gif.size += chunk.length;
        if (gif.size > GIF_MAX) {
          gif.error = 'GIF больше 2 МБ';
          gif.chunks = [];
          return;
        }
        gif.chunks.push(chunk);
      });
      stream.on('limit', () => {
        gif.error = 'GIF больше 2 МБ';
        gif.chunks = [];
      });
      stream.on('end', () => {
        if (gif.error || gif.chunks.length === 0) return;
        const buffer = Buffer.concat(gif.chunks);
        gif.chunks = [];
        if (!sniffGif(buffer)) {
          gif.error = 'Нужен файл GIF';
          return;
        }
        gif.buffer = buffer;
      });
    });
    parser.on('error', (err) => {
      console.error(err);
      if (!res.headersSent) res.status(400).json({ error: 'Некорректный запрос' });
    });
    parser.on('finish', () => {
      if (gif.error) return res.status(400).json({ error: gif.error });
      return finish({
        text: fields.text,
        gif: gif.buffer ? { buffer: gif.buffer } : null,
      });
    });
    return req.pipe(parser);
  });

  app.get('/api/comments/:id/gif', wrap(async (req, res) => {
    if (!social || !storage) return unavailable(res);
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Некорректный идентификатор' });
    const comment = await social.commentById(req.params.id);
    if (!comment?.hasGif) return res.status(404).json({ error: 'GIF не найден' });
    const opened = await storage.open(`gifs/${comment.id}.gif`, null);
    if (!opened || opened.unsatisfiable) return res.status(404).json({ error: 'GIF не найден' });
    res.status(200);
    res.setHeader('Content-Type', 'image/gif');
    res.setHeader('Content-Length', String(opened.contentLength));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    pipeOut(res, asNodeStream(opened.stream));
    return undefined;
  }));

  app.post('/api/videos/:id/share', jsonBody, wrap(async (req, res, next) => {
    const account = await requireAccount(req, res);
    if (!account) return undefined;
    const video = await meta.get(req.params.id);
    if (!video) return res.status(404).json({ error: 'Видео не найдено' });
    const nickname = cleanText(req.body?.nickname, 40);
    if (!nickname) return res.status(400).json({ error: 'Укажите ник' });
    const recipient = await meta.profileByNickname(nickname);
    if (!recipient) return res.status(404).json({ error: 'Профиль не найден' });
    const recipientAccount = await social.accountById(recipient.id);
    if (!recipientAccount) return res.status(404).json({ error: 'Этот человек ещё не зарегистрирован в МяуТап' });
    try {
      const row = await social.share({ videoId: video.id, fromId: account.id, toId: recipient.id });
      return res.status(201).json({ share: { id: row.id, videoId: video.id, to: recipient.nickname } });
    } catch (err) {
      return socialError(err, res, next);
    }
  }));

  app.use((req, res) => {
    res.status(404).json({ error: 'Не найдено' });
  });

  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    console.error(err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  });

  return { app, config, storage, meta };
}
