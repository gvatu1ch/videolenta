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
import { DESKTOP_SUCCESS, missingGoogleMessage } from '../src/google.js';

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
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'test-secret',
    MAX_UPLOAD_MB: '32',
    RATE_LIMIT_UPLOADS: '50',
    RATE_LIMIT_GLOBAL: '100',
    PORT: '0',
  });
  return { ...config, ...extra };
}

function jsonResponse(status, data) {
  const text = JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => data,
  };
}

function googleDouble() {
  const people = new Map();
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    if (target.pathname === '/token') {
      const params = new URLSearchParams(init.body);
      const person = people.get(params.get('code'));
      if (!person) return jsonResponse(400, { error: 'invalid_grant' });
      const payload = Buffer.from(JSON.stringify({
        sub: person.sub,
        email: person.email,
        name: person.name,
        picture: person.picture || '',
      })).toString('base64url');
      return jsonResponse(200, {
        access_token: `token-${person.sub}`,
        id_token: `x.${payload}.y`,
        token_type: 'Bearer',
      });
    }
    if (String(target.pathname).endsWith('/userinfo')) {
      const header = init.headers?.Authorization || init.headers?.authorization || '';
      const sub = String(header).replace(/^Bearer token-/, '');
      const person = people.get(sub);
      if (!person) return jsonResponse(401, {});
      return jsonResponse(200, {
        sub: person.sub,
        email: person.email,
        name: person.name,
        picture: person.picture || '',
      });
    }
    throw new Error(`unexpected google url ${url}`);
  };
  return {
    fetch: fetchImpl,
    add(person) { people.set(person.sub, person); },
  };
}

async function loginGoogle(base, google, { name, email, sub, picture = '' }) {
  google.add({ name, email, sub, picture });
  const state = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  const start = await fetch(`${base}/api/auth/google/start?mode=desktop&state=${state}`, { redirect: 'manual' });
  assert.equal(start.status, 302, await start.text());
  const callback = await fetch(`${base}/api/auth/google/callback?code=${encodeURIComponent(sub)}&state=${state}`, {
    headers: { accept: 'text/html' },
  });
  const html = await callback.text();
  assert.equal(callback.status, 200, html);
  assert.match(html, /Вход в МяуТап выполнен/);
  const polled = await fetch(`${base}/api/auth/google/poll?state=${state}`);
  const body = await polled.json();
  assert.equal(polled.status, 200, JSON.stringify(body));
  assert.equal(body.status, 'ready');
  assert.match(body.token, /^[a-f0-9]{64}$/i);
  return body;
}

