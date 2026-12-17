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
import { createMailer, mailChannel, mailSettings, mailWarnings } from '../src/mail.js';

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

function testMailer() {
  const messages = [];
  return {
    configured: true,
    messages,
    async sendCode(message) {
      messages.push(message);
    },
  };
}

async function registerAccount(base, mailer, { nickname, password = 'night-cat', email }) {
  const asked = await fetch(`${base}/api/auth/email-code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, purpose: 'register' }),
  });
  const askedBody = await asked.json();
  assert.equal(asked.status, 200, JSON.stringify(askedBody));
  const code = mailer.messages.at(-1)?.code;
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname, password, email, code }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  return json;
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
  });
  assert.equal(config.storageBackend, 'disk');
  assert.equal(config.storageFallback, true);
  assert.equal(config.uploadKey, '');
  const mailer = testMailer();
  const { app } = await createApp({ config, mailer });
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
    const account = await registerAccount(server.base, mailer, {
      nickname: 'Маша',
      email: 'masha@example.com',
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
  const mailer = testMailer();
  const { app } = await createApp({ config, mailer });
  const server = await listen(app);
  const first = videoBytes(48 * 1024, 3);
  const second = videoBytes(8 * 1024, 9);
  const masha = await registerAccount(server.base, mailer, { nickname: 'Маша', email: 'masha@example.com' });
  const ilya = await registerAccount(server.base, mailer, { nickname: 'Илья', email: 'ilya@example.com' });
  const lena = await registerAccount(server.base, mailer, { nickname: 'Лена', email: 'lena@example.com' });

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
  const mailer = testMailer();
  const { app } = await createApp({ config, mailer });
  const server = await listen(app);
  const account = await registerAccount(server.base, mailer, { nickname: 'Маша', email: 'masha@example.com' });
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
  const limitedMailer = testMailer();
  const limited = await createApp({
    config: diskConfig(limitedDir, { rateLimitUploads: 2, rateLimitGlobal: 10 }),
    mailer: limitedMailer,
  });
  const limitedServer = await listen(limited.app);
  const limitedAccount = await registerAccount(limitedServer.base, limitedMailer, {
    nickname: 'Маша',
    email: 'masha@example.com',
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
  const mailer = testMailer();
  const { app } = await createApp({ config, mailer });
  const server = await listen(app);
  let videoId = '';
  const author = await registerAccount(server.base, mailer, { nickname: 'Автор', email: 'author@example.com' });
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
  const mailer = testMailer();
  const { app } = await createApp({ config, mailer });
  const server = await listen(app);
  try {
    const created = await registerAccount(server.base, mailer, {
      nickname: 'Маша',
      email: 'masha@example.com',
    });
    assert.equal(created.account.email, 'masha@example.com');
    assert.equal(created.account.premium, false);
    assert.equal(created.account.plan, 'free');
    assert.equal(typeof created.token, 'string');
    assert.equal(created.account.salt, undefined);
    assert.equal(created.account.hash, undefined);

    const wrong = await fetch(`${server.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Маша', password: 'wrong-pass' }),
    });
    assert.equal(wrong.status, 401);

    const codeAsk = await fetch(`${server.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'other@example.com', purpose: 'register' }),
    });
    assert.equal(codeAsk.status, 200);
    const taken = await fetch(`${server.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nickname: 'маша',
        password: 'night-cat',
        email: 'other@example.com',
        code: mailer.messages.at(-1).code,
      }),
    });
    assert.equal(taken.status, 409);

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

    const ilya = await registerAccount(server.base, mailer, {
      nickname: 'Илья',
      email: 'ilya@example.com',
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

test('privacy page, upload auth and Resend confirmation codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-mail-'));
  const plain = await createApp({ config: diskConfig(dir, { uploadKey: '' }) });
  const plainServer = await listen(plain.app);
  try {
    const page = await fetch(`${plainServer.base}/privacy-policy`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /html/);
    const html = await page.text();
    assert.match(html, /МяуТап/);
    assert.match(html, /MeowTap/);
    assert.match(html, /не передаём его третьим лицам|не передаём адрес|не продаём адрес/);
    const redirect = await fetch(`${plainServer.base}/privacy`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/privacy-policy');
    const blocked = await postVideo(plainServer.base, {
      title: 'Гость',
      nickname: 'Гость',
      key: '',
      data: videoBytes(32, 1),
    });
    assert.equal(blocked.status, 401);
    const unsent = await fetch(`${plainServer.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', purpose: 'register' }),
    });
    const unsentBody = await unsent.json();
    assert.equal(unsent.status, 503, JSON.stringify(unsentBody));
    assert.match(unsentBody.error, /не настроена/);
  } finally {
    await plainServer.close();
  }

  const calls = [];
  const mailer = createMailer({
    apiKey: 're_test',
    from: 'МяуТап <codes@meowtap.test>',
  }, async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ id: 'email_123' }), text: async () => '' };
  });
  await mailer.sendCode({ to: 'person@example.com', code: '123456', purpose: 'register' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test');
  assert.match(calls[0].init.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/i);
  const message = JSON.parse(calls[0].init.body);
  assert.equal(message.from, 'МяуТап <codes@meowtap.test>');
  assert.deepEqual(message.to, ['person@example.com']);
  assert.match(message.text, /123456/);
  assert.match(message.html, /123456/);

  let attempts = 0;
  const flaky = createMailer({ apiKey: 're_test', from: 'МяуТап <onboarding@resend.dev>' }, async () => {
    attempts += 1;
    if (attempts === 1) return { ok: false, status: 500, text: async () => 'down', json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 'email_retry' }), text: async () => '' };
  });
  await flaky.sendCode({ to: 'person@example.com', code: '654321', purpose: 'login' });
  assert.equal(attempts, 2);

  let rejected = 0;
  const clientError = createMailer({ apiKey: 're_test', from: 'МяуТап <onboarding@resend.dev>' }, async () => {
    rejected += 1;
    return { ok: false, status: 422, text: async () => 'bad', json: async () => ({}) };
  });
  await assert.rejects(
    () => clientError.sendCode({ to: 'person@example.com', code: '111111', purpose: 'register' }),
    (err) => err.code === 'MAIL_FAILED',
  );
  assert.equal(rejected, 1);

  const bare = createMailer({ apiKey: '', from: '' });
  await assert.rejects(
    () => bare.sendCode({ to: 'a@b.c', code: '000000', purpose: 'register' }),
    (err) => err.code === 'MAIL_UNCONFIGURED',
  );

  const expiredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-code-'));
  const expiredMailer = testMailer();
  const expired = await createApp({
    config: diskConfig(expiredDir, { uploadKey: '', mail: { codeTtlMs: 0 } }),
    mailer: expiredMailer,
  });
  const expiredServer = await listen(expired.app);
  try {
    const asked = await fetch(`${expiredServer.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'late@example.com', purpose: 'register' }),
    });
    assert.equal(asked.status, 200);
    const late = await fetch(`${expiredServer.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nickname: 'Поздний',
        password: 'night-cat',
        email: 'late@example.com',
        code: expiredMailer.messages.at(-1).code,
      }),
    });
    const lateBody = await late.json();
    assert.equal(late.status, 400, JSON.stringify(lateBody));
    assert.match(lateBody.error, /истёк/);
  } finally {
    await expiredServer.close();
  }
});

test('Gmail SMTP sends the code when no HTTPS transport is configured', async () => {
  const parsed = mailSettings({
    SMTP_USER: ' example@gmail.com ',
    SMTP_PASS: 'abcd efgh ijkl mnop',
    SMTP_FROM_NAME: '',
    RESEND_API_KEY: 're_fallback',
    RESEND_FROM_EMAIL: 'codes@meowtap.test',
  });
  assert.equal(parsed.smtp.user, 'example@gmail.com');
  assert.equal(parsed.smtp.pass, 'abcdefghijklmnop');
  assert.equal(parsed.smtp.host, 'smtp.gmail.com');
  assert.equal(parsed.smtp.port, 465);
  assert.equal(parsed.smtp.fromName, 'МяуТап');
  assert.equal(mailChannel(parsed), 'Resend API');
  assert.equal(mailChannel(mailSettings({
    SMTP_USER: 'example@gmail.com',
    SMTP_PASS: 'abcdefghijklmnop',
  })), 'Gmail SMTP');
  assert.deepEqual(mailWarnings(parsed), []);

  const starTls = mailSettings({ SMTP_USER: 'a@gmail.com', SMTP_PASS: 'x', SMTP_PORT: '587' });
  assert.equal(starTls.smtp.port, 587);

  const transports = [];
  let fetched = 0;
  const smtp = createMailer({
    smtp: { user: 'example@gmail.com', pass: 'abcd efgh ijkl mnop', port: 465, fromName: 'МяуТап' },
    apiKey: '',
    from: '',
  }, async () => {
    fetched += 1;
    throw new Error('HTTPS не должен вызываться, пока задан только SMTP');
  }, (options) => {
    transports.push(options);
    return {
      sendMail: async (message) => {
        transports.at(-1).message = message;
        return { messageId: '<code@gmail.com>' };
      },
    };
  });
  await smtp.sendCode({ to: 'person@example.com', code: '123456', purpose: 'register' });
  assert.equal(fetched, 0);
  assert.equal(transports.length, 1);
  assert.equal(transports[0].host, 'smtp.gmail.com');
  assert.equal(transports[0].port, 465);
  assert.equal(transports[0].secure, true);
  assert.equal(transports[0].requireTLS, false);
  assert.equal(transports[0].auth.user, 'example@gmail.com');
  assert.equal(transports[0].auth.pass, 'abcdefghijklmnop');
  assert.equal(transports[0].message.from, 'МяуТап <example@gmail.com>');
  assert.equal(transports[0].message.to, 'person@example.com');
  assert.match(transports[0].message.html, /123456/);
  assert.match(transports[0].message.text, /123456/);

  const starttlsCalls = [];
  const starttls = createMailer({
    smtp: { user: 'example@gmail.com', pass: 'secret', host: 'smtp.gmail.com', port: 587 },
  }, fetch, (options) => {
    starttlsCalls.push(options);
    return { sendMail: async () => ({ messageId: '<tls@gmail.com>' }) };
  });
  await starttls.sendCode({ to: 'person@example.com', code: '654321', purpose: 'login' });
  assert.equal(starttlsCalls[0].port, 587);
  assert.equal(starttlsCalls[0].secure, false);
  assert.equal(starttlsCalls[0].requireTLS, true);

  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    const bare = createMailer({ apiKey: '', from: '', smtp: { user: '', pass: '' } });
    await assert.rejects(
      () => bare.sendCode({ to: 'a@b.c', code: '000000', purpose: 'register' }),
      (err) => err.code === 'MAIL_UNCONFIGURED' && /не настроена/.test(err.message),
    );
  } finally {
    console.error = original;
  }
  assert.match(logs.join('\n'), /SMTP_USER/);
  assert.match(logs.join('\n'), /SMTP_PASS/);
  assert.match(logs.join('\n'), /RESEND_API_KEY/);
  assert.equal(mailChannel({ apiKey: 're_only' }), 'Resend API');
  assert.match(mailWarnings({ smtp: { user: 'a@gmail.com', pass: '' }, apiKey: 're_only' }).join('\n'), /SMTP_PASS/);
});

test('HTTPS webhook and Brevo send the code before Resend and SMTP', async () => {
  const webhookSettings = mailSettings({
    MAIL_WEBHOOK_URL: ' https://script.google.com/macros/s/abc/exec ',
    MAIL_WEBHOOK_SECRET: ' top-secret ',
    MAIL_FROM_NAME: '',
    BREVO_API_KEY: 'xkeysib-test',
    BREVO_FROM_EMAIL: 'brevo@meowtap.test',
    RESEND_API_KEY: 're_test',
    SMTP_USER: 'example@gmail.com',
    SMTP_PASS: 'secret',
  });
  assert.equal(webhookSettings.webhook.url, 'https://script.google.com/macros/s/abc/exec');
  assert.equal(webhookSettings.webhook.secret, 'top-secret');
  assert.equal(webhookSettings.webhook.fromName, 'МяуТап');
  assert.equal(mailChannel(webhookSettings), 'HTTPS Webhook');

  const calls = [];
  const mailer = createMailer(webhookSettings, async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    if (body.to === 'bad@example.com') {
      return { ok: true, status: 200, text: async () => '{"error":"quota"}' };
    }
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  });
  await mailer.sendCode({ to: 'person@example.com', code: '123456', purpose: 'register' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, webhookSettings.webhook.url);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'follow');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.secret, 'top-secret');
  assert.equal(sent.to, 'person@example.com');
  assert.equal(sent.subject, 'Код подтверждения МяуТап');
  assert.equal(sent.fromName, 'МяуТап');
  assert.match(sent.text, /123456/);
  assert.match(sent.html, /123456/);

  const plain = createMailer(webhookSettings, async () => ({
    ok: true,
    status: 200,
    text: async () => '{"result":"sent"}',
  }));
  await plain.sendCode({ to: 'person@example.com', code: '222222', purpose: 'login' });

  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    await assert.rejects(
      () => mailer.sendCode({ to: 'bad@example.com', code: '333333', purpose: 'register' }),
      (err) => err.code === 'MAIL_FAILED',
    );
  } finally {
    console.error = original;
  }
  assert.match(logs.join('\n'), /статус 200/);
  assert.match(logs.join('\n'), /quota/);

  const brevoSettings = mailSettings({
    BREVO_API_KEY: 'xkeysib-test',
    BREVO_FROM_NAME: '',
    SMTP_USER: ' fallback@gmail.com ',
    SMTP_PASS: 'secret',
    RESEND_API_KEY: 're_test',
  });
  assert.equal(mailChannel(brevoSettings), 'Brevo API');
  assert.equal(brevoSettings.brevo.fromEmail, 'fallback@gmail.com');
  assert.equal(brevoSettings.brevo.fromName, 'МяуТап');
  const brevoCalls = [];
  const brevo = createMailer(brevoSettings, async (url, init) => {
    brevoCalls.push({ url, init });
    return { ok: true, status: 201, text: async () => '{"messageId":"<brevo>"}' };
  });
  await brevo.sendCode({ to: 'person@example.com', code: '654321', purpose: 'login' });
  assert.equal(brevoCalls.length, 1);
  assert.equal(brevoCalls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(brevoCalls[0].init.headers['api-key'], 'xkeysib-test');
  const brevoBody = JSON.parse(brevoCalls[0].init.body);
  assert.deepEqual(brevoBody.sender, { name: 'МяуТап', email: 'fallback@gmail.com' });
  assert.deepEqual(brevoBody.to, [{ email: 'person@example.com' }]);
  assert.equal(brevoBody.subject, 'Код для входа в МяуТап');
  assert.match(brevoBody.textContent, /654321/);
  assert.match(brevoBody.htmlContent, /654321/);

  const resendOverSmtp = [];
  let smtpBuilt = 0;
  const resend = createMailer({
    apiKey: 're_test',
    from: 'МяуТап <codes@meowtap.test>',
    smtp: { user: 'example@gmail.com', pass: 'secret' },
  }, async (url) => {
    resendOverSmtp.push(url);
    return { ok: true, status: 200, json: async () => ({ id: 'email_https' }), text: async () => '' };
  }, () => {
    smtpBuilt += 1;
    throw new Error('SMTP не должен вызываться, пока задан Resend');
  });
  await resend.sendCode({ to: 'person@example.com', code: '111111', purpose: 'register' });
  assert.deepEqual(resendOverSmtp, ['https://api.resend.com/emails']);
  assert.equal(smtpBuilt, 0);
  assert.equal(mailChannel({ apiKey: 're_test', smtp: { user: 'a@gmail.com', pass: 'secret' } }), 'Resend API');

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      if (req.url === '/exec') {
        res.writeHead(302, { Location: '/done' });
        res.end();
        return;
      }
      let payload = {};
      try { payload = JSON.parse(raw); } catch { payload = {}; }
      const delivered = req.method === 'POST' && payload.secret === 's' && String(payload.text || '').includes('123456');
      res.writeHead(delivered ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(delivered ? { ok: true } : { error: 'missing body', method: req.method }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const redirected = createMailer({
      webhook: { url: `http://127.0.0.1:${port}/exec`, secret: 's', fromName: 'МяуТап' },
      apiKey: 're_should_not_run',
      smtp: { user: 'example@gmail.com', pass: 'secret' },
    });
    await redirected.sendCode({ to: 'person@example.com', code: '123456', purpose: 'register' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('registration checks email and nickname before sending a code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowtap-steps-'));
  const mailer = testMailer();
  const { app } = await createApp({ config: diskConfig(dir, { uploadKey: '' }), mailer });
  const server = await listen(app);
  try {
    await registerAccount(server.base, mailer, {
      nickname: 'Маша',
      email: 'masha@example.com',
    });
    const before = mailer.messages.length;

    const dupEmail = await fetch(`${server.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'masha@example.com',
        nickname: 'Другой',
        password: 'night-cat',
        purpose: 'register',
      }),
    });
    const dupEmailBody = await dupEmail.json();
    assert.equal(dupEmail.status, 409, JSON.stringify(dupEmailBody));
    assert.match(dupEmailBody.error, /почт/);
    assert.equal(mailer.messages.length, before);

    const dupNick = await fetch(`${server.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'new@example.com',
        nickname: 'маша',
        password: 'night-cat',
        purpose: 'register',
      }),
    });
    const dupNickBody = await dupNick.json();
    assert.equal(dupNick.status, 409, JSON.stringify(dupNickBody));
    assert.match(dupNickBody.error, /ник/);
    assert.equal(mailer.messages.length, before);

    const badPassword = await fetch(`${server.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'new@example.com',
        nickname: 'Новый',
        password: 'short',
        purpose: 'register',
      }),
    });
    const badPasswordBody = await badPassword.json();
    assert.equal(badPassword.status, 400, JSON.stringify(badPasswordBody));
    assert.match(badPasswordBody.error, /Пароль/);
    assert.equal(mailer.messages.length, before);

    const asked = await fetch(`${server.base}/api/auth/email-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'new@example.com',
        nickname: 'Новый',
        password: 'night-cat',
        purpose: 'register',
      }),
    });
    const askedBody = await asked.json();
    assert.equal(asked.status, 200, JSON.stringify(askedBody));
    assert.equal(askedBody.ok, true);
    assert.equal(mailer.messages.length, before + 1);
    assert.equal(mailer.messages.at(-1).to, 'new@example.com');
    assert.match(mailer.messages.at(-1).code, /^\d{6}$/);

    const created = await fetch(`${server.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nickname: 'Новый',
        password: 'night-cat',
        email: 'new@example.com',
        code: mailer.messages.at(-1).code,
      }),
    });
    const createdBody = await created.json();
    assert.equal(created.status, 201, JSON.stringify(createdBody));
    assert.equal(createdBody.account.nickname, 'Новый');
    assert.equal(createdBody.account.email, 'new@example.com');
    assert.match(createdBody.token, /^[a-f0-9]{64}$/i);
    const me = await fetch(`${server.base}/api/me`, {
      headers: { authorization: `Bearer ${createdBody.token}` },
    });
    assert.equal(me.status, 200);
  } finally {
    await server.close();
  }
});
