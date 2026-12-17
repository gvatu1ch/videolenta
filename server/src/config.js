import path from 'node:path';
import { mailSettings as mailFromEnv } from './mail.js';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function num(env, key, fallback) {
  if (env[key] == null || env[key] === '') return fallback;
  const n = Number(env[key]);
  return Number.isFinite(n) ? n : fallback;
}

export function s3Ready(config) {
  const s3 = config.s3 || {};
  return Boolean(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey);
}

// Render's free plan has no durable disk and often no object-storage secrets yet.
// Missing S3 settings must not block startup: videos then live in DATA_DIR until
// the process restarts.
export function resolveStorage(config) {
  if (config.storageBackend === 's3' && !s3Ready(config)) {
    return { ...config, storageBackend: 'disk', storageFallback: true };
  }
  return { ...config, storageFallback: Boolean(config.storageFallback) };
}

export function loadConfig(env = process.env) {
  const maxUploadMb = num(env, 'MAX_UPLOAD_MB', 1024);
  const maxThumbMb = num(env, 'MAX_THUMB_MB', 8);
  return resolveStorage({
    port: num(env, 'PORT', 3000),
    storageBackend: String(env.STORAGE_BACKEND || 'disk').trim().toLowerCase(),
    dataDir: env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(serverRoot, 'data'),
    maxUploadMb,
    maxThumbMb,
    maxUploadBytes: Math.max(1, Math.floor(maxUploadMb * 1024 * 1024)),
    maxThumbBytes: Math.max(1, Math.floor(maxThumbMb * 1024 * 1024)),
    uploadKey: String(env.UPLOAD_KEY ?? '').trim(),
    rateLimitUploads: num(env, 'RATE_LIMIT_UPLOADS', 30),
    rateLimitGlobal: num(env, 'RATE_LIMIT_GLOBAL', 300),
    rateLimitWindowMs: num(env, 'RATE_LIMIT_WINDOW_MS', 60 * 60 * 1000),
    mail: mailFromEnv(env),
    s3: {
      endpoint: String(env.S3_ENDPOINT || '').trim(),
      region: String(env.S3_REGION || 'auto').trim() || 'auto',
      bucket: String(env.S3_BUCKET || '').trim(),
      accessKeyId: String(env.S3_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID || '').trim(),
      secretAccessKey: String(env.S3_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY || '').trim(),
      forcePathStyle: String(env.S3_FORCE_PATH_STYLE ?? 'true').trim().toLowerCase() !== 'false',
    },
  });
}

export function storageProblems(config) {
  if (config.storageBackend === 'disk') return [];
  if (config.storageBackend !== 's3') return ['STORAGE_BACKEND'];
  const missing = [];
  if (!config.s3.endpoint) missing.push('S3_ENDPOINT');
  if (!config.s3.bucket) missing.push('S3_BUCKET');
  if (!config.s3.accessKeyId) missing.push('S3_ACCESS_KEY_ID');
  if (!config.s3.secretAccessKey) missing.push('S3_SECRET_ACCESS_KEY');
  return missing;
}
