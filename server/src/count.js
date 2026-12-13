import { Transform } from 'node:stream';

export function byteCounter() {
  let bytes = 0;
  const stream = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  return {
    stream,
    get bytes() {
      return bytes;
    },
  };
}
