'use strict';

const VIDEO_RE = /\.(mp4|m4v|webm|mov|ogv|ogg)$/i;
const bridge = window.videolenta || browserBridge();

const $ = (id) => document.getElementById(id);
const uploadDialog = $('upload-dialog');
const settingsDialog = $('settings-dialog');
const grabber = $('grabber');
const scroller = $('reel-scroller');

const state = {
  settings: {
    serverUrl: 'https://videolenta-gvatu.onrender.com',
    nickname: '',
    uploadKey: '',
    muted: false,
    deviceId: '',
    version: '1.1.0',
  },
  serverOverride: new URLSearchParams(location.search).get('server'),
  videos: [],
  query: '',
  health: null,
  loading: true,
  error: '',
  highlightId: '',
  file: null,
  thumbBlob: null,
  titleTouched: false,
  previewUrl: '',
  screen: 'reels',
  returnScreen: 'reels',
  feedMode: 'new',
  reelScope: null,
  reelIndex: 0,
  ownProfile: null,
  meAvatarFile: null,
  mePreview: '',
};

let activeXhr = null;
let dragDepth = 0;
let builtReelKey = '';
let scrubbing = false;
const viewedOnce = new Set();

function browserBridge() {
  const key = 'videolenta-settings';
  function read() {
    try { return JSON.parse(localStorage.getItem(key) || '{}'); }
    catch { return {}; }
  }
  function ensure() {
    const saved = read();
    const previous = String(saved.serverUrl || '').trim().replace(/\/+$/, '');
    const serverUrl = !previous || previous.toLowerCase() === 'https://videolenta.onrender.com'
      ? 'https://videolenta-gvatu.onrender.com'
      : previous;
    let dirty = serverUrl !== previous;
    if (!/^[0-9a-f-]{36}$/i.test(saved.deviceId || '')) {
      saved.deviceId = crypto.randomUUID();
      dirty = true;
    }
    if (dirty) {
      saved.serverUrl = serverUrl;
      localStorage.setItem(key, JSON.stringify(saved));
    }
    return {
      serverUrl,
      nickname: saved.nickname || '',
      uploadKey: saved.uploadKey || '',
      muted: Boolean(saved.muted),
      deviceId: saved.deviceId,
      version: '1.1.1',
    };
  }
  return {
    async getSettings() { return ensure(); },
    async setSettings(next) {
      const current = ensure();
      let serverUrl = String(next.serverUrl || current.serverUrl).trim().replace(/\/+$/, '');
      if (serverUrl.toLowerCase() === 'https://videolenta.onrender.com') {
        serverUrl = 'https://videolenta-gvatu.onrender.com';
      }
      if (!/^https?:\/\/\S+$/i.test(serverUrl)) {
        return { ok: false, error: 'Адрес должен начинаться с http:// или https://' };
      }
      const settings = {
        serverUrl,
        nickname: String(next.nickname ?? current.nickname).trim().slice(0, 40),
        uploadKey: String(next.uploadKey ?? current.uploadKey).trim().slice(0, 200),
        muted: typeof next.muted === 'boolean' ? next.muted : current.muted,
        deviceId: current.deviceId,
        version: '1.1.1',
      };
      localStorage.setItem(key, JSON.stringify(settings));
      return { ok: true, settings };
    },
    async copyText(text) {
      await navigator.clipboard.writeText(String(text || ''));
      return true;
    },
  };
}

function serverUrl() {
  return String(state.serverOverride || state.settings.serverUrl || '').replace(/\/+$/, '');
}

function api(path) {
  return serverUrl() + path;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatSize(bytes) {
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let value = Number(bytes) || 0;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = index === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: digits })} ${units[index]}`;
}

function formatCount(value) {
  const n = Number(value) || 0;
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} тыс.`;
  return `${Math.round(n / 1000)} тыс.`;
}

function videosLabel(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'ролик';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'ролика';
  return 'роликов';
}

function viewsLabel(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'просмотр';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'просмотра';
  return 'просмотров';
}

function likesLabel(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'лайк';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'лайка';
  return 'лайков';
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startThat = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diff = Math.round((startToday - startThat) / 86400000);
  const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date);
  if (diff === 0) return `сегодня, ${time}`;
  if (diff === 1) return `вчера, ${time}`;
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}

function hashSeed(text) {
  let seed = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  return seed >>> 0;
}

function shuffle(list, seed) {
  const copy = [...list];
  let value = seed || 1;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    const j = value % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function setBanner(text, kind) {
  const banner = $('banner');
  if (!banner) return;
  banner.hidden = !text;
  banner.textContent = text || '';
  banner.className = `banner ${kind || ''}`.trim();
}

function toast(text) {
  const el = $('toast');
  el.hidden = false;
  el.textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 1800);
}

function setConn(mode) {
  const dot = $('conn-dot');
  dot.className = `dot ${mode || ''}`;
  const titles = { ok: 'Сервер на связи', wait: 'Ждём сервер', down: 'Нет связи' };
  dot.title = titles[mode] || 'Нет связи';
}

function visibleVideos() {
  const query = state.query.trim().toLocaleLowerCase('ru');
  if (!query) return state.videos;
  return state.videos.filter((video) =>
    `${video.title} ${video.nickname}`.toLocaleLowerCase('ru').includes(query));
}

