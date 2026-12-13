import { Readable } from 'node:stream';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { describeRange } from '../range.js';
import { byteCounter } from '../count.js';

// AWS SDK v3 now signs flexible checksums by default. Cloudflare R2 rejects those
// headers, so checksums are sent only when the operation requires them.
if (!process.env.AWS_REQUEST_CHECKSUM_CALCULATION) {
  process.env.AWS_REQUEST_CHECKSUM_CALCULATION = 'WHEN_REQUIRED';
}
if (!process.env.AWS_RESPONSE_CHECKSUM_VALIDATION) {
  process.env.AWS_RESPONSE_CHECKSUM_VALIDATION = 'WHEN_REQUIRED';
}

function statusOf(err) {
  return err?.$metadata?.httpStatusCode;
}

function codeOf(err) {
  return err?.name || err?.Code || '';
}

function isMissing(err) {
  const status = statusOf(err);
  const code = codeOf(err);
  return status === 404 || code === 'NoSuchKey' || code === 'NotFound';
}

function isPrecondition(err) {
  const code = codeOf(err);
  return statusOf(err) === 412 || code === 'PreconditionFailed' || code === 'ConditionalRequestConflict';
}

function isConditionalUnsupported(err) {
  if (statusOf(err) === 501 || codeOf(err) === 'NotImplemented') return true;
  const msg = String(err?.message || '');
  return statusOf(err) === 400 && /condition|if-match|if-none-match/i.test(msg);
}

function asNodeStream(body) {
  if (body && typeof body.pipe === 'function') return body;
  if (body && typeof body.transformToWebStream === 'function') {
    return Readable.fromWeb(body.transformToWebStream());
  }
  if (body && typeof body.getReader === 'function') return Readable.fromWeb(body);
  throw new Error('Поток хранилища недоступен');
}

export function createS3Storage(config) {
  const bucket = config.s3.bucket;
  const client = new S3Client({
    region: config.s3.region,
    endpoint: config.s3.endpoint,
    forcePathStyle: config.s3.forcePathStyle,
    credentials: {
      accessKeyId: config.s3.accessKeyId,
      secretAccessKey: config.s3.secretAccessKey,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

  return {
    kind: 's3',
    client,

    async putStream(key, source, { contentType } = {}) {
      const counter = byteCounter();
      source.on('error', (err) => counter.stream.destroy(err));
      source.pipe(counter.stream);
      const upload = new Upload({
        client,
        params: {
          Bucket: bucket,
          Key: key,
          Body: counter.stream,
          ContentType: contentType || 'application/octet-stream',
        },
        queueSize: 4,
        partSize: 8 * 1024 * 1024,
        leavePartsOnError: false,
      });
      try {
        await upload.done();
        return counter.bytes;
      } catch (err) {
        await upload.abort().catch(() => {});
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {});
        throw err;
      }
    },

    async putBuffer(key, buffer, { contentType } = {}) {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType || 'application/octet-stream',
      }));
    },

    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch((err) => {
        if (!isMissing(err)) throw err;
      });
    },

    async open(key, rangeHeader, sizeHint) {
      if (!rangeHeader) {
        try {
          const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
          const size = Number(res.ContentLength ?? sizeHint ?? 0);
          return {
            partial: false,
            start: 0,
            end: size > 0 ? size - 1 : 0,
            contentLength: size,
            size,
            stream: asNodeStream(res.Body),
          };
        } catch (err) {
          if (isMissing(err)) return null;
          throw err;
        }
      }

      let size = Number.isFinite(sizeHint) ? sizeHint : null;
      if (size == null) {
        try {
          const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
          size = Number(head.ContentLength || 0);
        } catch (err) {
          if (isMissing(err)) return null;
          throw err;
        }
      }

      const desc = describeRange(size, rangeHeader);
      if (desc.unsatisfiable) return { unsatisfiable: true, size };
      try {
        const res = await client.send(new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: desc.partial ? `bytes=${desc.start}-${desc.end}` : undefined,
        }));
        return { ...desc, size, stream: asNodeStream(res.Body) };
      } catch (err) {
        if (isMissing(err)) return null;
        if (statusOf(err) === 416 || codeOf(err) === 'InvalidRange') {
          return { unsatisfiable: true, size };
        }
        throw err;
      }
    },

    async readJson(key) {
      let res;
      try {
        res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        if (isMissing(err)) return { value: null, etag: null };
        throw err;
      }
      const text = await res.Body.transformToString();
      try {
        return { value: JSON.parse(text), etag: res.ETag || null };
      } catch {
        const err = new Error('Повреждён каталог видео');
        err.code = 'CORRUPT_META';
        throw err;
      }
    },

    async writeJson(key, value, etag) {
      const body = Buffer.from(JSON.stringify(value, null, 2));
      const base = {
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json; charset=utf-8',
        CacheControl: 'no-store',
      };
      const conditional = etag ? { IfMatch: etag } : { IfNoneMatch: '*' };
      try {
        await client.send(new PutObjectCommand({ ...base, ...conditional }));
      } catch (err) {
        if (isPrecondition(err)) {
          const error = new Error('precondition');
          error.code = 'PRECONDITION';
          throw error;
        }
        if (!isConditionalUnsupported(err)) throw err;
        await client.send(new PutObjectCommand(base));
      }
    },
  };
}
