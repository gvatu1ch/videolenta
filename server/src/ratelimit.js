export function createRateLimiter({ perIp, globalLimit, windowMs }) {
  const ipHits = new Map();
  const globalHits = [];

  function prune(list, now) {
    const cutoff = now - windowMs;
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i += 1;
    if (i > 0) list.splice(0, i);
  }

  return {
    allow(ip) {
      const now = Date.now();
      prune(globalHits, now);
      if (globalLimit > 0 && globalHits.length >= globalLimit) return false;
      let list = ipHits.get(ip);
      if (!list) {
        list = [];
        ipHits.set(ip, list);
      }
      prune(list, now);
      if (perIp > 0 && list.length >= perIp) return false;
      list.push(now);
      globalHits.push(now);
      return true;
    },
  };
}