function reelList() {
  const base = state.reelScope || state.videos;
  if (state.feedMode === 'foryou') {
    const seed = hashSeed(`${state.settings.deviceId}|${new Date().toDateString()}`);
    return shuffle(base, seed);
  }
  return base;
}

function findVideo(id) {
  return state.videos.find((video) => video.id === id)
    || (state.reelScope || []).find((video) => video.id === id);
}

function renderNick() {
  const nick = state.settings.nickname.trim();
  const button = $('nick-btn');
  button.textContent = nick ? nick.slice(0, 1).toLocaleUpperCase('ru') : '?';
  button.title = nick ? `Профиль: ${nick}` : 'Мой профиль';
}

function showScreen(name) {
  state.screen = name;
  $('screen-reels').hidden = name !== 'reels';
  $('screen-grid').hidden = name !== 'grid';
  $('screen-profile').hidden = name !== 'profile';
  $('screen-me').hidden = name !== 'me';
  $('nav-reels').classList.toggle('active', name === 'reels');
  $('nav-grid').classList.toggle('active', name === 'grid');
  $('nav-me').classList.toggle('active', name === 'me');
  if (name !== 'reels') pauseAllReels();
  if (name === 'reels') activateReel();
}

function avatarMarkup(video, className) {
  if (video.avatarUrl) {
    return `<img class="${className}" src="${esc(api(video.avatarUrl))}" alt="" />`;
  }
  const letter = (video.nickname || '?').slice(0, 1).toLocaleUpperCase('ru');
  return `<span class="${className} mini">${esc(letter)}</span>`;
}

function renderGrid() {
  const videos = visibleVideos();
  const skeleton = $('skeleton');
  const grid = $('grid');
  const empty = $('empty');
  const offline = $('offline');
  const nomatch = $('nomatch');
  const count = $('count');
  skeleton.hidden = !state.loading;
  if (state.loading) {
    grid.hidden = true;
    empty.hidden = true;
    offline.hidden = true;
    nomatch.hidden = true;
    count.textContent = '';
    return;
  }
  if (state.error && state.videos.length === 0) {
    grid.hidden = true;
    empty.hidden = true;
    nomatch.hidden = true;
    offline.hidden = false;
    $('offline-text').textContent = state.error;
    count.textContent = '';
    return;
  }
  offline.hidden = true;
  if (state.videos.length === 0) {
    grid.hidden = true;
    nomatch.hidden = true;
    empty.hidden = false;
    count.textContent = 'В ленте пока нет роликов';
    return;
  }
  empty.hidden = true;
  if (videos.length === 0) {
    grid.hidden = true;
    nomatch.hidden = false;
    count.textContent = 'Нет совпадений';
    return;
  }
  nomatch.hidden = true;
  grid.hidden = false;
  count.textContent = `${videos.length} ${videosLabel(videos.length)}`;
  grid.innerHTML = videos.map((video) => {
    const thumb = video.hasThumbnail && video.thumbnailUrl
      ? `<img src="${esc(api(video.thumbnailUrl))}" alt="" />`
      : '';
    const fresh = video.id === state.highlightId ? ' fresh' : '';
    return `<article class="card${fresh}" tabindex="0" data-id="${esc(video.id)}" aria-label="Смотреть: ${esc(video.title)}">
      <div class="thumb${thumb ? '' : ' plain'}">${thumb}<span class="play" aria-hidden="true"></span></div>
      <div class="card-body">
        <button class="card-author" type="button" data-profile="${esc(video.profileId || '')}" data-nick="${esc(video.nickname)}">${avatarMarkup(video, 'mini')}<span>${esc(video.nickname)}</span></button>
        <h2>${esc(video.title)}</h2>
        <p class="meta">${esc(formatDate(video.createdAt))} · ${esc(formatSize(video.size))} · ${esc(formatCount(video.likes))} ${likesLabel(video.likes || 0)}</p>
      </div>
    </article>`;
  }).join('');
}

function heartSvg() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2 4 4 0 0 1 7 2c0 4.6-7 9-7 9z"></path></svg>';
}

