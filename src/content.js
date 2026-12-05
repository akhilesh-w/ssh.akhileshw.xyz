// Live content from the main site (blog posts and Last.fm now playing).
// Fetched in the background and cached, so a slow or broken site never delays a
// visitor: sessions render whatever is cached, and fall back gracefully when empty.

const DEFAULT_POSTS_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_NOW_PLAYING_INTERVAL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_POSTS = 12;

function createLiveContent(options = {}) {
  const siteUrl = (options.siteUrl || "https://akhileshw.xyz").replace(/\/+$/, "");
  const enabled = options.enabled !== false;
  const fetchImpl = options.fetch || globalThis.fetch;
  const postsIntervalMs = options.postsIntervalMs || DEFAULT_POSTS_INTERVAL_MS;
  const nowPlayingIntervalMs = options.nowPlayingIntervalMs || DEFAULT_NOW_PLAYING_INTERVAL_MS;
  // Only poll now playing while someone is around to see it.
  const isActive = options.isActive || (() => true);
  const log = options.log || (() => {});

  const state = {
    posts: [],
    postsLoaded: false,
    nowPlaying: null,
    version: 0,
  };
  const timers = [];

  async function getJson(pathname) {
    const response = await fetchImpl(`${siteUrl}${pathname}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json", "user-agent": "ssh-portfolio" },
    });
    if (!response.ok) throw new Error(`${pathname} returned ${response.status}`);
    return response.json();
  }

  async function refreshPosts() {
    try {
      const items = await getJson("/api/search-index");
      const posts = (Array.isArray(items) ? items : [])
        .filter((item) => item && item.type === "post" && item.title && item.href)
        .map((item) => ({
          title: String(item.title),
          url: new URL(item.href, siteUrl).toString(),
          description: item.description ? String(item.description) : "",
          date: item.date ? String(item.date) : "",
          time: Date.parse(item.date) || 0,
        }))
        .sort((a, b) => b.time - a.time)
        .slice(0, MAX_POSTS);

      if (JSON.stringify(posts) !== JSON.stringify(state.posts) || !state.postsLoaded) {
        state.posts = posts;
        state.postsLoaded = true;
        state.version += 1;
      }
    } catch (err) {
      log(`live content: posts unavailable (${err.message})`);
    }
  }

  async function refreshNowPlaying() {
    try {
      const data = await getJson("/api/now-playing");
      const next =
        data && data.title
          ? {
              isPlaying: Boolean(data.isPlaying),
              title: String(data.title),
              artist: data.artist ? String(data.artist) : "",
              url: data.songUrl ? String(data.songUrl) : "",
              lastPlayedAt: data.lastPlayedAt ? Date.parse(data.lastPlayedAt) || null : null,
            }
          : null;

      if (JSON.stringify(next) !== JSON.stringify(state.nowPlaying)) {
        state.nowPlaying = next;
        state.version += 1;
      }
    } catch (err) {
      log(`live content: now playing unavailable (${err.message})`);
    }
  }

  return {
    siteUrl,
    enabled,
    get version() {
      return state.version;
    },
    get posts() {
      return state.posts;
    },
    get postsLoaded() {
      return state.postsLoaded;
    },
    get nowPlaying() {
      return state.nowPlaying;
    },
    refreshPosts,
    refreshNowPlaying,
    start() {
      if (!enabled || !fetchImpl) return Promise.resolve();
      const initial = Promise.all([refreshPosts(), refreshNowPlaying()]);
      timers.push(setInterval(refreshPosts, postsIntervalMs));
      timers.push(
        setInterval(() => {
          if (isActive()) refreshNowPlaying();
        }, nowPlayingIntervalMs),
      );
      for (const timer of timers) timer.unref();
      return initial;
    },
    stop() {
      for (const timer of timers.splice(0)) clearInterval(timer);
    },
  };
}

function timeAgo(timestamp, now = Date.now()) {
  if (!timestamp) return "";
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

module.exports = { createLiveContent, timeAgo };
