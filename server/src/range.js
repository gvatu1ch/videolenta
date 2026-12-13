// Single-range parser. Invalid syntax falls back to the whole object.
// An unsatisfiable range (start past EOF) becomes HTTP 416.

export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (match[1] === '' && match[2] === '')) return { invalid: true };
  if (size <= 0) return { unsatisfiable: true };

  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }

  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return { invalid: true };
  if (start < 0 || start >= size || end < start) return { unsatisfiable: true };
  return { start, end: Math.min(end, size - 1) };
}

export function describeRange(size, rangeHeader) {
  const total = Number.isFinite(size) && size > 0 ? size : 0;
  const whole = {
    partial: false,
    start: 0,
    end: total > 0 ? total - 1 : 0,
    contentLength: total,
    size: total,
  };
  if (!rangeHeader) return whole;

  const parsed = parseRange(rangeHeader, total);
  if (parsed.invalid) return whole;
  if (parsed.unsatisfiable) return { unsatisfiable: true, size: total };
  return {
    partial: true,
    start: parsed.start,
    end: parsed.end,
    contentLength: parsed.end - parsed.start + 1,
    size: total,
  };
}