function slideHtml(video) {
  const letter = (video.nickname || '?').slice(0, 1).toLocaleUpperCase('ru');
  const avatar = video.avatarUrl
    ? `<img class="reel-avatar" src="${esc(api(video.avatarUrl))}" alt="" />`
    : `<span class="reel-avatar letter">${esc(letter)}</span>`;
  return `<article class="reel" data-id="${esc(video.id)}">
    <video class="reel-blur" muted playsinline loop preload="none"></video>
    <div class="reel-stage">
      <div class="reel-frame">
        <video class="reel-video" playsinline loop preload="metadata"></video>
        <div class="reel-play" hidden aria-hidden="true">▶</div>
        <div class="reel-actions">
          <button type="button" data-action="profile" aria-label="Профиль ${esc(video.nickname)}">${avatar}</button>
          <button type="button" data-action="like" class="${video.liked ? 'liked' : ''}" aria-label="Нравится">${heartSvg()}</button>
          <span class="reel-count" data-likes>${esc(formatCount(video.likes))}</span>
          <span class="reel-eye" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"></path><circle cx="12" cy="12" r="2.5"></circle></svg></span>
          <span class="reel-count" data-views aria-label="Просмотры">${esc(formatCount(video.views))}</span>
          <button type="button" data-action="share" aria-label="Скопировать ссылку"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10"></path><path d="M8 8l4-4 4 4"></path><path d="M5 14v5h14v-5"></path></svg></button>
          <button type="button" data-action="mute" aria-label="Звук"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10h4l5-4v12l-5-4H4z"></path><path data-wave d="M16 9a4 4 0 0 1 0 6"></path></svg></button>
        </div>
        <div class="reel-caption">
          <button type="button" class="reel-nick" data-action="profile">@${esc(video.nickname)}</button>
          <p class="reel-title">${esc(video.title)}</p>
          <p class="reel-date">${esc(formatDate(video.createdAt))}</p>
        </div>
        <input class="reel-seek" type="range" min="0" max="1000" value="0" aria-label="Прогресс ролика" />
      </div>
    </div>
  </article>`;
}

function renderReels() {
  const videos = reelList();
  const key = `${state.feedMode}|${state.reelScope ? 'scope' : 'all'}|${videos.map((video) => video.id).join(',')}`;
  $('reel-unscope').hidden = !state.reelScope;
  $('reel-empty').hidden = videos.length > 0;
  scroller.hidden = videos.length === 0;
  if (!videos.length) {
    const title = $('reel-empty').querySelector('h2');
    const text = $('reel-empty').querySelector('p');
    title.textContent = state.waking
      ? 'Сервер просыпается…'
      : (state.error ? 'Нет связи с сервером' : 'Пока пусто');
    text.textContent = state.waking
      ? 'Бесплатный Render после паузы поднимается около минуты. Запрос повторяется сам.'
      : (state.error || 'Загрузите первый ролик — он откроется здесь на весь экран.');
    pauseAllReels();
    return;
  }
  if (state.reelIndex >= videos.length) state.reelIndex = 0;
  if (key !== builtReelKey) {
    builtReelKey = key;
    scroller.innerHTML = videos.map(slideHtml).join('');
    requestAnimationFrame(() => {
      const top = state.reelIndex * scroller.clientHeight;
      scroller.scrollTo({ top, behavior: 'auto' });
      activateReel();
    });
  } else {
    videos.forEach(paintStats);
    if (state.screen === 'reels') activateReel();
  }
}

function paintStats(video) {
  const slide = scroller.querySelector(`[data-id="${CSS.escape(video.id)}"]`);
  if (!slide) return;
  const likes = slide.querySelector('[data-likes]');
  const views = slide.querySelector('[data-views]');
  const button = slide.querySelector('[data-action="like"]');
  if (likes) likes.textContent = formatCount(video.likes);
  if (views) views.textContent = formatCount(video.views);
  if (button) button.classList.toggle('liked', Boolean(video.liked));
}

function pauseAllReels() {
  scroller.querySelectorAll('video').forEach((video) => video.pause());
}

function activateReel() {
  if (state.screen !== 'reels') return;
  const videos = reelList();
  const slides = [...scroller.querySelectorAll('.reel')];
  slides.forEach((slide, index) => {
    const video = videos[index];
    const main = slide.querySelector('.reel-video');
    const blur = slide.querySelector('.reel-blur');
    const near = Math.abs(index - state.reelIndex) <= 1;
    if (!video) return;
    const src = api(video.streamUrl);
    if (near) {
      if (main.getAttribute('src') !== src) {
        main.src = src;
        blur.src = src;
      }
      main.preload = index === state.reelIndex ? 'auto' : 'auto';
    } else if (main.getAttribute('src')) {
      main.removeAttribute('src');
      blur.removeAttribute('src');
      main.load();
      blur.load();
    }
    if (index === state.reelIndex) {
      main.muted = state.settings.muted;
      blur.muted = true;
      main.play().catch(() => {});
      blur.play().catch(() => {});
      slide.querySelector('.reel-play').hidden = !main.paused;
      paintMute(slide);
      registerView(video);
    } else {
      main.pause();
      blur.pause();
    }
  });
}

function paintMute(slide) {
  const wave = slide.querySelector('[data-wave]');
  if (wave) wave.style.opacity = state.settings.muted ? '0.25' : '1';
}

function currentSlide() {
  return scroller.querySelectorAll('.reel')[state.reelIndex] || null;
}

function togglePause(main) {
  const slide = main.closest('.reel');
  const play = slide.querySelector('.reel-play');
  if (main.paused) {
    main.muted = state.settings.muted;
    main.play().catch(() => {});
    play.hidden = true;
  } else {
    main.pause();
    play.hidden = false;
  }
}

function burst(slide) {
  const heart = document.createElement('div');
  heart.className = 'heart-burst';
  heart.textContent = '♥';
  slide.querySelector('.reel-frame').appendChild(heart);
  heart.addEventListener('animationend', () => heart.remove());
}

