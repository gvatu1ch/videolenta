const VIDEOS_KEY = 'meta/videos.json';
const PROFILES_KEY = 'meta/profiles.json';

function createMutex() {
  let tail = Promise.resolve();
  return function run(fn) {
    const result = tail.then(fn, fn);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

function sortNewest(videos) {
  return [...videos].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function nickKey(name) {
  return String(name || '').trim().toLocaleLowerCase('ru');
}

function videoList(value) {
  return value && Array.isArray(value.videos) ? value.videos : [];
}

function profileList(value) {
  return value && Array.isArray(value.profiles) ? value.profiles : [];
}

export function createMeta(storage) {
  const lock = createMutex();
  const byId = new Map();
  let flight = null;

  function remember(videos) {
    for (const video of videos) byId.set(video.id, video);
    return videos;
  }

  function readCatalog() {
    if (!flight) {
      flight = storage.readJson(VIDEOS_KEY).finally(() => {
        flight = null;
      });
    }
    return flight;
  }

  async function readVideosDirect() {
    const { value, etag } = await storage.readJson(VIDEOS_KEY);
    return { videos: videoList(value), etag };
  }

  async function readProfilesDirect() {
    const { value, etag } = await storage.readJson(PROFILES_KEY);
    return { profiles: profileList(value), etag };
  }

  function mutateVideos(mutator) {
    return lock(async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const { videos, etag } = await readVideosDirect();
        const result = await mutator(videos);
        if (result?.done) return result.value;
        const next = sortNewest(videos);
        try {
          await storage.writeJson(VIDEOS_KEY, { version: 1, videos: next }, etag);
          remember(next);
          return result?.value;
        } catch (err) {
          if (err.code !== 'PRECONDITION' || attempt === 5) throw err;
        }
      }
      return null;
    });
  }

  return {
    async get(id) {
      const hit = byId.get(id);
      if (hit) return hit;
      const { value } = await readCatalog();
      remember(videoList(value));
      return byId.get(id) || null;
    },

    async list() {
      const { value } = await readCatalog();
      const videos = videoList(value);
      remember(videos);
      return sortNewest(videos);
    },

    add(video) {
      return mutateVideos((videos) => {
        videos.push({
          likes: 0,
          views: 0,
          likedBy: [],
          viewedBy: [],
          profileId: null,
          ...video,
        });
        return { value: video };
      });
    },

    async listProfiles() {
      const { profiles } = await readProfilesDirect();
      return profiles;
    },

    async getProfile(id) {
      const { profiles } = await readProfilesDirect();
      return profiles.find((profile) => profile.id === id) || null;
    },

    async profileByNickname(nickname) {
      const key = nickKey(nickname);
      const { profiles } = await readProfilesDirect();
      return profiles.find((profile) => nickKey(profile.nickname) === key) || null;
    },

    upsertProfile(input) {
      return lock(async () => {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const { profiles, etag } = await readProfilesDirect();
          const key = nickKey(input.nickname);
          const taken = profiles.find((profile) => profile.id !== input.id && nickKey(profile.nickname) === key);
          if (taken) {
            const err = new Error('Этот ник уже занят');
            err.code = 'NICK_TAKEN';
            throw err;
          }
          const prev = profiles.find((profile) => profile.id === input.id);
          const next = {
            id: input.id,
            nickname: input.nickname,
            displayName: input.displayName != null ? input.displayName : (prev?.displayName || ''),
            bio: input.bio != null ? input.bio : (prev?.bio || ''),
            avatarExt: input.avatarExt !== undefined ? input.avatarExt : (prev?.avatarExt || null),
            pictureUrl: input.pictureUrl !== undefined ? input.pictureUrl : (prev?.pictureUrl || ''),
            banner: input.banner != null ? input.banner : (prev?.banner || '#ff5a36'),
            createdAt: prev?.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          const stored = prev
            ? profiles.map((profile) => (profile.id === input.id ? next : profile))
            : [...profiles, next];
          try {
            await storage.writeJson(PROFILES_KEY, { version: 1, profiles: stored }, etag);
            return next;
          } catch (err) {
            if (err.code !== 'PRECONDITION' || attempt === 5) throw err;
          }
        }
        return null;
      });
    },

    setReaction(videoId, deviceId, kind, enabled) {
      const field = kind === 'like' ? 'likedBy' : 'viewedBy';
      return mutateVideos((videos) => {
        const video = videos.find((item) => item.id === videoId);
        if (!video) return { done: true, value: null };
        const current = new Set(Array.isArray(video[field]) ? video[field] : []);
        if (enabled) current.add(deviceId);
        else current.delete(deviceId);
        video[field] = [...current];
        video.likes = (video.likedBy || []).length;
        video.views = (video.viewedBy || []).length;
        return { value: video };
      });
    },
  };
}
