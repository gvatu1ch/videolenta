import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { loadConfig, storageProblems } from '../src/config.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { describeRange, parseRange } from '../src/range.js';
import { cleanText, uploadKeyOk, videoExt } from '../src/util.js';
import { createApp } from '../src/app.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function videoBytes(size, seed) {
  const data = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) data[i] = (i + seed) % 251;
  data.write('vl-test', 0);
  return data;
}

function multipart(parts) {
  const boundary = `----vl${randomUUID().replace(/-/g, '')}`;
  const chunks = [];
  for (const part of parts) {
    if (part.file) {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.file}"\r\nContent-Type: ${part.type || 'application/octet-stream'}\r\n\r\n`,
      ));
      chunks.push(part.data);
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`,
      ));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function listen(app) {
  const server = http.createServer(app);
  server.requestTimeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections?.();
      server.close();
      return once(server, 'close');
    },
  };
}

function diskConfig(dir, extra = {}) {
  const config = loadConfig({
    STORAGE_BACKEND: 'disk',
    DATA_DIR: dir,
    UPLOAD_KEY: 'test-key',
    MAX_UPLOAD_MB: '32',
    RATE_LIMIT_UPLOADS: '50',
    RATE_LIMIT_GLOBAL: '100',
    PORT: '0',
  });
  return { ...config, ...extra };
}

async function postVideo(base, { title, nickname, key = 'test-key', filename = 'clip.mp4', data, thumb, profileId }) {
  const parts = [
    { name: 'title', value: title },
    { name: 'nickname', value: nickname },
    { name: 'uploadKey', value: key },
  ];
  if (profileId) parts.push({ name: 'profileId', value: profileId });
  if (thumb) parts.push({ name: 'thumbnail', file: 'thumb.png', type: 'image/png', data: thumb });
  if (data) parts.push({ name: 'video', file: filename, type: 'video/mp4', data });
  const payload = multipart(parts);
  const res = await fetch(`${base}/api/videos`, {
    method: 'POST',
    headers: {
      'content-type': payload.contentType,
      'x-upload-key': key,
    },
    body: payload.body,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('range parser and small helpers', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
  assert.deepEqual(parseRange('bytes=8-', 10), { start: 8, end: 9 });
  assert.deepEqual(parseRange('bytes=-4', 10), { start: 6, end: 9 });
  assert.equal(parseRange('bytes=20-30', 10).unsatisfiable, true);
  assert.equal(parseRange('not-a-range', 10).invalid, true);
  assert.equal(describeRange(10, 'nope').partial, false);
  assert.equal(describeRange(10, 'bytes=0-0').contentLength, 1);

  assert.equal(cleanText('  Привет\nмир  ', 20), 'Привет мир');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(uploadKeyOk('', 'anything'), true);
  assert.equal(uploadKeyOk('секрет', 'секрет'), true);
  assert.equal(uploadKeyOk('секрет', 'Секрет'), false);
  assert.equal(videoExt('C:\\ролики\\клип.MP4')?.ext, 'mp4');
  assert.equal(videoExt('movie.mkv'), null);

  const fallback = loadConfig({ STORAGE_BACKEND: 's3' });
  assert.equal(fallback.storageBackend, 'disk');
  assert.equal(fallback.storageFallback, true);
  assert.equal(fallback.uploadKey, '');
  assert.deepEqual(storageProblems(fallback), []);
  const ready = loadConfig({
    STORAGE_BACKEND: 's3',
    S3_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
    S3_BUCKET: 'videolenta',
    S3_ACCESS_KEY_ID: 'key',
    S3_SECRET_ACCESS_KEY: 'secret',
  });
  assert.equal(ready.storageBackend, 's3');
  assert.equal(ready.storageFallback, false);
  assert.deepEqual(storageProblems(loadConfig({ STORAGE_BACKEND: 'disk' })), []);

  const limiter = createRateLimiter({ perIp: 2, globalLimit: 10, windowMs: 60_000 });
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), false);
  assert.equal(limiter.allow('b'), true);
});

test('missing S3 settings fall back to disk and uploads work without a key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videolenta-fallback-'));
  const config = loadConfig({
    STORAGE_BACKEND: 's3',
    DATA_DIR: dir,
    UPLOAD_KEY: '',
    S3_ENDPOINT: '',
    S3_BUCKET: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    RATE_LIMIT_UPLOADS: '20',
    RATE_LIMIT_GLOBAL: '20',
    MAX_UPLOAD_MB: '8',
  });
  assert.equal(config.storageBackend, 'disk');
  assert.equal(config.storageFallback, true);
  assert.equal(config.uploadKey, '');
  const { app } = await createApp({ config });
  const server = await listen(app);
  try {
    const health = await (await fetch(`${server.base}/health`)).json();
    assert.equal(health.configured, true);
    assert.equal(health.storage, 'disk');
    assert.equal(health.uploadKeyRequired, false);
    const uploaded = await postVideo(server.base, {
      title: 'Без ключа',
      nickname: 'Маша',
      key: '',
      data: videoBytes(256, 11),
    });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    const feed = await (await fetch(`${server.base}/api/videos`)).json();
    assert.equal(feed.videos.length, 1);
    assert.equal(feed.videos[0].title, 'Без ключа');
  } finally {
    await server.close();
  }
});

test('upload, shared feed, range stream, thumbnail, restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videolenta-'));
  const config = diskConfig(dir);
  const { app } = await createApp({ config });
  const server = await listen(app);
  const first = videoBytes(48 * 1024, 3);
  const second = videoBytes(8 * 1024, 9);

  try {
    const health = await fetch(`${server.base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.storage, 'disk');
    assert.equal(healthBody.configured, true);
    assert.equal(healthBody.uploadKeyRequired, true);

    const opt = await fetch(`${server.base}/api/videos`, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);

    const created = await postVideo(server.base, {
      title: '  Ночной\nкадр  ',
      nickname: 'Маша',
      data: first,
      thumb: PNG,
      filename: 'ночной.mp4',
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.video.title, 'Ночной кадр');
    assert.equal(created.json.video.nickname, 'Маша');
    assert.equal(created.json.video.size, first.length);
    assert.equal(created.json.video.hasThumbnail, true);

    await new Promise((resolve) => setTimeout(resolve, 20));

    const other = await postVideo(server.base, {
      title: 'Второй ролик',
      nickname: 'Илья',
      data: second,
      filename: 'second.webm',
    });
    assert.equal(other.status, 201, JSON.stringify(other.json));
    assert.equal(other.json.video.mime, 'video/webm');
    assert.equal(other.json.video.hasThumbnail, false);

    const fd = new FormData();
    fd.append('title', 'Из браузера');
    fd.append('nickname', 'Лена');
    fd.append('uploadKey', 'test-key');
    fd.append('thumbnail', new File([PNG], 'preview.png', { type: 'image/png' }));
    fd.append('video', new File([videoBytes(4096, 1)], 'клип.mp4', { type: 'video/mp4' }));
    const viaForm = await fetch(`${server.base}/api/videos`, {
      method: 'POST',
      headers: { 'x-upload-key': 'test-key' },
      body: fd,
    });
    const viaFormBody = await viaForm.json();
    assert.equal(viaForm.status, 201, JSON.stringify(viaFormBody));

    const listed = await fetch(`${server.base}/api/videos`);
    const feed = await listed.json();
    assert.equal(feed.videos.length, 3);
    assert.equal(feed.videos[0].title, 'Из браузера');
    const titles = feed.videos.map((video) => video.title).sort();
    assert.deepEqual(titles, ['Второй ролик', 'Из браузера', 'Ночной кадр']);
    const nicknames = new Set(feed.videos.map((video) => video.nickname));
    assert.deepEqual([...nicknames].sort(), ['Илья', 'Лена', 'Маша']);
    assert.equal('uploadKey' in feed.videos[0], false);

    const night = feed.videos.find((video) => video.title === 'Ночной кадр');
    const full = await fetch(`${server.base}${night.streamUrl}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(full.headers.get('content-length')), first.length);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), first);

    const partial = await fetch(`${server.base}${night.streamUrl}`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes 0-15/${first.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), first.subarray(0, 16));

    const suffix = await fetch(`${server.base}${night.streamUrl}`, {
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), first.subarray(first.length - 4));

    const past = await fetch(`${server.base}${night.streamUrl}`, {
      headers: { Range: 'bytes=999999-999999' },
    });
    assert.equal(past.status, 416);

    const head = await fetch(`${server.base}${night.streamUrl}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), first.length);

    const thumb = await fetch(`${server.base}${night.thumbnailUrl}`);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), PNG);

    const plain = feed.videos.find((video) => video.title === 'Второй ролик');
    const noThumb = await fetch(`${server.base}/api/videos/${plain.id}/thumbnail`);
    assert.equal(noThumb.status, 404);

    const denied = await postVideo(server.base, {
      title: 'Чужое',
      nickname: 'Кто-то',
      key: 'wrong',
      data: videoBytes(128, 2),
    });
    assert.equal(denied.status, 401);

    const badType = await postVideo(server.base, {
      title: 'Архив',
      nickname: 'Маша',
      filename: 'notes.exe',
      data: videoBytes(128, 4),
    });
    assert.equal(badType.status, 400);

    const noTitle = await postVideo(server.base, {
      title: '   ',
      nickname: 'Маша',
      data: videoBytes(128, 5),
    });
    assert.equal(noTitle.status, 400);

    const afterRejects = await (await fetch(`${server.base}/api/videos`)).json();
    assert.equal(afterRejects.videos.length, 3);

    const missing = await fetch(`${server.base}/api/videos/${randomUUID()}`);
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }

  const restarted = await createApp({ config });
  const again = await listen(restarted.app);
  try {
    const feed = await (await fetch(`${again.base}/api/videos`)).json();
    assert.equal(feed.videos.length, 3);
    const night = feed.videos.find((video) => video.title === 'Ночной кадр');
    const body = Buffer.from(await (await fetch(`${again.base}${night.streamUrl}`)).arrayBuffer());
    assert.deepEqual(body, first);
  } finally {
    await again.close();
  }
});

