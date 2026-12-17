import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';

const RESEND_URL = 'https://api.resend.com/emails';
const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';
const DEFAULT_FROM = 'МяуТап <onboarding@resend.dev>';
const DEFAULT_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_FROM_NAME = 'МяуТап';
const RETRY_DELAYS = [400, 1000];

function smtpFromEnv(env) {
  const port = Number(env.SMTP_PORT || 465);
  const fromName = String(env.SMTP_FROM_NAME ?? '').trim() || DEFAULT_FROM_NAME;
  return {
    user: String(env.SMTP_USER ?? '').trim(),
    pass: String(env.SMTP_PASS ?? '').replace(/\s+/g, ''),
    host: String(env.SMTP_HOST || DEFAULT_SMTP_HOST).trim() || DEFAULT_SMTP_HOST,
    port: Number.isFinite(port) && port > 0 ? port : 465,
    fromName,
  };
}

export function mailSettings(env = process.env) {
  const rawFrom = String(env.RESEND_FROM_EMAIL ?? '').trim();
  let from = DEFAULT_FROM;
  if (rawFrom.includes('<') && rawFrom.includes('>')) from = rawFrom;
  else if (rawFrom) from = `МяуТап <${rawFrom}>`;
  const smtp = smtpFromEnv(env);
  const brevoFrom = String(env.BREVO_FROM_EMAIL ?? '').trim() || smtp.user;
  return {
    webhook: {
      url: String(env.MAIL_WEBHOOK_URL ?? '').trim(),
      secret: String(env.MAIL_WEBHOOK_SECRET ?? '').trim(),
      fromName: String(env.MAIL_FROM_NAME ?? '').trim() || DEFAULT_FROM_NAME,
    },
    brevo: {
      apiKey: String(env.BREVO_API_KEY ?? '').trim(),
      fromEmail: brevoFrom,
      fromName: String(env.BREVO_FROM_NAME ?? '').trim() || DEFAULT_FROM_NAME,
    },
    smtp,
    apiKey: String(env.RESEND_API_KEY ?? '').trim(),
    from,
    codeTtlMs: Math.max(0, Number(env.EMAIL_CODE_TTL_MS || 10 * 60 * 1000) || 0),
  };
}

function normalizeSmtp(smtp = {}) {
  const port = Number(smtp.port || 465);
  return {
    user: String(smtp.user || '').trim(),
    pass: String(smtp.pass || '').replace(/\s+/g, ''),
    host: String(smtp.host || DEFAULT_SMTP_HOST).trim() || DEFAULT_SMTP_HOST,
    port: Number.isFinite(port) && port > 0 ? port : 465,
    fromName: String(smtp.fromName || '').trim() || DEFAULT_FROM_NAME,
  };
}

function webhookOf(settings) {
  const webhook = settings?.webhook || {};
  return {
    url: String(webhook.url || '').trim(),
    secret: String(webhook.secret || ''),
    fromName: String(webhook.fromName || '').trim() || DEFAULT_FROM_NAME,
  };
}

function brevoOf(settings) {
  const brevo = settings?.brevo || {};
  const smtp = normalizeSmtp(settings?.smtp);
  return {
    apiKey: String(brevo.apiKey || '').trim(),
    fromEmail: String(brevo.fromEmail || '').trim() || smtp.user,
    fromName: String(brevo.fromName || '').trim() || DEFAULT_FROM_NAME,
  };
}

function webhookReady(settings) {
  return Boolean(webhookOf(settings).url);
}

function brevoReady(settings) {
  const brevo = brevoOf(settings);
  return Boolean(brevo.apiKey && brevo.fromEmail);
}

export function smtpReady(settings) {
  const smtp = normalizeSmtp(settings?.smtp);
  return Boolean(smtp.user && smtp.pass);
}

function resendReady(settings) {
  return Boolean(String(settings?.apiKey || '').trim());
}

export function mailConfigured(settings) {
  return webhookReady(settings) || brevoReady(settings) || resendReady(settings) || smtpReady(settings);
}

export function mailChannel(settings) {
  if (webhookReady(settings)) return 'HTTPS Webhook';
  if (brevoReady(settings)) return 'Brevo API';
  if (resendReady(settings)) return 'Resend API';
  if (smtpReady(settings)) return 'Gmail SMTP';
  return 'не настроена';
}