async function postVideo(base, { title, nickname, key = 'test-key', filename = 'clip.mp4', data, thumb, profileId, token }) {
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
      ...(key ? { 'x-upload-key': key } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'test-secret',
  });
  assert.equal(config.storageBackend, 'disk');
  assert.equal(config.storageFallback, true);
  assert.equal(config.uploadKey, '');
  const google = googleDouble();
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  try {
    const health = await (await fetch(`${server.base}/health`)).json();
    assert.equal(health.configured, true);
    assert.equal(health.storage, 'disk');
    assert.equal(health.uploadKeyRequired, false);
    const anonymous = await postVideo(server.base, {
      title: 'Без ключа',
      nickname: 'Маша',
      key: '',
      data: videoBytes(256, 11),
    });
    assert.equal(anonymous.status, 401);
    const account = await loginGoogle(server.base, google, {
      name: 'Маша',
      email: 'masha@example.com',
      sub: 'masha-nokey',
    });
    const uploaded = await postVideo(server.base, {
      title: 'Без ключа',
      nickname: 'Маша',
      key: '',
      token: account.token,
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
  const google = googleDouble();
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  const first = videoBytes(48 * 1024, 3);
  const second = videoBytes(8 * 1024, 9);
  const masha = await loginGoogle(server.base, google, { name: 'Маша', email: 'masha@example.com', sub: 'masha-feed' });
  const ilya = await loginGoogle(server.base, google, { name: 'Илья', email: 'ilya@example.com', sub: 'ilya-feed' });
  const lena = await loginGoogle(server.base, google, { name: 'Лена', email: 'lena@example.com', sub: 'lena-feed' });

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
      token: masha.token,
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
      token: ilya.token,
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
      headers: { 'x-upload-key': 'test-key', authorization: `Bearer ${lena.token}` },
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
      token: masha.token,
      data: videoBytes(128, 2),
    });
    assert.equal(denied.status, 401);

    const badType = await postVideo(server.base, {
      title: 'Архив',
      nickname: 'Маша',
      filename: 'notes.exe',
      token: masha.token,
      data: videoBytes(128, 4),
    });
    assert.equal(badType.status, 400);

    const noTitle = await postVideo(server.base, {
      title: '   ',
      nickname: 'Маша',
      token: masha.token,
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
  const google = googleDouble();
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  const account = await loginGoogle(server.base, google, { name: 'Маша', email: 'masha@example.com', sub: 'masha-limit' });
  try {
    const tooBig = await postVideo(server.base, {
      title: 'Большой',
      nickname: 'Маша',
      token: account.token,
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
  const limitedGoogle = googleDouble();
  const limited = await createApp({
    config: diskConfig(limitedDir, { rateLimitUploads: 2, rateLimitGlobal: 10 }),
    googleFetch: limitedGoogle.fetch,
  });
  const limitedServer = await listen(limited.app);
  const limitedAccount = await loginGoogle(limitedServer.base, limitedGoogle, {
    name: 'Маша',
    email: 'masha@example.com',
    sub: 'masha-rate',
  });
  try {
    const ok1 = await postVideo(limitedServer.base, {
      title: 'Раз',
      nickname: 'Маша',
      token: limitedAccount.token,
      data: videoBytes(64, 1),
    });
    const ok2 = await postVideo(limitedServer.base, {
      title: 'Два',
      nickname: 'Маша',
      token: limitedAccount.token,
      data: videoBytes(64, 2),
    });
    const blocked = await postVideo(limitedServer.base, {
      title: 'Три',
      nickname: 'Маша',
      token: limitedAccount.token,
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
  const google = googleDouble();
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  let videoId = '';
  const author = await loginGoogle(server.base, google, { name: 'Автор', email: 'author@example.com', sub: 'author-social' });
  const fan = await loginGoogle(server.base, google, { name: 'Фан', email: 'fan@example.com', sub: 'fan-social' });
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
      token: author.token,
      data: videoBytes(1024, 7),
    });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    assert.equal(uploaded.json.video.profileId, author.account.id);
    assert.equal(uploaded.json.video.nickname, 'Автор');
    assert.equal(uploaded.json.video.likes, 0);
    assert.equal(uploaded.json.video.views, 0);
    videoId = uploaded.json.video.id;

    const clash = await postVideo(server.base, {
      title: 'Без входа',
      nickname: 'Маша',
      data: videoBytes(128, 8),
    });
    assert.equal(clash.status, 401);

    async function react(action, deviceId, token) {
      const res = await fetch(`${server.base}/api/videos/${videoId}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ deviceId }),
      });
      return { status: res.status, json: await res.json() };
    }

    const guestLike = await react('like', alice);
    assert.equal(guestLike.status, 401);
    const like = await react('like', alice, author.token);
    assert.equal(like.json.likes, 1);
    assert.equal(like.json.liked, true);
    const again = await react('like', alice, author.token);
    assert.equal(again.json.likes, 1);
    const bobLike = await react('like', bob, fan.token);
    assert.equal(bobLike.json.likes, 2);
    const unlike = await react('unlike', alice, author.token);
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
    assert.equal(card.profileId, author.account.id);

    const profile = await (await fetch(`${server.base}/api/profiles/${author.account.id}`)).json();
    assert.equal(profile.profile.videoCount, 1);
    assert.equal(profile.profile.likeCount, 1);
    const own = await (await fetch(`${server.base}/api/profiles/${author.account.id}/videos`)).json();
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

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

test('accounts, premium GIF comments, follows and shares', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-auth-'));
  const config = diskConfig(dir, { uploadKey: '' });
  const google = googleDouble();
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  try {
    const created = await loginGoogle(server.base, google, {
      name: 'Маша',
      email: 'masha@example.com',
      sub: 'google-masha',
      picture: 'https://lh3.googleusercontent.com/a/masha',
    });
    assert.equal(created.account.email, 'masha@example.com');
    assert.equal(created.account.premium, false);
    assert.equal(created.account.plan, 'free');
    assert.equal(created.account.google, true);
    assert.equal(created.account.nickname, 'Маша');
    assert.equal(typeof created.token, 'string');
    assert.equal(created.account.salt, undefined);
    assert.equal(created.account.hash, undefined);
    assert.equal(created.account.preferences.autoplay, true);
    assert.equal(created.account.preferences.loop, true);
    assert.equal(created.account.preferences.startMuted, false);

    const again = await loginGoogle(server.base, google, {
      name: 'Маша',
      email: 'masha@example.com',
      sub: 'google-masha',
      picture: 'https://lh3.googleusercontent.com/a/masha',
    });
    assert.equal(again.account.id, created.account.id);

    const other = await loginGoogle(server.base, google, {
      name: 'Маша',
      email: 'other@example.com',
      sub: 'google-other',
    });
    assert.notEqual(other.account.nickname, 'Маша');
    assert.match(other.account.nickname, /Маша/);

    const auth = { authorization: `Bearer ${created.token}` };
    const me = await fetch(`${server.base}/api/me`, { headers: auth });
    const meBody = await me.json();
    assert.equal(me.status, 200);
    assert.equal(meBody.profile.nickname, 'Маша');
    assert.equal(meBody.profile.followers, 0);

    const locked = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Маша', bio: 'чужая правка' }),
    });
    assert.equal(locked.status, 401);

    const edited = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Маша', bio: 'Ночные ролики' }),
    });
    const editedBody = await edited.json();
    assert.equal(edited.status, 200, JSON.stringify(editedBody));
    assert.equal(editedBody.profile.bio, 'Ночные ролики');
    assert.equal(editedBody.profile.avatarUrl, 'https://lh3.googleusercontent.com/a/masha');

    const renamed = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        nickname: 'Маша',
        displayName: 'Мария',
        bio: 'Ночные ролики',
        banner: '#7c5cff',
      }),
    });
    const renamedBody = await renamed.json();
    assert.equal(renamed.status, 200, JSON.stringify(renamedBody));
    assert.equal(renamedBody.profile.displayName, 'Мария');
    assert.equal(renamedBody.profile.banner, '#7c5cff');

    const clash = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: other.account.nickname, bio: 'Ночные ролики' }),
    });
    assert.equal(clash.status, 409);

    const badBanner = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Маша', bio: 'Ночные ролики', banner: 'red' }),
    });
    assert.equal(badBanner.status, 400);

    const prefs = await fetch(`${server.base}/api/me/preferences`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ autoplay: false, startMuted: true, loop: false, volume: 0.4 }),
    });
    const prefsBody = await prefs.json();
    assert.equal(prefs.status, 200, JSON.stringify(prefsBody));
    assert.equal(prefsBody.account.preferences.autoplay, false);
    assert.equal(prefsBody.account.preferences.startMuted, true);
    assert.equal(prefsBody.account.preferences.loop, false);
    assert.equal(prefsBody.account.preferences.volume, 0.4);

    const avatar = multipart([
      { name: 'nickname', value: 'Маша' },
      { name: 'displayName', value: 'Мария' },
      { name: 'bio', value: 'Ночные ролики' },
      { name: 'banner', value: '#7c5cff' },
      { name: 'avatar', file: 'face.png', type: 'image/png', data: PNG },
    ]);
    const withAvatar = await fetch(`${server.base}/api/profiles/${created.account.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': avatar.contentType },
      body: avatar.body,
    });
    const avatarBody = await withAvatar.json();
    assert.equal(withAvatar.status, 200, JSON.stringify(avatarBody));
    assert.equal(avatarBody.profile.hasAvatar, true);
    assert.match(avatarBody.profile.avatarUrl, /\/api\/profiles\//);
    const face = await fetch(`${server.base}${avatarBody.profile.avatarUrl}`);
    assert.equal(face.status, 200);
    assert.deepEqual(Buffer.from(await face.arrayBuffer()), PNG);

    const uploaded = await postVideo(server.base, {
      title: 'Ночь',
      nickname: 'Маша',
      key: '',
      token: created.token,
      profileId: created.account.id,
      data: videoBytes(256, 4),
    });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    const videoId = uploaded.json.video.id;

    const anon = await fetch(`${server.base}/api/videos/${videoId}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'привет' }),
    });
    assert.equal(anon.status, 401);

    const textComment = await fetch(`${server.base}/api/videos/${videoId}/comments`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'мяу' }),
    });
    const textBody = await textComment.json();
    assert.equal(textComment.status, 201, JSON.stringify(textBody));
    assert.equal(textBody.comment.text, 'мяу');
    assert.equal(textBody.comment.author.nickname, 'Маша');

    const gifEarly = multipart([
      { name: 'text', value: '' },
      { name: 'gif', file: 'tap.gif', type: 'image/gif', data: GIF },
    ]);
    const blockedGif = await fetch(`${server.base}/api/videos/${videoId}/comments`, {
      method: 'POST',
      headers: { ...auth, 'content-type': gifEarly.contentType },
      body: gifEarly.body,
    });
    assert.equal(blockedGif.status, 402);

    const cards = await fetch(`${server.base}/api/me/plan`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'premium', card: '4242424242424242' }),
    });
    assert.equal(cards.status, 400);

    const upgrade = await fetch(`${server.base}/api/me/plan`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'premium' }),
    });
    const upgradeBody = await upgrade.json();
    assert.equal(upgrade.status, 200, JSON.stringify(upgradeBody));
    assert.equal(upgradeBody.account.premium, true);

    const gifOk = await fetch(`${server.base}/api/videos/${videoId}/comments`, {
      method: 'POST',
      headers: { ...auth, 'content-type': gifEarly.contentType },
      body: gifEarly.body,
    });
    const gifBody = await gifOk.json();
    assert.equal(gifOk.status, 201, JSON.stringify(gifBody));
    assert.ok(gifBody.comment.gifUrl);
    const gifFile = await fetch(`${server.base}${gifBody.comment.gifUrl}`);
    assert.equal(gifFile.status, 200);
    assert.equal(gifFile.headers.get('content-type'), 'image/gif');
    assert.deepEqual(Buffer.from(await gifFile.arrayBuffer()), GIF);

    const ilya = await loginGoogle(server.base, google, {
      name: 'Илья',
      email: 'ilya@example.com',
      sub: 'google-ilya',
    });

    const share = await fetch(`${server.base}/api/videos/${videoId}/share`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Илья' }),
    });
    const shareBody = await share.json();
    assert.equal(share.status, 201, JSON.stringify(shareBody));

    const inbox = await fetch(`${server.base}/api/me/inbox`, {
      headers: { authorization: `Bearer ${ilya.token}` },
    });
    const inboxBody = await inbox.json();
    assert.equal(inbox.status, 200, JSON.stringify(inboxBody));
    assert.equal(inboxBody.shares.length, 1);
    assert.equal(inboxBody.shares[0].title, 'Ночь');
    assert.equal(inboxBody.shares[0].from.nickname, 'Маша');

    const follow = await fetch(`${server.base}/api/profiles/${ilya.account.id}/follow`, {
      method: 'POST',
      headers: auth,
    });
    const followBody = await follow.json();
    assert.equal(follow.status, 200, JSON.stringify(followBody));
    assert.equal(followBody.profile.followers, 1);
    assert.equal(followBody.profile.followed, true);

    const loggedOut = await fetch(`${server.base}/api/auth/logout`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(loggedOut.status, 200);
    const after = await fetch(`${server.base}/api/me`, { headers: auth });
    assert.equal(after.status, 401);
  } finally {
    await server.close();
  }
});

test('privacy page no longer promises email codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-privacy-'));
  const { app } = await createApp({ config: diskConfig(dir, { uploadKey: '' }) });
  const server = await listen(app);
  try {
    const page = await fetch(`${server.base}/privacy-policy`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /html/);
    const html = await page.text();
    assert.match(html, /МяуТап/);
    assert.match(html, /MeowTap/);
    assert.match(html, /не продаём адрес/);
    assert.doesNotMatch(html, /SMTP|Resend|Brevo/);
    const redirect = await fetch(`${server.base}/privacy`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/privacy-policy');
    const blocked = await postVideo(server.base, {
      title: 'Гость',
      nickname: 'Гость',
      key: '',
      data: videoBytes(32, 1),
    });
    assert.equal(blocked.status, 401);
  } finally {
    await server.close();
  }
});

test('Google OAuth start, callback, desktop poll and missing env', async () => {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-nogoogle-'));
  const bareConfig = loadConfig({
    STORAGE_BACKEND: 'disk',
    DATA_DIR: bareDir,
    UPLOAD_KEY: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
  });
  const bare = await createApp({ config: bareConfig });
  const bareServer = await listen(bare.app);
  try {
    const state = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    const json = await fetch(`${bareServer.base}/api/auth/google/start?mode=desktop&state=${state}`, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
    });
    const jsonBody = await json.json();
    assert.equal(json.status, 503, JSON.stringify(jsonBody));
    assert.equal(jsonBody.error, missingGoogleMessage());
    assert.match(jsonBody.error, /GOOGLE_CLIENT_ID/);
    assert.match(jsonBody.error, /GOOGLE_CLIENT_SECRET/);
    const html = await fetch(`${bareServer.base}/api/auth/google/start?mode=web&state=${state}`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    });
    const page = await html.text();
    assert.equal(html.status, 503);
    assert.match(page, /GOOGLE_CLIENT_ID/);
    assert.match(page, /МяуТап/);
    const poll = await fetch(`${bareServer.base}/api/auth/google/poll?state=${state}`);
    const pollBody = await poll.json();
    assert.equal(poll.status, 503);
    assert.equal(pollBody.error, missingGoogleMessage());
  } finally {
    await bareServer.close();
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-google-'));
  const google = googleDouble();
  const config = diskConfig(dir, {
    uploadKey: '',
    google: {
      clientId: 'test-client.apps.googleusercontent.com',
      clientSecret: 'test-secret',
      publicBaseUrl: 'https://videolenta-gvatu.onrender.com',
    },
  });
  const { app } = await createApp({ config, googleFetch: google.fetch });
  const server = await listen(app);
  try {
    const state = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    const pending = await fetch(`${server.base}/api/auth/google/poll?state=${state}`);
    assert.equal(pending.status, 404);

    const start = await fetch(`${server.base}/api/auth/google/start?mode=desktop&state=${state}`, {
      redirect: 'manual',
    });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get('location'));
    assert.equal(location.origin, 'https://accounts.google.com');
    assert.equal(location.pathname, '/o/oauth2/v2/auth');
    assert.equal(location.searchParams.get('client_id'), 'test-client.apps.googleusercontent.com');
    assert.equal(location.searchParams.get('redirect_uri'), 'https://videolenta-gvatu.onrender.com/api/auth/google/callback');
    assert.equal(location.searchParams.get('response_type'), 'code');
    assert.equal(location.searchParams.get('state'), state);
    assert.match(location.searchParams.get('scope'), /openid/);

    const waiting = await fetch(`${server.base}/api/auth/google/poll?state=${state}`);
    const waitingBody = await waiting.json();
    assert.equal(waiting.status, 200);
    assert.equal(waitingBody.status, 'pending');

    google.add({
      sub: 'google-cat',
      email: 'cat@example.com',
      name: 'Барсик',
      picture: 'https://lh3.googleusercontent.com/a/barsik',
    });
    const callback = await fetch(`${server.base}/api/auth/google/callback?code=google-cat&state=${state}`, {
      headers: { accept: 'text/html' },
    });
    const html = await callback.text();
    assert.equal(callback.status, 200, html);
    assert.match(html, new RegExp(DESKTOP_SUCCESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(html, /МяуТап/);
    assert.doesNotMatch(html, /Videolenta/i);

    const ready = await fetch(`${server.base}/api/auth/google/poll?state=${state}`);
    const readyBody = await ready.json();
    assert.equal(ready.status, 200, JSON.stringify(readyBody));
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.account.nickname, 'Барсик');
    assert.equal(readyBody.account.email, 'cat@example.com');
    assert.equal(readyBody.account.displayName, 'Барсик');
    const me = await fetch(`${server.base}/api/me`, {
      headers: { authorization: `Bearer ${readyBody.token}` },
    });
    const meBody = await me.json();
    assert.equal(me.status, 200, JSON.stringify(meBody));
    assert.equal(meBody.profile.displayName, 'Барсик');
    assert.equal(meBody.profile.avatarUrl, 'https://lh3.googleusercontent.com/a/barsik');

    const spent = await fetch(`${server.base}/api/auth/google/poll?state=${state}`);
    const spentBody = await spent.json();
    assert.equal(spent.status, 404, JSON.stringify(spentBody));

    const webState = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    const webStart = await fetch(`${server.base}/api/auth/google/start?mode=web&state=${webState}`, {
      redirect: 'manual',
    });
    assert.equal(webStart.status, 302);
    google.add({
      sub: 'google-web',
      email: 'web@example.com',
      name: 'Веб',
      picture: '',
    });
    const webCallback = await fetch(`${server.base}/api/auth/google/callback?code=google-web&state=${webState}`, {
      redirect: 'manual',
    });
    assert.equal(webCallback.status, 302);
    const done = webCallback.headers.get('location');
    assert.match(done, /^https:\/\/videolenta-gvatu\.onrender\.com\/auth\/complete#/);
    const hash = new URL(done).hash.slice(1);
    const params = new URLSearchParams(hash);
    assert.match(params.get('token'), /^[a-f0-9]{64}$/i);
    assert.equal(params.get('state'), webState);
    const complete = await fetch(`${server.base}/auth/complete`);
    const completeHtml = await complete.text();
    assert.equal(complete.status, 200);
    assert.match(completeHtml, /Вход в МяуТап выполнен/);

    const bad = await fetch(`${server.base}/api/auth/google/start?mode=desktop&state=short`, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
    });
    const badBody = await bad.json();
    assert.equal(bad.status, 400, JSON.stringify(badBody));
    assert.match(badBody.error, /Войти через Google/);
  } finally {
    await server.close();
  }
});