test('rejects oversized uploads and rate-limits an address', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videolenta-limit-'));
  const config = diskConfig(dir, { maxUploadBytes: 100, maxUploadMb: 1 });
  const { app } = await createApp({ config });
  const server = await listen(app);
  try {
    const tooBig = await postVideo(server.base, {
      title: 'Большой',
      nickname: 'Маша',
      data: videoBytes(250, 6),
    });
    assert.equal(tooBig.status, 413, JSON.stringify(tooBig.json));
    const feed = await (await fetch(`${server.base}/api/videos`)).json();
    assert.deepEqual(feed.videos, []);
    const leftovers = fs.readdirSync(path.join(dir, 'videos')).filter((name) => !name.endsWith('.partial'));
    assert.deepEqual(leftovers, []);
  } finally {
    await server.close();
  }

  const limitedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videolenta-rate-'));
  const limited = await createApp({
    config: diskConfig(limitedDir, { rateLimitUploads: 2, rateLimitGlobal: 10 }),
  });
  const limitedServer = await listen(limited.app);
  try {
    const ok1 = await postVideo(limitedServer.base, {
      title: 'Раз',
      nickname: 'Маша',
      data: videoBytes(64, 1),
    });
    const ok2 = await postVideo(limitedServer.base, {
      title: 'Два',
      nickname: 'Маша',
      data: videoBytes(64, 2),
    });
    const blocked = await postVideo(limitedServer.base, {
      title: 'Три',
      nickname: 'Маша',
      data: videoBytes(64, 3),
    });
    assert.equal(ok1.status, 201);
    assert.equal(ok2.status, 201);
    assert.equal(blocked.status, 429);
  } finally {
    await limitedServer.close();
  }
});