async function postJson(path, body) {
  const response = await fetch(api(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Не удалось выполнить запрос');
  return data;
}

async function setLike(video, liked) {
  const action = liked ? 'like' : 'unlike';
  const data = await postJson(`/api/videos/${video.id}/${action}`, { deviceId: state.settings.deviceId });
  video.liked = data.liked;
  video.likes = data.likes;
  const mirror = state.videos.find((item) => item.id === video.id);
  if (mirror && mirror !== video) {
    mirror.liked = data.liked;
    mirror.likes = data.likes;
  }
  paintStats(video);
  if (state.screen === 'grid') renderGrid();
}

async function registerView(video) {
  if (!video || viewedOnce.has(video.id)) return;
  viewedOnce.add(video.id);
  try {
    const data = await postJson(`/api/videos/${video.id}/view`, { deviceId: state.settings.deviceId });
    video.views = data.views;
    const mirror = state.videos.find((item) => item.id === video.id);
    if (mirror && mirror !== video) mirror.views = data.views;
    paintStats(video);
  } catch {
    viewedOnce.delete(video.id);
  }
}

async function copyShare(video) {
  const link = `${serverUrl()}/api/videos/${video.id}`;
  try {
    await bridge.copyText(link);
    toast('Ссылка скопирована');
  } catch {
    toast('Не удалось скопировать ссылку');
  }
}

function openReels(list, id) {
  state.reelScope = list;
  state.reelIndex = Math.max(0, list.findIndex((video) => video.id === id));
  builtReelKey = '';
  showScreen('reels');
  renderReels();
}

function openFullFeed() {
  state.reelScope = null;
  state.reelIndex = 0;
  builtReelKey = '';
  showScreen('reels');
  renderReels();
}

async function openProfile({ profileId, nickname }) {
  state.returnScreen = state.screen === 'profile' ? state.returnScreen : state.screen;
  let profile = null;
  let videos = [];
  try {
    if (profileId) {
      profile = (await fetchJson(api(`/api/profiles/${profileId}`))).profile;
      videos = (await fetchJson(api(`/api/profiles/${profileId}/videos?deviceId=${encodeURIComponent(state.settings.deviceId)}`))).videos;
    } else if (nickname) {
      const lookup = await fetchJson(api(`/api/profiles/lookup?nickname=${encodeURIComponent(nickname)}`));
      profile = lookup.profile;
      videos = (await fetchJson(api(`/api/profiles/${profile.id}/videos?deviceId=${encodeURIComponent(state.settings.deviceId)}`))).videos;
    }
  } catch (error) {
    videos = state.videos.filter((video) => video.nickname === nickname);
    profile = {
      nickname: nickname || 'Без ника',
      bio: '',
      videoCount: videos.length,
      likeCount: videos.reduce((sum, video) => sum + (video.likes || 0), 0),
      avatarUrl: videos.find((video) => video.avatarUrl)?.avatarUrl || null,
    };
    if (!videos.length) {
      toast(error.message || 'Профиль не найден');
      return;
    }
  }
  const letter = (profile.nickname || '?').slice(0, 1).toLocaleUpperCase('ru');
  const avatar = profile.avatarUrl
    ? `<img src="${esc(api(profile.avatarUrl))}" alt="" />`
    : `<span class="avatar-letter big">${esc(letter)}</span>`;
  $('profile-card').innerHTML = `${avatar}<div><h2>${esc(profile.nickname)}</h2><p>${esc(profile.bio || 'Без описания')}</p><p>${profile.videoCount} ${videosLabel(profile.videoCount)} · ${profile.likeCount} ${likesLabel(profile.likeCount)}</p></div>`;
  $('profile-grid').innerHTML = videos.map((video) => {
    const thumb = video.hasThumbnail && video.thumbnailUrl
      ? `<img src="${esc(api(video.thumbnailUrl))}" alt="" />`
      : '';
    return `<article class="card" tabindex="0" data-id="${esc(video.id)}"><div class="thumb${thumb ? '' : ' plain'}">${thumb}<span class="play"></span></div><div class="card-body"><h2>${esc(video.title)}</h2><p class="meta">${esc(formatCount(video.likes))} ${likesLabel(video.likes || 0)} · ${esc(formatCount(video.views))} ${viewsLabel(video.views || 0)}</p></div></article>`;
  }).join('');
  $('profile-grid').dataset.scope = JSON.stringify(videos.map((video) => video.id));
  showScreen('profile');
}

function fillMe() {
  const profile = state.ownProfile;
  $('me-nick').value = profile?.nickname || state.settings.nickname || '';
  $('me-bio').value = profile?.bio || '';
  const img = $('me-avatar');
  const letter = $('me-letter');
  const nick = $('me-nick').value || '?';
  letter.textContent = nick.slice(0, 1).toLocaleUpperCase('ru');
  if (profile?.avatarUrl && !state.mePreview) {
    img.hidden = false;
    img.src = api(profile.avatarUrl);
    letter.hidden = true;
  } else if (state.mePreview) {
    img.hidden = false;
    img.src = state.mePreview;
    letter.hidden = true;
  } else {
    img.hidden = true;
    letter.hidden = false;
  }
  $('me-stats').textContent = profile
    ? `${profile.videoCount} ${videosLabel(profile.videoCount)} · ${profile.likeCount} ${likesLabel(profile.likeCount)}`
    : 'Профиль появится на сервере после сохранения.';
}

async function refreshOwnProfile() {
  if (!state.settings.deviceId) return;
  try {
    const data = await fetchJson(api(`/api/profiles/${state.settings.deviceId}`));
    state.ownProfile = data.profile;
    if (data.profile.nickname) state.settings.nickname = data.profile.nickname;
    renderNick();
  } catch {
    state.ownProfile = null;
  }
  if (state.screen === 'me') fillMe();
}

async function saveMe(event) {
  event.preventDefault();
  const error = $('me-error');
  error.hidden = true;
  const form = new FormData();
  form.append('nickname', $('me-nick').value.trim());
  form.append('bio', $('me-bio').value.trim());
  if (state.meAvatarFile) form.append('avatar', state.meAvatarFile, state.meAvatarFile.name);
  try {
    const response = await fetch(api(`/api/profiles/${state.settings.deviceId}`), { method: 'PUT', body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Не удалось сохранить профиль');
    state.ownProfile = data.profile;
    state.settings.nickname = data.profile.nickname;
    state.meAvatarFile = null;
    await bridge.setSettings(state.settings);
    renderNick();
    fillMe();
    toast('Профиль сохранён');
    await loadVideos();
  } catch (err) {
    error.hidden = false;
    error.textContent = err.message;
  }
}

function setWaking(on) {
  state.waking = on;
  const bar = $('waking');
  if (bar) bar.hidden = !on;
  if (on) setConn('wait');
  const empty = $('reel-empty');
  if (!empty || state.videos.length) return;
  empty.hidden = false;
  empty.querySelector('h2').textContent = on
    ? 'Сервер просыпается…'
    : (state.error ? 'Нет связи с сервером' : 'Пока пусто');
  empty.querySelector('p').textContent = on
    ? 'Бесплатный Render после паузы поднимается около минуты. Запрос повторяется сам.'
    : (state.error || 'Загрузите первый ролик — он откроется здесь на весь экран.');
}

async function fetchJson(url) {
  const attempts = 6;
  const timeoutMs = 60000;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const slow = setTimeout(() => setWaking(true), attempt === 1 ? 1200 : 0);
    if (attempt > 1) setWaking(true);
    try {
      const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      const text = await response.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      const waking = response.status === 502 || response.status === 503 || response.status === 504
        || (body == null && response.status >= 500);
      if (waking) {
        const error = new Error('Сервер просыпается…');
        error.wake = true;
        throw error;
      }
      if (!response.ok) throw new Error(body?.error || `Сервер ответил ${response.status}`);
      if (!body) throw new Error('Сервер прислал непонятный ответ');
      setWaking(false);
      return body;
    } catch (error) {
      lastError = error;
      const retry = error.wake || error.name === 'AbortError' || error instanceof TypeError;
      if (!retry || attempt === attempts) {
        setWaking(false);
        if (error.name === 'AbortError' || error.wake) {
          throw new Error('Сервер так и не проснулся. Проверьте адрес и нажмите «Обновить».');
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    } finally {
      clearTimeout(timer);
      clearTimeout(slow);
    }
  }
  setWaking(false);
  throw lastError || new Error('Сервер так и не проснулся. Проверьте адрес и нажмите «Обновить».');
}

async function loadVideos() {
  state.loading = state.videos.length === 0;
  state.error = '';
  setBanner('');
  renderGrid();
  const base = serverUrl();
  if (!base) {
    state.loading = false;
    state.error = 'Укажите адрес сервера в настройках.';
    setConn('down');
    renderGrid();
    renderReels();
    return;
  }
  try {
    const health = await fetchJson(api('/health'));
    state.health = health;
    setConn('ok');
    const data = await fetchJson(api(`/api/videos?deviceId=${encodeURIComponent(state.settings.deviceId)}`));
    state.videos = Array.isArray(data.videos) ? data.videos : [];
    state.error = '';
    if (state.highlightId) {
      const index = state.videos.findIndex((video) => video.id === state.highlightId);
      if (index >= 0 && !state.reelScope) state.reelIndex = index;
    }
    if (health.configured === false) setBanner('Сервер запущен, но хранилище ещё не настроено.', 'bad');
    else if (health.uploadKeyRequired && !state.settings.uploadKey) setBanner('Этот сервер просит ключ загрузки. Вставьте его в настройках.', 'info');
    else setBanner('');
    await refreshOwnProfile();
  } catch (error) {
    state.error = error.message || 'Не удалось связаться с сервером. Проверьте адрес и нажмите «Обновить».';
    setConn('down');
    setBanner('');
  } finally {
    state.loading = false;
    builtReelKey = '';
    renderGrid();
    renderReels();
  }
}

function isVideoFile(file) {
  return Boolean(file) && VIDEO_RE.test(file.name || '');
}

function resetUploadForm() {
  state.file = null;
  state.thumbBlob = null;
  state.titleTouched = false;
  $('upload-form').reset();
  $('nickname').value = state.settings.nickname || '';
  $('pick-label').textContent = 'Выберите файл или перетащите его в окно';
  $('upload-error').hidden = true;
  $('progress-wrap').hidden = true;
  $('progress').value = 0;
  $('publish').disabled = false;
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = '';
  $('preview').hidden = true;
  $('preview').removeAttribute('src');
}

function openUpload(file) {
  if (!uploadDialog.open) {
    resetUploadForm();
    uploadDialog.showModal();
  }
  if (file) chooseFile(file);
}

function chooseFile(file) {
  if (!isVideoFile(file)) {
    const error = $('upload-error');
    error.hidden = false;
    error.textContent = 'Нужен файл MP4, WebM, MOV или OGV.';
    return;
  }
  state.file = file;
  state.thumbBlob = null;
  if (!state.titleTouched) $('title').value = file.name.replace(/\.[^.]+$/, '');
  $('pick-label').textContent = `${file.name} · ${formatSize(file.size)}`;
  $('upload-error').hidden = true;
  captureThumbnail(file).then((blob) => {
    if (state.file !== file || !blob) return;
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = URL.createObjectURL(blob);
    state.thumbBlob = blob;
    const preview = $('preview');
    preview.src = state.previewUrl;
    preview.hidden = false;
  });
}

function captureThumbnail(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = (blob) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      grabber.removeAttribute('src');
      grabber.load();
      resolve(blob);
    };
    const timer = setTimeout(() => finish(null), 5000);
    const draw = () => {
      const width = grabber.videoWidth;
      const height = grabber.videoHeight;
      if (!width || !height) {
        finish(null);
        return;
      }
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 960 / width);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      canvas.getContext('2d').drawImage(grabber, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => finish(blob), 'image/jpeg', 0.86);
    };
    grabber.onerror = () => finish(null);
    grabber.onloadeddata = () => {
      const duration = grabber.duration;
      const target = Number.isFinite(duration) && duration > 0 ? Math.min(1, duration * 0.15) : 0;
      if (target > 0.05) grabber.currentTime = target;
      else draw();
    };
    grabber.onseeked = draw;
    grabber.src = url;
  });
}

function uploadCurrent(event) {
  event.preventDefault();
  const file = state.file;
  const title = $('title').value.trim();
  const nickname = $('nickname').value.trim();
  const error = $('upload-error');
  error.hidden = true;
  if (!file) {
    error.hidden = false;
    error.textContent = 'Сначала выберите видео.';
    return;
  }
  if (!title || !nickname) {
    error.hidden = false;
    error.textContent = 'Нужны название и ник.';
    return;
  }
  const limit = state.health?.maxUploadMb;
  if (limit && file.size > limit * 1024 * 1024) {
    error.hidden = false;
    error.textContent = `Файл больше лимита сервера (${limit} МБ).`;
    return;
  }
  const xhr = new XMLHttpRequest();
  activeXhr = xhr;
  $('publish').disabled = true;
  $('progress-wrap').hidden = false;
  const started = Date.now();
  const thumbBlob = state.thumbBlob || null;
  xhr.open('POST', api('/api/videos'));
  if (state.settings.uploadKey) xhr.setRequestHeader('X-Upload-Key', state.settings.uploadKey);
  xhr.upload.onprogress = (progress) => {
    if (!progress.lengthComputable) return;
    const ratio = progress.total ? progress.loaded / progress.total : 0;
    $('progress').value = Math.round(ratio * 100);
    const seconds = (Date.now() - started) / 1000;
    const speed = seconds > 0.4 ? progress.loaded / seconds : 0;
    const speedText = speed ? ` · ${formatSize(speed)}/с` : '';
    $('progress-text').textContent = `${Math.round(ratio * 100)}% · ${formatSize(progress.loaded)} из ${formatSize(progress.total)}${speedText}`;
  };
  xhr.upload.onload = () => {
    $('progress').value = 100;
    $('progress-text').textContent = 'Сохраняем на сервере…';
  };
  xhr.onload = async () => {
    if (activeXhr !== xhr) return;
    activeXhr = null;
    let body = null;
    try { body = JSON.parse(xhr.responseText); } catch { body = null; }
    if (xhr.status >= 200 && xhr.status < 300 && body?.video) {
      state.settings.nickname = nickname;
      await bridge.setSettings(state.settings);
      state.highlightId = body.video.id;
      state.reelScope = null;
      state.feedMode = 'new';
      $('mode-new').classList.add('active');
      $('mode-foryou').classList.remove('active');
      uploadDialog.close();
      showScreen('reels');
      await loadVideos();
      return;
    }
    $('publish').disabled = false;
    error.hidden = false;
    error.textContent = body?.error || `Сервер ответил ${xhr.status}`;
  };
  xhr.onerror = () => {
    if (activeXhr !== xhr) return;
    activeXhr = null;
    $('publish').disabled = false;
    error.hidden = false;
    error.textContent = 'Не удалось связаться с сервером.';
  };
  xhr.onabort = () => {
    if (activeXhr === xhr) activeXhr = null;
    $('publish').disabled = false;
    error.hidden = false;
    error.textContent = 'Загрузка отменена.';
  };
  const form = new FormData();
  form.append('title', title);
  form.append('nickname', nickname);
  form.append('profileId', state.settings.deviceId);
  if (state.settings.uploadKey) form.append('uploadKey', state.settings.uploadKey);
  if (thumbBlob) form.append('thumbnail', thumbBlob, 'preview.jpg');
  form.append('video', file, file.name);
  xhr.send(form);
}

function fillSettingsForm() {
  $('server-url').value = state.settings.serverUrl || '';
  $('settings-key').value = state.settings.uploadKey || '';
  const hint = $('key-hint');
  if (state.health?.uploadKeyRequired) hint.textContent = 'Сервер ждёт ключ. На Render он лежит в Environment → UPLOAD_KEY.';
  else if (state.health) hint.textContent = 'На этом сервере ключ не требуется. Поле можно оставить пустым.';
  else hint.textContent = 'Можно оставить пустым. Ключ нужен только если на сервере задана переменная UPLOAD_KEY.';
  $('settings-msg').hidden = true;
}

function openSettings() {
  fillSettingsForm();
  settingsDialog.showModal();
}

async function saveSettings(event) {
  event.preventDefault();
  const result = await bridge.setSettings({
    serverUrl: $('server-url').value,
    nickname: state.settings.nickname,
    uploadKey: $('settings-key').value,
    muted: state.settings.muted,
  });
  const message = $('settings-msg');
  message.hidden = false;
  if (!result.ok) {
    message.className = 'form-error';
    message.textContent = result.error || 'Не удалось сохранить';
    return;
  }
  state.settings = result.settings;
  state.serverOverride = null;
  message.className = 'form-msg';
  message.textContent = 'Сохранено';
  renderNick();
  settingsDialog.close();
  await loadVideos();
}

async function checkConnection() {
  const url = $('server-url').value.trim().replace(/\/+$/, '');
  const message = $('settings-msg');
  message.hidden = false;
  if (!/^https?:\/\/\S+$/i.test(url)) {
    message.className = 'form-error';
    message.textContent = 'Адрес должен начинаться с http:// или https://';
    return;
  }
  message.className = 'form-msg';
  message.textContent = 'Проверяем…';
  try {
    const health = await fetchJson(`${url}/health`);
    state.health = health;
    const key = health.uploadKeyRequired ? ' Ключ загрузки нужен.' : ' Ключ загрузки не нужен.';
    message.textContent = `Связь есть. Хранилище: ${health.storage === 's3' ? 'S3' : 'диск'}.${key}`;
    setConn('ok');
  } catch (error) {
    message.className = 'form-error';
    message.textContent = error.message || 'Нет связи';
  }
}

async function toggleMuted() {
  state.settings.muted = !state.settings.muted;
  await bridge.setSettings(state.settings);
  const slide = currentSlide();
  if (!slide) return;
  const main = slide.querySelector('.reel-video');
  main.muted = state.settings.muted;
  paintMute(slide);
  if (!state.settings.muted && main.paused) main.play().catch(() => {});
}

function onReelClick(event) {
  const action = event.target.closest('[data-action]');
  const slide = event.target.closest('.reel');
  if (!slide) return;
  const video = findVideo(slide.dataset.id);
  if (!video) return;
  if (action) {
    event.stopPropagation();
    if (action.dataset.action === 'like') {
      setLike(video, !video.liked).catch((error) => toast(error.message));
      if (!video.liked) burst(slide);
    } else if (action.dataset.action === 'profile') {
      openProfile({ profileId: video.profileId, nickname: video.nickname });
    } else if (action.dataset.action === 'share') {
      copyShare(video);
    } else if (action.dataset.action === 'mute') {
      toggleMuted();
    }
    return;
  }
  if (event.target.classList.contains('reel-seek')) return;
  const main = slide.querySelector('.reel-video');
  if (event.target !== main) return;
  const now = Date.now();
  if (now - (main._lastClick || 0) < 280) {
    main._lastClick = 0;
    clearTimeout(main._clickTimer);
    burst(slide);
    if (!video.liked) setLike(video, true).catch((error) => toast(error.message));
    return;
  }
  main._lastClick = now;
  main._clickTimer = setTimeout(() => {
    if (main._lastClick === now) togglePause(main);
  }, 280);
}

function onReelInput(event) {
  if (!event.target.classList.contains('reel-seek')) return;
  const main = event.target.closest('.reel').querySelector('.reel-video');
  scrubbing = true;
  if (main.duration) main.currentTime = (Number(event.target.value) / 1000) * main.duration;
}

function wireDialog(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.querySelectorAll('[data-close]').forEach((button) => {
    button.addEventListener('click', () => dialog.close());
  });
}

function hasFiles(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}

function stepReel(direction) {
  const videos = reelList();
  if (!videos.length || state.screen !== 'reels') return;
  const next = Math.min(videos.length - 1, Math.max(0, state.reelIndex + direction));
  scroller.scrollTo({ top: next * scroller.clientHeight, behavior: 'smooth' });
}

function wire() {
  $('nav-reels').addEventListener('click', () => openFullFeed());
  $('nav-grid').addEventListener('click', () => showScreen('grid'));
  $('nav-upload').addEventListener('click', () => openUpload());
  $('nav-me').addEventListener('click', () => {
    fillMe();
    showScreen('me');
  });
  $('nav-settings').addEventListener('click', openSettings);
  $('nick-btn').addEventListener('click', () => {
    fillMe();
    showScreen('me');
  });
  $('refresh').addEventListener('click', () => loadVideos());
  $('retry').addEventListener('click', () => loadVideos());
  $('offline-settings').addEventListener('click', openSettings);
  $('empty-upload').addEventListener('click', () => openUpload());
  $('reel-upload').addEventListener('click', () => openUpload());
  $('reel-unscope').addEventListener('click', () => openFullFeed());
  $('mode-new').addEventListener('click', () => {
    state.feedMode = 'new';
    $('mode-new').classList.add('active');
    $('mode-foryou').classList.remove('active');
    state.reelIndex = 0;
    builtReelKey = '';
    renderReels();
  });
  $('mode-foryou').addEventListener('click', () => {
    state.feedMode = 'foryou';
    $('mode-foryou').classList.add('active');
    $('mode-new').classList.remove('active');
    state.reelIndex = 0;
    builtReelKey = '';
    renderReels();
  });
  $('search').addEventListener('input', (event) => {
    state.query = event.target.value;
    renderGrid();
  });
  $('grid').addEventListener('click', (event) => {
    const author = event.target.closest('.card-author');
    if (author) {
      openProfile({ profileId: author.dataset.profile, nickname: author.dataset.nick });
      return;
    }
    const card = event.target.closest('.card');
    if (card) openReels(visibleVideos(), card.dataset.id);
  });
  $('profile-back').addEventListener('click', () => showScreen(state.returnScreen || 'reels'));
  $('profile-grid').addEventListener('click', (event) => {
    const card = event.target.closest('.card');
    if (!card) return;
    const ids = JSON.parse($('profile-grid').dataset.scope || '[]');
    const list = ids.map((id) => findVideo(id)).filter(Boolean);
    openReels(list.length ? list : state.videos, card.dataset.id);
  });
  scroller.addEventListener('click', onReelClick);
  scroller.addEventListener('input', onReelInput);
  scroller.addEventListener('change', (event) => {
    if (event.target.classList.contains('reel-seek')) scrubbing = false;
  });
  scroller.addEventListener('scroll', () => {
    clearTimeout(scroller._timer);
    scroller._timer = setTimeout(() => {
      const height = scroller.clientHeight || 1;
      const index = Math.round(scroller.scrollTop / height);
      const videos = reelList();
      if (index !== state.reelIndex && index >= 0 && index < videos.length) {
        state.reelIndex = index;
        activateReel();
      }
    }, 70);
  });
  scroller.addEventListener('timeupdate', (event) => {
    const main = event.target;
    if (!main.classList?.contains('reel-video') || scrubbing) return;
    const slide = main.closest('.reel');
    if (slide !== currentSlide() || !main.duration) return;
    slide.querySelector('.reel-seek').value = String(Math.round((main.currentTime / main.duration) * 1000));
  }, true);
  window.addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (event.key === 'Escape') document.activeElement.blur();
      return;
    }
    if (event.key === '/' && state.screen === 'grid') {
      event.preventDefault();
      $('search').focus();
    }
    if (state.screen === 'reels' && (event.key === 'ArrowDown' || event.key === 'PageDown')) {
      event.preventDefault();
      stepReel(1);
    }
    if (state.screen === 'reels' && (event.key === 'ArrowUp' || event.key === 'PageUp')) {
      event.preventDefault();
      stepReel(-1);
    }
  });
  $('file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) chooseFile(file);
  });
  $('title').addEventListener('input', () => { state.titleTouched = true; });
  $('upload-form').addEventListener('submit', uploadCurrent);
  $('settings-form').addEventListener('submit', saveSettings);
  $('check-btn').addEventListener('click', checkConnection);
  $('toggle-key').addEventListener('click', () => {
    const input = $('settings-key');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('toggle-key').textContent = show ? 'Скрыть' : 'Показать';
  });
  $('me-form').addEventListener('submit', saveMe);
  $('me-file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    state.meAvatarFile = file;
    if (state.mePreview) URL.revokeObjectURL(state.mePreview);
    state.mePreview = URL.createObjectURL(file);
    fillMe();
  });
  $('me-nick').addEventListener('input', () => {
    $('me-letter').textContent = ($('me-nick').value || '?').slice(0, 1).toLocaleUpperCase('ru');
  });
  wireDialog(uploadDialog);
  wireDialog(settingsDialog);
  uploadDialog.addEventListener('close', () => {
    if (activeXhr) {
      const xhr = activeXhr;
      activeXhr = null;
      xhr.abort();
    }
  });
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    dragDepth += 1;
    if (!uploadDialog.open) $('drop').hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('drop').hidden = true;
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    $('drop').hidden = true;
    const file = [...event.dataTransfer.files].find(isVideoFile);
    if (!file) {
      toast('Нужен файл MP4, WebM, MOV или OGV.');
      return;
    }
    openUpload(file);
  });
}

async function init() {
  state.settings = await bridge.getSettings();
  $('version').textContent = `Версия ${state.settings.version}`;
  renderNick();
  wire();
  showScreen('reels');
  await loadVideos();
}

init();