export function mailWarnings(settings) {
  const active = mailChannel(settings);
  const smtp = normalizeSmtp(settings?.smtp);
  const user = Boolean(smtp.user);
  const pass = Boolean(smtp.pass);
  if (active === 'не настроена') {
    const missing = [];
    if (!user) missing.push('SMTP_USER');
    if (!pass) missing.push('SMTP_PASS');
    missing.push('RESEND_API_KEY');
    if (!webhookReady(settings)) missing.push('MAIL_WEBHOOK_URL');
    if (!brevoReady(settings)) missing.push('BREVO_API_KEY');
    return [`Почта не настроена. Не хватает: ${missing.join(', ')}`];
  }
  if (active !== 'Gmail SMTP' && (user || pass) && !(user && pass)) {
    return [`SMTP задан неполностью: нужны SMTP_USER и SMTP_PASS. Письма пойдут через ${active}.`];
  }
  return [];
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function letterHtml(code, purpose) {
  const title = purpose === 'login' ? 'Вход в МяуТап' : 'Подтверждение МяуТап';
  return `<!DOCTYPE html>
<html lang="ru">
<head><meta charset="utf-8" /></head>
<body style="margin:0;background:#101010;color:#f4f4f4;font-family:Georgia, 'Times New Roman', serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#101010;padding:40px 16px;">
    <tr><td align="center">
      <table role="presentation" width="420" cellspacing="0" cellpadding="0" style="max-width:420px;">
        <tr><td style="font-family:Arial, sans-serif;font-size:13px;letter-spacing:0.14em;text-transform:uppercase;color:#9a9a9a;padding-bottom:18px;">МяуТап</td></tr>
        <tr><td style="font-family:Arial, sans-serif;font-size:22px;line-height:1.3;color:#f4f4f4;padding-bottom:22px;">${title}</td></tr>
        <tr><td style="font-family:Arial, sans-serif;font-size:40px;letter-spacing:0.28em;font-weight:700;color:#ffffff;padding:8px 0 22px;">${code}</td></tr>
        <tr><td style="font-family:Arial, sans-serif;font-size:14px;line-height:1.5;color:#bdbdbd;">Код действует 10 минут и нужен один раз. Если это были не вы, письмо можно закрыть.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function letterText(code) {
  return `МяуТап\n${code}\nКод действует 10 минут и нужен один раз. Если это были не вы, ничего делать не нужно.`;
}

function subjectFor(purpose) {
  return purpose === 'login' ? 'Код для входа в МяуТап' : 'Код подтверждения МяуТап';
}

function unconfiguredError() {
  const err = new Error('Отправка кода сейчас недоступна: почта на сервере не настроена');
  err.code = 'MAIL_UNCONFIGURED';
  return err;
}

function failedError() {
  const err = new Error('Не удалось отправить письмо с кодом. Проверьте адрес и попробуйте ещё раз.');
  err.code = 'MAIL_FAILED';
  return err;
}

function locationOf(response) {
  const headers = response?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get('location') || headers.get('Location') || '';
  return headers.location || headers.Location || '';
}

async function drain(response) {
  try {
    if (response?.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
      return;
    }
    if (typeof response?.arrayBuffer === 'function') await response.arrayBuffer();
  } catch {
    /* тело редиректа можно не читать */
  }
}

// Node's fetch rewrites a 302 POST into GET and drops the body. Google Apps
// Script /exec answers with that redirect before doPost runs, so the JSON
// would never arrive. Ask for redirect:"follow", read a 3xx if the runtime
// returns one, and POST the same JSON again.
function fetchKeepingPost(fetchImpl) {
  if (fetchImpl !== fetch) return fetchImpl;
  return async (url, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (method === 'POST' && init?.redirect === 'follow') {
      return fetchImpl(url, { ...init, redirect: 'manual' });
    }
    return fetchImpl(url, init);
  };
}

async function postJsonFollow(fetchImpl, url, payload) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  let current = url;
  let response;
  for (let hop = 0; hop < 5; hop += 1) {
    response = await fetchImpl(current, {
      method: 'POST',
      redirect: 'follow',
      headers,
      body,
    });
    const status = Number(response?.status) || 0;
    if (status < 300 || status >= 400) return response;
    const location = locationOf(response);
    if (!location) return response;
    await drain(response);
    current = new URL(location, current).href;
  }
  return response;
}

function httpOk(response) {
  const status = Number(response?.status) || 0;
  return response?.ok === true || (status >= 200 && status < 300);
}

async function responseText(response) {
  if (typeof response?.text === 'function') return response.text().catch(() => '');
  return '';
}

function webhookAccepted(bodyText) {
  const raw = String(bodyText || '').trim();
  if (!raw) return true;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.ok === true) return true;
  if (data.error) return false;
  if (data.ok === false) return false;
  return true;
}

async function sendViaWebhook(settings, fetchImpl, { to, subject, text, html }) {
  const webhook = webhookOf(settings);
  const payload = {
    secret: webhook.secret,
    to,
    subject,
    text,
    html,
    fromName: webhook.fromName,
  };
  let response;
  try {
    response = await postJsonFollow(fetchImpl, webhook.url, payload);
  } catch (err) {
    console.error('Сеть HTTPS Webhook', err?.message || err);
    throw failedError();
  }
  const bodyText = await responseText(response);
  const status = Number(response?.status) || 0;
  if (httpOk(response) && webhookAccepted(bodyText)) {
    console.log('Письмо HTTPS Webhook отправлено');
    return { ok: true };
  }
  console.error(`HTTPS Webhook не принял письмо, статус ${status || 'сеть'}: ${bodyText.slice(0, 400)}`);
  throw failedError();
}

async function sendViaBrevo(settings, fetchImpl, { to, subject, text, html }) {
  const brevo = brevoOf(settings);
  const payload = {
    sender: { name: brevo.fromName, email: brevo.fromEmail },
    to: [{ email: to }],
    subject,
    textContent: text,
    htmlContent: html,
  };
  let response;
  try {
    response = await fetchImpl(BREVO_URL, {
      method: 'POST',
      headers: {
        'api-key': brevo.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('Сеть Brevo', err?.message || err);
    throw failedError();
  }
  const bodyText = await responseText(response);
  const status = Number(response?.status) || 0;
  if (httpOk(response)) {
    let data = {};
    try { data = bodyText ? JSON.parse(bodyText) : {}; } catch { data = {}; }
    console.log(`Письмо Brevo отправлено: ${data.messageId || 'без id'}`);
    return data;
  }
  console.error(`Brevo не принял письмо, статус ${status || 'сеть'}: ${bodyText.slice(0, 400)}`);
  throw failedError();
}

async function sendViaResend(settings, fetchImpl, { to, code, purpose }) {
  const payload = {
    from: settings.from || DEFAULT_FROM,
    to: [to],
    subject: subjectFor(purpose),
    text: letterText(code),
    html: letterHtml(code, purpose),
  };
  const idempotencyKey = randomUUID();
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(payload),
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        console.log(`Письмо Resend отправлено: ${data.id || 'без id'}`);
        return data;
      }
      const body = await response.text().catch(() => '');
      lastStatus = response.status;
      if (response.status !== 429 && response.status < 500) {
        console.error(`Resend отклонил письмо, статус ${response.status}: ${body.slice(0, 400)}`);
        throw failedError();
      }
      console.error(`Resend временно недоступен, статус ${response.status}: ${body.slice(0, 240)}`);
    } catch (err) {
      if (err.code === 'MAIL_FAILED') throw err;
      console.error('Сеть Resend', err?.message || err);
      lastStatus = 0;
    }
    if (attempt < RETRY_DELAYS.length) await wait(RETRY_DELAYS[attempt]);
  }
  console.error(`Resend не принял письмо после повторов, последний статус ${lastStatus || 'сеть'}`);
  const err = new Error('Не удалось отправить письмо с кодом. Попробуйте ещё раз.');
  err.code = 'MAIL_FAILED';
  throw err;
}

async function sendViaSmtp(settings, transportFactory, { to, code, purpose }) {
  const smtp = normalizeSmtp(settings?.smtp);
  const factory = transportFactory || ((options) => nodemailer.createTransport(options));
  const secure = smtp.port === 465;
  const transport = factory({
    host: smtp.host,
    port: smtp.port,
    secure,
    requireTLS: smtp.port === 587,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  const from = `${smtp.fromName} <${smtp.user}>`;
  try {
    const info = await transport.sendMail({
      from,
      to,
      subject: subjectFor(purpose),
      text: letterText(code),
      html: letterHtml(code, purpose),
    });
    console.log(`Письмо SMTP отправлено: ${info?.messageId || 'без id'}`);
    return info;
  } catch (err) {
    if (err.code === 'MAIL_FAILED') throw err;
    console.error('SMTP не отправил письмо:', err?.message || err);
    throw failedError();
  }
}

export function createMailer(settings, fetchImpl = fetch, transportFactory) {
  const http = fetchKeepingPost(fetchImpl);
  return {
    configured: mailConfigured(settings),
    async sendCode({ to, code, purpose }) {
      const letter = {
        to,
        code,
        purpose,
        subject: subjectFor(purpose),
        text: letterText(code),
        html: letterHtml(code, purpose),
      };
      if (webhookReady(settings)) return sendViaWebhook(settings, http, letter);
      if (brevoReady(settings)) return sendViaBrevo(settings, http, letter);
      if (resendReady(settings)) return sendViaResend(settings, http, letter);
      if (smtpReady(settings)) return sendViaSmtp(settings, transportFactory, letter);
      for (const line of mailWarnings(settings)) console.error(line);
      throw unconfiguredError();
    },
  };
}
