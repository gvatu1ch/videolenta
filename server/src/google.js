const DEFAULT_PUBLIC_BASE = 'https://videolenta-gvatu.onrender.com';
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';

export const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const TICKET_TTL_MS = 10 * 60 * 1000;

export function googleSettings(env = process.env) {
  return {
    clientId: String(env.GOOGLE_CLIENT_ID || '').trim(),
    clientSecret: String(env.GOOGLE_CLIENT_SECRET || '').trim(),
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  };
}

export function googleConfigured(google) {
  return Boolean(google?.clientId && google?.clientSecret);
}

export function missingGoogleMessage() {
  return 'Вход через Google ещё не настроен: на сервере не заданы GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET.';
}

export function resolveBaseUrl(req, google) {
  const configured = String(google?.publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const forwardedProto = String(req?.get?.('x-forwarded-proto') || '').split(',')[0].trim();
  const proto = forwardedProto || req?.protocol || '';
  const forwardedHost = String(req?.get?.('x-forwarded-host') || '').split(',')[0].trim();
  const host = forwardedHost || req?.get?.('host') || '';
  if (proto && host) return `${proto}://${host}`.replace(/\/+$/, '');
  return DEFAULT_PUBLIC_BASE;
}

export function callbackUrl(base) {
  return `${String(base || '').replace(/\/+$/, '')}/api/auth/google/callback`;
}

export function authorizeUrl({ clientId, redirectUri, state }) {
  const url = new URL(GOOGLE_AUTH);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'select_account');
  url.searchParams.set('access_type', 'online');
  return url.toString();
}

export function decodeJwtPayload(jwt) {
  const part = String(jwt || '').split('.')[1];
  if (!part) return null;
  try {
    const pad = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(pad, 'base64').toString('utf8');
    const data = JSON.parse(json);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function safeHttpsUrl(value) {
  const url = String(value || '').trim();
  if (!/^https:\/\/[^\s<>"']+$/i.test(url) || url.length > 500) return '';
  return url;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

export function authPageHtml({ title, message, ok = false }) {
  const heading = escapeHtml(title);
  const text = escapeHtml(message);
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${heading} — МяуТап</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      background:
        radial-gradient(900px 420px at 50% -10%, rgba(255, 90, 54, 0.28), transparent 60%),
        #090a0d;
      color: #f6f3ee; font: 16px/1.5 Manrope, "Segoe UI", sans-serif;
    }
    main {
      width: min(440px, calc(100% - 32px));
      padding: 36px 32px 32px; border-radius: 28px;
      background: rgba(18, 19, 24, 0.82);
      border: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: 0 30px 80px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    p.brand { margin: 0 0 18px; letter-spacing: 0.16em; text-transform: uppercase; font-size: 12px; color: #b9b3aa; }
    h1 { margin: 0 0 12px; font-size: 28px; letter-spacing: -0.04em; }
    p { margin: 0; color: #d9d3cb; }
    .mark { width: 64px; height: 64px; margin: 0 auto 18px; border-radius: 22px; display: grid; place-items: center;
      background: ${ok ? '#ff5a36' : '#2a2d36'}; color: white; font-size: 28px; }
  </style>
</head>
<body>
  <main>
    <div class="mark" aria-hidden="true">${ok ? '✓' : '!'}</div>
    <p class="brand">МяуТап</p>
    <h1>${heading}</h1>
    <p>${text}</p>
  </main>
</body>
</html>`;
}

export const DESKTOP_SUCCESS = 'Вход в МяуТап выполнен! Можно закрыть вкладку и вернуться в приложение.';

async function readBody(response) {
  if (typeof response?.text === 'function') return response.text().catch(() => '');
  return '';
}

export async function exchangeGoogleCode({
  code,
  redirectUri,
  google,
  fetchImpl = fetch,
}) {
  const body = new URLSearchParams({
    code: String(code || ''),
    client_id: google.clientId,
    client_secret: google.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  let tokenResponse;
  try {
    tokenResponse = await fetchImpl(GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    });
  } catch (err) {
    const error = new Error('Не удалось связаться с Google. Попробуйте ещё раз.');
    error.code = 'GOOGLE_FAILED';
    error.cause = err;
    throw error;
  }
  const tokenText = await readBody(tokenResponse);
  let tokenJson = {};
  try { tokenJson = tokenText ? JSON.parse(tokenText) : {}; } catch { tokenJson = {}; }
  if (!tokenResponse?.ok || !tokenJson.access_token) {
    const error = new Error('Не удалось войти через Google. Попробуйте ещё раз.');
    error.code = 'GOOGLE_FAILED';
    throw error;
  }
  const claims = decodeJwtPayload(tokenJson.id_token) || {};
  let info = {};
  try {
    const infoResponse = await fetchImpl(GOOGLE_USERINFO, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}`, Accept: 'application/json' },
    });
    const infoText = await readBody(infoResponse);
    if (infoResponse?.ok && infoText) info = JSON.parse(infoText);
  } catch {
    info = {};
  }
  const sub = String(info.sub || claims.sub || '').trim();
  if (!sub) {
    const error = new Error('Google не прислал идентификатор аккаунта.');
    error.code = 'GOOGLE_FAILED';
    throw error;
  }
  return {
    sub,
    email: String(info.email || claims.email || '').trim(),
    name: String(info.name || claims.name || '').trim(),
    picture: safeHttpsUrl(info.picture || claims.picture || ''),
  };
}
