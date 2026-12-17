import { createHash, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { cleanText } from './util.js';
import { nickKey } from './meta.js';

const ACCOUNTS_KEY = 'meta/accounts.json';
const SESSIONS_KEY = 'meta/sessions.json';
const COMMENTS_KEY = 'meta/comments.json';
const SHARES_KEY = 'meta/shares.json';
const FOLLOWS_KEY = 'meta/follows.json';
const CODES_KEY = 'meta/email-codes.json';
const CODE_TTL_MS = 10 * 60 * 1000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return '';
  return email;
}

function hashCode(email, purpose, code) {
  return createHash('sha256').update(`${email}\n${purpose}\n${String(code || '').trim()}`).digest('hex');
}

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const NICK_RE = /^[\p{L}\p{N}._ -]{2,40}$/u;

const DUMMY_SALT = Buffer.alloc(16, 9);
const DUMMY_HASH = scryptSync('meowtap-placeholder-password', DUMMY_SALT, 32);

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

function publicAccount(account) {
  const premium = account.plan === 'premium';
  return {
    id: account.id,
    nickname: account.nickname,
    plan: premium ? 'premium' : 'free',
    premium,
    email: account.email || '',
    createdAt: account.createdAt,
  };
}

function passwordMatches(account, password) {
  const salt = account ? Buffer.from(account.salt, 'hex') : DUMMY_SALT;
  const expected = account ? Buffer.from(account.hash, 'hex') : DUMMY_HASH;
  const actual = scryptSync(String(password), salt, 32);
  const same = actual.length === expected.length && timingSafeEqual(actual, expected);
  return Boolean(account) && same;
}

export function validateNick(value) {
  const nick = cleanText(value, 40);
  if (!NICK_RE.test(nick) || !/[\p{L}\p{N}]/u.test(nick)) {
    return { error: 'Ник: 2–40 букв, цифр, точек или пробелов' };
  }
  return { nickname: nick };
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    return 'Пароль должен быть от 8 до 72 символов';
  }
  if (/[\u0000-\u001F\u007F]/.test(password)) return 'Пароль содержит недопустимые символы';
  return '';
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

  return {
    accountById: async (id) => {
      const account = await accountById(id);
      return account ? publicAccount(account) : null;
    },

    accountFromRequest(req) {
      return accountFromToken(bearer(req));
    },

    async emailTaken(email) {
      const list = await accounts();
      return list.some((account) => account.email === email);
    },

    async nickTaken(nickname) {
      if (await accountByNick(nickname)) return true;
      return Boolean(await meta.profileByNickname(nickname));
    },

    async accountByEmail(email) {
      const list = await accounts();
      const found = list.find((account) => account.email === email);
      return found ? publicAccount(found) : null;
    },

    issueEmailCode({ email, purpose, ttlMs = CODE_TTL_MS }) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      const row = {
        email,
        purpose,
        codeHash: hashCode(email, purpose, code),
        expiresAt,
        attempts: 0,
      };
      return lock(() => writeList(CODES_KEY, 'codes', (list) => {
        const rest = list.filter((item) => !(item.email === email && item.purpose === purpose));
        rest.push(row);
        return { list: rest, value: { code, expiresAt } };
      }));
    },

    verifyEmailCode({ email, purpose, code }) {
      return lock(() => writeList(CODES_KEY, 'codes', (list) => {
        const now = Date.now();
        const expired = list.some((item) => item.email === email && item.purpose === purpose && Date.parse(item.expiresAt) <= now);
        const live = list.filter((item) => Date.parse(item.expiresAt) > now);
        const row = live.find((item) => item.email === email && item.purpose === purpose);
        if (!row) {
          const err = fail(expired ? 'CODE_EXPIRED' : 'CODE_INVALID', expired
            ? 'Срок кода истёк. Запросите новый.'
            : 'Неверный код');
          return { list: live, value: err };
        }
        row.attempts += 1;
        const given = Buffer.from(hashCode(email, purpose, code), 'hex');
        const expected = Buffer.from(row.codeHash, 'hex');
        const matches = given.length === expected.length && timingSafeEqual(given, expected);
        if (!matches || row.attempts > 5) {
          const next = row.attempts > 5 ? live.filter((item) => item !== row) : live;
          return { list: next, value: fail('CODE_INVALID', 'Неверный код') };
        }
        return { list: live.filter((item) => item !== row), value: null };
      })).then((result) => {
        if (result) throw result;
      });
    },

    async register({ nickname, password, email }) {
      const nick = validateNick(nickname);
      if (nick.error) throw fail('BAD_INPUT', nick.error);
      const passwordError = validatePassword(password);
      if (passwordError) throw fail('BAD_INPUT', passwordError);
      const cleanEmail = normalizeEmail(email);
      if (!cleanEmail) throw fail('BAD_INPUT', 'Укажите корректную почту');
      return lock(async () => {
        if (await accountByNick(nick.nickname)) throw fail('NICK_TAKEN', 'Этот ник уже занят');
        if (await meta.profileByNickname(nick.nickname)) throw fail('NICK_TAKEN', 'Этот ник уже занят');
        const people = await accounts();
        if (people.some((account) => account.email === cleanEmail)) {
          throw fail('EMAIL_TAKEN', 'Эта почта уже зарегистрирована');
        }
        const id = randomUUID();
        const salt = randomBytes(16);
        const hash = scryptSync(password, salt, 32);
        const account = {
          id,
          nickname: nick.nickname,
          email: cleanEmail,
          salt: salt.toString('hex'),
          hash: hash.toString('hex'),
          plan: 'free',
          createdAt: new Date().toISOString(),
        };
        await writeList(ACCOUNTS_KEY, 'accounts', (list) => {
          if (list.some((item) => nickKey(item.nickname) === nickKey(nick.nickname))) {
            throw fail('NICK_TAKEN', 'Этот ник уже занят');
          }
          if (list.some((item) => item.email === cleanEmail)) {
            throw fail('EMAIL_TAKEN', 'Эта почта уже зарегистрирована');
          }
          list.push(account);
          return { list, value: account };
        });
        try {
          await meta.upsertProfile({ id, nickname: nick.nickname, bio: '', avatarExt: null });
        } catch (err) {
          await writeList(ACCOUNTS_KEY, 'accounts', (list) => ({
            list: list.filter((item) => item.id !== id),
            value: null,
          }));
          throw err;
        }
        const token = await issueSession(id);
        return { token, account: publicAccount(account) };
      });
    },

    async login({ nickname, password }) {
      const nick = cleanText(nickname, 40);
      const passwordError = validatePassword(password);
      if (!nick || passwordError) throw fail('AUTH', 'Неверный ник или пароль');
      return lock(async () => {
        const account = await accountByNick(nick);
        if (!passwordMatches(account, password)) throw fail('AUTH', 'Неверный ник или пароль');
        const token = await issueSession(account.id);
        return { token, account: publicAccount(account) };
      });
    },

    async loginWithCode({ email }) {
      return lock(async () => {
        const account = (await accounts()).find((item) => item.email === email);
        if (!account) throw fail('AUTH', 'Неверный код');
        const token = await issueSession(account.id);
        return { token, account: publicAccount(account) };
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

    nickTakenByOtherAccount: async (id, nickname) => {
      const other = await accountByNick(nickname);
      return Boolean(other && other.id !== id);
    },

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
