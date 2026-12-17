import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cleanText } from './util.js';
import { nickKey } from './meta.js';
import { safeHttpsUrl } from './google.js';

const ACCOUNTS_KEY = 'meta/accounts.json';
const SESSIONS_KEY = 'meta/sessions.json';
const COMMENTS_KEY = 'meta/comments.json';
const SHARES_KEY = 'meta/shares.json';
const FOLLOWS_KEY = 'meta/follows.json';

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const NICK_RE = /^[\p{L}\p{N}._ -]{2,40}$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function createMutex() {
  let tail = Promise.resolve();
  return function run(fn) {
    const result = tail.then(fn, fn);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return '';
  return email;
}

export function normalizePreferences(value) {
  const source = value && typeof value === 'object' ? value : {};
  const volume = Number(source.volume);
  return {
    autoplay: source.autoplay !== false,
    startMuted: Boolean(source.startMuted),
    loop: source.loop !== false,
    volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
  };
}

function publicAccount(account) {
  const premium = account.plan === 'premium';
  return {
    id: account.id,
    nickname: account.nickname,
    plan: premium ? 'premium' : 'free',
    premium,
    email: account.email || '',
    displayName: account.displayName || account.nickname,
    picture: safeHttpsUrl(account.picture || ''),
    google: Boolean(account.googleSub),
    preferences: normalizePreferences(account.preferences),
    createdAt: account.createdAt,
  };
}

export function validateNick(value) {
  const nick = cleanText(value, 40);
  if (!NICK_RE.test(nick) || !/[\p{L}\p{N}]/u.test(nick)) {
    return { error: 'Ник: 2–40 букв, цифр, точек или пробелов' };
  }
  return { nickname: nick };
}

export function nickFromIdentity({ name, email, sub }) {
  const tryOne = (value) => {
    const nick = validateNick(value);
    return nick.nickname || '';
  };
  const direct = tryOne(name);
  if (direct) return direct;
  const local = String(email || '').split('@')[0];
  const fromEmail = tryOne(local);
  if (fromEmail) return fromEmail;
  const compact = String(name || local || '')
    .replace(/[^\p{L}\p{N}._ -]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleaned = tryOne(compact);
  if (cleaned) return cleaned;
  const tail = String(sub || '').replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase();
  return tryOne(`cat${tail || 'meow'}`) || 'catmeow';
}

export function createSocial(storage, meta) {
  const lock = createMutex();

  async function readList(key, field) {
    const { value, etag } = await storage.readJson(key);
    const root = value && typeof value === 'object' ? value : {};
    const list = Array.isArray(root[field]) ? root[field] : [];
    return { list, etag };
  }

  async function writeList(key, field, mutator) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const { list, etag } = await readList(key, field);
      const draft = list.slice();
      const result = await mutator(draft);
      if (result?.abort) return result.value;
      try {
        await storage.writeJson(key, { version: 1, [field]: result.list }, etag);
        return result.value;
      } catch (err) {
        if (err.code !== 'PRECONDITION' || attempt === 5) throw err;
      }
    }
    return null;
  }

  async function accounts() {
    const { list } = await readList(ACCOUNTS_KEY, 'accounts');
    return list;
  }

  async function accountById(id) {
    const list = await accounts();
    return list.find((account) => account.id === id) || null;
  }

  async function accountByNick(nickname) {
    const key = nickKey(nickname);
    const list = await accounts();
    return list.find((account) => nickKey(account.nickname) === key) || null;
  }

  async function issueSession(accountId) {
    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + SESSION_MS).toISOString();
    await writeList(SESSIONS_KEY, 'sessions', (list) => {
      const now = Date.now();
      const live = list.filter((session) => Date.parse(session.expiresAt) > now && session.accountId !== accountId);
      const own = list.filter((session) => session.accountId === accountId && Date.parse(session.expiresAt) > now);
      return {
        list: [...live, ...own.slice(-4), { tokenHash, accountId, expiresAt }],
        value: token,
      };
    });
    return token;
  }

  async function accountFromToken(token) {
    if (!/^[a-f0-9]{64}$/i.test(token || '')) return null;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const { list } = await readList(SESSIONS_KEY, 'sessions');
    const session = list.find((item) => item.tokenHash === tokenHash);
    if (!session || Date.parse(session.expiresAt) <= Date.now()) return null;
    const account = await accountById(session.accountId);
    return account ? publicAccount(account) : null;
  }

  function bearer(req) {
    const header = String(req.get('authorization') || '');
    const match = /^Bearer\s+([A-Fa-f0-9]{64})$/.exec(header.trim());
    return match ? match[1] : '';
  }

  async function nicknameTaken(nickname, exceptId) {
    const account = await accountByNick(nickname);
    if (account && account.id !== exceptId) return true;
    const profile = await meta.profileByNickname(nickname);
    return Boolean(profile && profile.id !== exceptId);
  }

  async function uniqueNickname(base, exceptId) {
    let nick = base;
    for (let n = 2; n < 80; n += 1) {
      if (!(await nicknameTaken(nick, exceptId))) return nick;
      const suffix = ` ${n}`;
      nick = `${base.slice(0, Math.max(2, 40 - suffix.length))}${suffix}`.trim();
    }
    return `${base.slice(0, 20)} ${randomBytes(2).toString('hex')}`;
  }

  return {
    accountById: async (id) => {
      const account = await accountById(id);
      return account ? publicAccount(account) : null;
    },

    accountFromRequest(req) {
      return accountFromToken(bearer(req));
    },

    async nickTaken(nickname) {
      return nicknameTaken(nickname, '');
    },

    async loginWithGoogle({ sub, email, name, picture }) {
      const googleSub = String(sub || '').trim();
      if (!googleSub || googleSub.length > 255) throw fail('BAD_INPUT', 'Google не прислал идентификатор аккаунта.');
      const cleanEmail = normalizeEmail(email);
      const displayName = cleanText(name, 60);
      const photo = safeHttpsUrl(picture);
      return lock(async () => {
        const people = await accounts();
        let existing = people.find((account) => account.googleSub === googleSub) || null;
        if (!existing && cleanEmail) {
          const byEmail = people.find((account) => account.email === cleanEmail) || null;
          if (byEmail && (!byEmail.googleSub || byEmail.googleSub === googleSub)) existing = byEmail;
        }
        if (existing) {
          const saved = await writeList(ACCOUNTS_KEY, 'accounts', (list) => {
            const account = list.find((item) => item.id === existing.id);
            if (!account) return { abort: true, value: null };
            account.googleSub = googleSub;
            if (cleanEmail) account.email = cleanEmail;
            if (displayName) account.displayName = displayName;
            if (photo) account.picture = photo;
            account.preferences = normalizePreferences(account.preferences);
            return { list, value: account };
          });
          const profile = await meta.getProfile(saved.id);
          if (profile) {
            await meta.upsertProfile({
              id: saved.id,
              nickname: profile.nickname,
              displayName: profile.displayName || saved.displayName || profile.nickname,
              bio: profile.bio || '',
              avatarExt: profile.avatarExt,
              pictureUrl: profile.avatarExt ? (profile.pictureUrl || photo) : (photo || profile.pictureUrl || ''),
              banner: profile.banner || '#ff5a36',
            });
          } else {
            await meta.upsertProfile({
              id: saved.id,
              nickname: saved.nickname,
              displayName: saved.displayName || saved.nickname,
              bio: '',
              avatarExt: null,
              pictureUrl: photo,
              banner: '#ff5a36',
            });
          }
          const token = await issueSession(saved.id);
          return { token, account: publicAccount(saved), created: false };
        }

        const baseNick = nickFromIdentity({ name: displayName, email: cleanEmail, sub: googleSub });
        const nickname = await uniqueNickname(baseNick, '');
        const id = randomUUID();
        const account = {
          id,
          nickname,
          email: cleanEmail,
          googleSub,
          displayName: displayName || nickname,
          picture: photo,
          plan: 'free',
          preferences: normalizePreferences({}),
          createdAt: new Date().toISOString(),
        };
        await writeList(ACCOUNTS_KEY, 'accounts', (list) => {
          if (list.some((item) => item.googleSub === googleSub)) {
            throw fail('AUTH', 'Этот аккаунт Google уже входит. Попробуйте ещё раз.');
          }
          if (list.some((item) => nickKey(item.nickname) === nickKey(nickname))) {
            throw fail('NICK_TAKEN', 'Этот ник уже занят');
          }
          list.push(account);
          return { list, value: account };
        });
        try {
          await meta.upsertProfile({
            id,
            nickname,
            displayName: account.displayName,
            bio: '',
            avatarExt: null,
            pictureUrl: photo,
            banner: '#ff5a36',
          });
        } catch (err) {
          await writeList(ACCOUNTS_KEY, 'accounts', (list) => ({
            list: list.filter((item) => item.id !== id),
            value: null,
          }));
          throw err;
        }
        const token = await issueSession(id);
        return { token, account: publicAccount(account), created: true };
      });
    },

    logout(token) {
      if (!/^[a-f0-9]{64}$/i.test(token || '')) return Promise.resolve();
      const tokenHash = createHash('sha256').update(token).digest('hex');
      return lock(() => writeList(SESSIONS_KEY, 'sessions', (list) => ({
        list: list.filter((session) => session.tokenHash !== tokenHash),
        value: true,
      })));
    },

    setPlan(accountId, plan) {
      const nextPlan = plan === 'premium' ? 'premium' : 'free';
      return lock(() => writeList(ACCOUNTS_KEY, 'accounts', (list) => {
        const account = list.find((item) => item.id === accountId);
        if (!account) return { abort: true, value: null };
        account.plan = nextPlan;
        return { list, value: publicAccount(account) };
      }));
    },

    setPreferences(accountId, prefs) {
      return lock(() => writeList(ACCOUNTS_KEY, 'accounts', (list) => {
        const account = list.find((item) => item.id === accountId);
        if (!account) return { abort: true, value: null };
        const prev = normalizePreferences(account.preferences);
        const next = { ...prev };
        if (prefs && Object.prototype.hasOwnProperty.call(prefs, 'autoplay')) next.autoplay = Boolean(prefs.autoplay);
        if (prefs && Object.prototype.hasOwnProperty.call(prefs, 'startMuted')) next.startMuted = Boolean(prefs.startMuted);
        if (prefs && Object.prototype.hasOwnProperty.call(prefs, 'loop')) next.loop = prefs.loop !== false;
        if (prefs && Object.prototype.hasOwnProperty.call(prefs, 'volume')) {
          const volume = Number(prefs.volume);
          if (!Number.isFinite(volume)) throw fail('BAD_INPUT', 'Громкость должна быть от 0 до 1');
          next.volume = Math.min(1, Math.max(0, volume));
        }
        account.preferences = normalizePreferences(next);
        return { list, value: publicAccount(account) };
      }));
    },

    nickTakenByOtherAccount: async (id, nickname) => nicknameTaken(nickname, id),

    syncNickname(id, nickname) {
      return lock(() => writeList(ACCOUNTS_KEY, 'accounts', (list) => {
        const account = list.find((item) => item.id === id);
        if (!account) return { abort: true, value: null };
        account.nickname = nickname;
        return { list, value: publicAccount(account) };
      }));
    },

    async profileExtras(id, viewerId) {
      const [{ list }, account] = await Promise.all([
        readList(FOLLOWS_KEY, 'follows'),
        accountById(id),
      ]);
      return {
        followers: list.filter((edge) => edge.toId === id).length,
        following: list.filter((edge) => edge.fromId === id).length,
        followed: Boolean(viewerId && list.some((edge) => edge.fromId === viewerId && edge.toId === id)),
        plan: account?.plan === 'premium' ? 'premium' : 'free',
        premium: account?.plan === 'premium',
      };
    },

    follow(fromId, toId, enabled) {
      if (fromId === toId) return Promise.reject(fail('BAD_INPUT', 'На себя подписаться нельзя'));
      return lock(() => writeList(FOLLOWS_KEY, 'follows', (list) => {
        const rest = list.filter((edge) => !(edge.fromId === fromId && edge.toId === toId));
        if (enabled) rest.push({ fromId, toId });
        return { list: rest, value: true };
      }));
    },

    addComment({ videoId, accountId, text, hasGif }) {
      const id = randomUUID();
      const comment = {
        id,
        videoId,
        accountId,
        text: text || '',
        hasGif: Boolean(hasGif),
        createdAt: new Date().toISOString(),
      };
      return lock(() => writeList(COMMENTS_KEY, 'comments', (list) => {
        const mine = list.filter((item) => item.videoId === videoId);
        if (mine.length >= 200) throw fail('LIMIT', 'К этому ролику больше нельзя добавить комментарий');
        list.push(comment);
        return { list, value: comment };
      }));
    },

    async commentsFor(videoId) {
      const [{ list }, people] = await Promise.all([
        readList(COMMENTS_KEY, 'comments'),
        accounts(),
      ]);
      const byId = new Map(people.map((account) => [account.id, account]));
      return list
        .filter((item) => item.videoId === videoId)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map((item) => {
          const author = byId.get(item.accountId);
          return {
            id: item.id,
            videoId: item.videoId,
            text: item.text,
            gifUrl: item.hasGif ? `/api/comments/${item.id}/gif` : null,
            createdAt: item.createdAt,
            author: {
              id: item.accountId,
              nickname: author?.nickname || 'Аккаунт',
              premium: author?.plan === 'premium',
            },
          };
        });
    },

    async commentById(id) {
      const { list } = await readList(COMMENTS_KEY, 'comments');
      return list.find((item) => item.id === id) || null;
    },

    share({ videoId, fromId, toId }) {
      if (fromId === toId) return Promise.reject(fail('BAD_INPUT', 'Себе отправить нельзя'));
      const id = randomUUID();
      const row = { id, videoId, fromId, toId, createdAt: new Date().toISOString() };
      return lock(() => writeList(SHARES_KEY, 'shares', (list) => {
        const incoming = list.filter((item) => item.toId === toId);
        if (incoming.length >= 500) throw fail('LIMIT', 'У этого человека уже полная входящая');
        list.push(row);
        return { list, value: row };
      }));
    },

    async inbox(accountId) {
      const [{ list }, people] = await Promise.all([
        readList(SHARES_KEY, 'shares'),
        accounts(),
      ]);
      const byId = new Map(people.map((account) => [account.id, account]));
      return list
        .filter((item) => item.toId === accountId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map((item) => ({
          id: item.id,
          videoId: item.videoId,
          createdAt: item.createdAt,
          from: {
            id: item.fromId,
            nickname: byId.get(item.fromId)?.nickname || 'Аккаунт',
          },
        }));
    },
  };
}
