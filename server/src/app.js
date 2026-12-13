import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import express from 'express';
import Busboy from 'busboy';
import { loadConfig, resolveStorage, storageProblems } from './config.js';
import { createStorage } from './storage/index.js';
import { createMeta, nickKey } from './meta.js';
import { createRateLimiter } from './ratelimit.js';
import {
  cleanText,
  videoExt,
  sniffImage,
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

function toPublic(video, deviceId, profile) {
  const likedBy = idList(video.likedBy);
  const viewedBy = idList(video.viewedBy);
  const nickname = profile?.nickname || video.nickname;
  const avatarUrl = profile?.avatarExt
    ? `/api/profiles/${profile.id}/avatar?v=${encodeURIComponent(profile.updatedAt || '')}`
    : null;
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
    bio: profile.bio || '',
    hasAvatar: Boolean(profile.avatarExt),
    avatarUrl: profile.avatarExt
      ? `/api/profiles/${profile.id}/avatar?v=${encodeURIComponent(profile.updatedAt || '')}`
      : null,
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
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Upload-Key');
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

  app.get('/', (_req, res) => {
    res.json({
      name: 'Видеолента',
      health: '/health',
      videos: '/api/videos',
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'videolenta',
      storage: config.storageBackend,
      configured: problems.length === 0,
      maxUploadMb: config.maxUploadMb,
      uploadKeyRequired: Boolean(config.uploadKey),
    });
  });

  const jsonBody = express.json({ limit: '32kb' });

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

  app.post('/api/videos', (req, res) => {
    if (!storage || !meta) return unavailable(res);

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
        let nickname = cleanText(fields.nickname, 40);
        const profileId = ID_RE.test(fields.profileId) ? fields.profileId : null;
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
  });

  async function react(req, res, kind, enabled) {
    if (!meta) return unavailable(res);
    if (!ID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Некорректный идентификатор' });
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

  function cleanProfileBody(body) {
    const nickname = cleanText(body?.nickname, 40);
    const bio = cleanText(body?.bio || '', 280);
    if (!nickname) return { error: 'Укажите ник' };
    return { nickname, bio };
  }

  app.get('/api/profiles/lookup', wrap(async (req, res) => {
    if (!meta) return unavailable(res);
    const nickname = cleanText(typeof req.query.nickname === 'string' ? req.query.nickname : '', 40);
    if (!nickname) return res.status(400).json({ error: 'Укажите ник' });
    const profile = await meta.profileByNickname(nickname);
    if (!profile) return res.status(404).json({ error: 'Профиль не найден' });
    const videos = await meta.list();
    res.json({ profile: profileStats(profile, videos) });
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
    const videos = await meta.list();
    res.json({ profile: profileStats(profile, videos) });
  }));

  async function saveProfile(id, { nickname, bio, avatar }) {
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
      avatarExt,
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
        saveProfile(req.params.id, cleaned)
          .then(async (profile) => {
            const videos = await meta.list();
            res.json({ profile: profileStats(profile, videos) });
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
      if (name === 'nickname' || name === 'bio') fields[name] = value;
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
        const profile = await saveProfile(req.params.id, {
          ...cleaned,
          avatar: avatar.buffer ? { buffer: avatar.buffer, ...avatar.info } : null,
        });
        const videos = await meta.list();
        return res.json({ profile: profileStats(profile, videos) });
      } catch (err) {
        if (err.code === 'NICK_TAKEN') return res.status(409).json({ error: 'Этот ник уже занят' });
        return next(err);
      }
    });
    return req.pipe(parser);
  });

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