test('profiles, unique nicknames, likes and views survive restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videolenta-social-'));
  const config = diskConfig(dir);
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
  const { app } = await createApp({ config });
  const server = await listen(app);
  let videoId = '';
  try {
    const created = await fetch(`${server.base}/api/profiles/${alice}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Маша', bio: 'Снимаю ночью' }),
    });
    assert.equal(created.status, 200, await created.clone().text());
    const createdBody = await created.json();
    assert.equal(createdBody.profile.nickname, 'Маша');
    assert.equal(createdBody.profile.bio, 'Снимаю ночью');
    assert.equal(createdBody.profile.videoCount, 0);

    const taken = await fetch(`${server.base}/api/profiles/${bob}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'маша', bio: '' }),
    });
    assert.equal(taken.status, 409);

    const bobProfile = await fetch(`${server.base}/api/profiles/${bob}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Илья', bio: '' }),
    });
    assert.equal(bobProfile.status, 200);

    const avatar = multipart([
      { name: 'nickname', value: 'Маша' },
      { name: 'bio', value: 'Снимаю ночью' },
      { name: 'avatar', file: 'face.png', type: 'image/png', data: PNG },
    ]);
    const withAvatar = await fetch(`${server.base}/api/profiles/${alice}`, {
      method: 'PUT',
      headers: { 'content-type': avatar.contentType },
      body: avatar.body,
    });
    const avatarBody = await withAvatar.json();
    assert.equal(withAvatar.status, 200, JSON.stringify(avatarBody));
    assert.equal(avatarBody.profile.hasAvatar, true);
    const face = await fetch(`${server.base}${avatarBody.profile.avatarUrl}`);
    assert.equal(face.status, 200);
    assert.deepEqual(Buffer.from(await face.arrayBuffer()), PNG);

    const uploaded = await postVideo(server.base, {
      title: 'Ночной кадр',
      nickname: 'Маша',
      profileId: alice,
      data: videoBytes(1024, 7),
    });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    assert.equal(uploaded.json.video.profileId, alice);
    assert.equal(uploaded.json.video.likes, 0);
    assert.equal(uploaded.json.video.views, 0);
    videoId = uploaded.json.video.id;

    const clash = await postVideo(server.base, {
      title: 'Чужое имя',
      nickname: 'Маша',
      profileId: bob,
      data: videoBytes(128, 8),
    });
    assert.equal(clash.status, 409);

    async function react(action, deviceId) {
      const res = await fetch(`${server.base}/api/videos/${videoId}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      });
      return { status: res.status, json: await res.json() };
    }

    const like = await react('like', alice);
    assert.equal(like.json.likes, 1);
    assert.equal(like.json.liked, true);
    const again = await react('like', alice);
    assert.equal(again.json.likes, 1);
    const bobLike = await react('like', bob);
    assert.equal(bobLike.json.likes, 2);
    const unlike = await react('unlike', alice);
    assert.equal(unlike.json.likes, 1);
    assert.equal(unlike.json.liked, false);

    const view = await react('view', alice);
    assert.equal(view.json.views, 1);
    const viewAgain = await react('view', alice);
    assert.equal(viewAgain.json.views, 1);
    const bobView = await react('view', bob);
    assert.equal(bobView.json.views, 2);

    const listed = await (await fetch(`${server.base}/api/videos?deviceId=${bob}`)).json();
    const card = listed.videos.find((video) => video.id === videoId);
    assert.equal(card.liked, true);
    assert.equal(card.likes, 1);
    assert.equal(card.views, 2);
    assert.equal(card.avatarUrl.includes('/api/profiles/'), true);

    const profile = await (await fetch(`${server.base}/api/profiles/${alice}`)).json();
    assert.equal(profile.profile.videoCount, 1);
    assert.equal(profile.profile.likeCount, 1);
    const own = await (await fetch(`${server.base}/api/profiles/${alice}/videos`)).json();
    assert.equal(own.videos.length, 1);
    assert.equal(own.videos[0].title, 'Ночной кадр');

    const lookup = await (await fetch(`${server.base}/api/profiles/lookup?nickname=${encodeURIComponent('маша')}`)).json();
    assert.equal(lookup.profile.id, alice);
  } finally {
    await server.close();
  }

  const restarted = await createApp({ config });
  const again = await listen(restarted.app);
  try {
    const card = await (await fetch(`${again.base}/api/videos/${videoId}?deviceId=${bob}`)).json();
    assert.equal(card.video.likes, 1);
    assert.equal(card.video.views, 2);
    assert.equal(card.video.liked, true);
    const profile = await (await fetch(`${again.base}/api/profiles/${alice}`)).json();
    assert.equal(profile.profile.nickname, 'Маша');
    assert.equal(profile.profile.hasAvatar, true);
  } finally {
    await again.close();
  }
});
