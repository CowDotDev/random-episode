// Hulu Random Episode - content script.
//
// On a watch page (/watch/<episode id>) it asks Hulu's own content API which series
// the episode belongs to, loads that series' full episode list (every season), and
// jumps to a random one:
//   - automatically just before the episode ends, and/or
//   - when you click the floating "Random episode" button.
//
// It deliberately does not read episode links from the page: Hulu draws the series
// page as an overlay on top of the home screen, and the episode tiles aren't links.
//
// Recently played episodes are remembered per series and skipped, a jump made in
// fullscreen puts the window back into fullscreen on the new episode, and a random
// episode always starts from the beginning, even if it was partly watched before.

(() => {
  'use strict';

  // Hulu's player for the episode itself (ads, intros and previews use other ones).
  const CONTENT_VIDEO_ID = 'content-video-player';
  // Sanity floor, so a stray short clip never counts as an episode.
  const MIN_EPISODE_SECONDS = 120;
  // Hulu starts the next episode about a second before the end, without ever firing
  // "ended", so jump this many seconds before the end to get there first.
  const END_LEAD_SECONDS = 3;
  // If the URL changes to another episode after >= this much was watched, treat it as
  // Hulu's autoplay-next and redirect to a random episode instead.
  const END_PROGRESS = 0.95;

  const API = 'https://discover.hulu.com/content/v5/hubs';
  const CACHE_KEY = 'episodeCache';
  const CACHE_MS = 24 * 60 * 60 * 1000;

  // Recently played episodes, per series: { [seriesId]: { name, recent: [ids], updatedAt } }.
  const HISTORY_KEY = 'recentEpisodes';
  // An episode isn't picked again until this share of the series has played since.
  const RECENT_SHARE = 0.5;
  // Only the most recently watched series are kept.
  const MAX_SERIES_REMEMBERED = 50;

  // Set across the page load when a jump starts in fullscreen.
  const FULLSCREEN_FLAG = 'hrnd-restore-fullscreen';
  // Holds the id of the episode a jump is heading to, across the page load.
  const START_OVER_FLAG = 'hrnd-start-over';
  // Hulu resumes a partly watched episode where you left off; a fresh one starts at 0.
  // The first time reported past this many seconds means it resumed.
  const RESUME_TOLERANCE_SECONDS = 2;

  const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const WATCH_RE = new RegExp('/watch/(' + UUID + ')', 'i');

  const DEFAULT_SETTINGS = { enabled: true, autoOnEnd: true, showButton: true };

  let settings = { ...DEFAULT_SETTINGS };
  let lastUrl = location.href;
  let playback = { id: null, progress: 0, ended: false };
  let ownNavigationTo = null;
  let jumping = false;
  let endHandledFor = null;
  let recordedFor = null;
  // The episode this page was opened on by a jump, until its start has been checked.
  let startOverFor = null;
  // True while the window is in the fullscreen this extension turned on.
  let windowFullscreen = false;

  const watchIdOf = (url) => {
    const m = WATCH_RE.exec(url);
    return m ? m[1].toLowerCase() : null;
  };

  async function loadSettings() {
    settings = { ...DEFAULT_SETTINGS, ...(await chrome.storage.sync.get(DEFAULT_SETTINGS)) };
  }

  // ---------- episode list (Hulu content API) ----------

  async function api(path) {
    const res = await fetch(`${API}/${path}`, { credentials: 'include' });
    if (!res.ok) throw new Error(`Hulu returned ${res.status} for ${path}`);
    return res.json();
  }

  // null means the video isn't part of a series (a movie, for example).
  async function fetchSeriesId(episodeId) {
    const hub = await api(`entity/${episodeId}?schema=1`);
    return hub.details?.entity?.series_id || null;
  }

  async function fetchSeries(seriesId) {
    const hub = await api(`series/${seriesId}?schema=1&limit=999`);
    // Season collections have ids shaped like "<series id>::<season number>".
    const seasons = (hub.components || [])
      .flatMap((c) => c.items || [])
      .map((item) => String(item.id))
      .filter((id) => id.startsWith(seriesId + '::'))
      .map((id) => id.split('::')[1]);

    const lists = await Promise.all(
      seasons.map(async (n) => {
        const season = await api(`series/${seriesId}/season/${n}?schema=1&limit=999&offset=0`);
        return (season.items || [])
          .filter((item) => item._type === 'episode' && item.series_id === seriesId)
          .map((item) => item.id);
      })
    );
    return { name: hub.name || 'Unknown series', episodes: lists.flat() };
  }

  // Returns { seriesId, name, episodes }, or null if the video isn't part of a series.
  async function seriesInfoFor(episodeId) {
    const { [CACHE_KEY]: cache = {} } = await chrome.storage.local.get(CACHE_KEY);
    // Entries from before version 1.3 have no name; treat them as stale.
    const fresh = (entry) => entry && entry.name && Date.now() - entry.fetchedAt < CACHE_MS;

    const hit = Object.entries(cache).find(([, e]) => fresh(e) && e.episodes.includes(episodeId));
    if (hit) return { seriesId: hit[0], ...hit[1] };

    const seriesId = await fetchSeriesId(episodeId);
    if (!seriesId) return null;
    if (fresh(cache[seriesId])) return { seriesId, ...cache[seriesId] };

    const { name, episodes } = await fetchSeries(seriesId);
    if (episodes.length) {
      for (const [id, entry] of Object.entries(cache)) if (!fresh(entry)) delete cache[id];
      cache[seriesId] = { name, episodes, fetchedAt: Date.now() };
      await chrome.storage.local.set({ [CACHE_KEY]: cache });
    }
    return { seriesId, name, episodes };
  }

  // ---------- recently played ----------

  async function loadHistory() {
    const { [HISTORY_KEY]: history = {} } = await chrome.storage.local.get(HISTORY_KEY);
    return history;
  }

  async function recordPlayed(episodeId) {
    const info = await seriesInfoFor(episodeId);
    if (!info) return;
    const limit = Math.floor(info.episodes.length * RECENT_SHARE);
    const history = await loadHistory();
    const recent = (history[info.seriesId]?.recent || []).filter((id) => id !== episodeId);
    recent.push(episodeId);
    history[info.seriesId] = {
      name: info.name,
      recent: limit > 0 ? recent.slice(-limit) : [],
      updatedAt: Date.now(),
    };
    const stale = Object.keys(history)
      .sort((a, b) => history[b].updatedAt - history[a].updatedAt)
      .slice(MAX_SERIES_REMEMBERED);
    for (const id of stale) delete history[id];
    await chrome.storage.local.set({ [HISTORY_KEY]: history });
  }

  // ---------- starting from the beginning ----------

  function readStartOverFlag() {
    const id = sessionStorage.getItem(START_OVER_FLAG);
    sessionStorage.removeItem(START_OVER_FLAG);
    startOverFor = id && id === watchIdOf(location.href) ? id : null;
  }

  // Called with the first reported time of an episode (not 0, which can precede the
  // resume point being applied).
  function checkStartOfEpisode(id, currentTime) {
    if (startOverFor !== id) return;
    startOverFor = null;
    if (currentTime > RESUME_TOLERANCE_SECONDS) window.dispatchEvent(new CustomEvent('hrnd-start-over'));
  }

  // ---------- fullscreen across jumps ----------
  // The player's own fullscreen ends when the page reloads, and the browser only lets
  // a page go fullscreen again after a click or key press. The extension can make the
  // whole window fullscreen without one, and Hulu's player fills the window.

  const sendToBackground = (type) =>
    chrome.runtime.sendMessage({ type }).catch((err) => console.warn('[Random Episode]', err));

  function restoreFullscreenIfFlagged() {
    if (!sessionStorage.getItem(FULLSCREEN_FLAG)) return;
    sessionStorage.removeItem(FULLSCREEN_FLAG);
    if (!watchIdOf(location.href)) return;
    windowFullscreen = true;
    sendToBackground('enterFullscreen');
  }

  function leaveWindowFullscreen() {
    if (!windowFullscreen) return;
    windowFullscreen = false;
    sendToBackground('exitFullscreen');
  }

  // Esc normally leaves fullscreen; window fullscreen needs it done for it.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && windowFullscreen && !document.fullscreenElement) leaveWindowFullscreen();
    },
    true
  );

  // ---------- picking a random episode ----------

  // episodeId decides which series to shuffle. `auto` stays quiet for movies.
  async function goRandom(episodeId, { alsoExclude = [], auto = false } = {}) {
    if (jumping || !episodeId) return;
    jumping = true;
    try {
      const info = await seriesInfoFor(episodeId);
      if (!info) {
        if (!auto) toast('Random Episode: this video isn’t part of a series.');
        return;
      }
      const others = info.episodes.filter((id) => id !== episodeId && !alsoExclude.includes(id));
      if (!others.length) {
        toast('Random Episode: Hulu lists no other episodes for this series.');
        return;
      }
      const recent = new Set((await loadHistory())[info.seriesId]?.recent || []);
      const unplayed = others.filter((id) => !recent.has(id));
      const pool = unplayed.length ? unplayed : others;
      const next = pool[Math.floor(Math.random() * pool.length)];
      ownNavigationTo = next;
      toast('Random Episode: jumping to a random episode…');
      // The old page keeps running while the new one loads; don't let Hulu advance.
      document.getElementById(CONTENT_VIDEO_ID)?.pause();
      sessionStorage.setItem(START_OVER_FLAG, next);
      if (document.fullscreenElement || windowFullscreen) sessionStorage.setItem(FULLSCREEN_FLAG, '1');
      location.assign('/watch/' + next);
    } catch (err) {
      console.warn('[Random Episode]', err);
      // runtime.id disappears when the extension is reloaded or updated: this tab is
      // still running the old copy of the script, which can no longer use storage.
      toast(
        chrome.runtime?.id
          ? `Random Episode: couldn’t load the episode list (${err.message}).`
          : 'Random Episode: the extension was reloaded. Refresh this tab.',
        10000
      );
    } finally {
      if (!ownNavigationTo) jumping = false;
    }
  }

  // Load the list as soon as an episode opens, so the jump at the end is instant.
  function prefetch() {
    const id = watchIdOf(location.href);
    if (id && settings.enabled) {
      seriesInfoFor(id).catch((err) => console.warn('[Random Episode]', err));
    }
  }

  // ---------- playback tracking ----------
  // Media events don't bubble, but they can be caught in the capture phase on document,
  // which also survives Hulu swapping out the <video> element.

  // The duration is Infinity while streaming and becomes the real length only in the
  // last few seconds of the episode.
  const isEpisodeVideo = (v) =>
    v instanceof HTMLVideoElement && v.id === CONTENT_VIDEO_ID && v.duration >= MIN_EPISODE_SECONDS;

  function onEpisodeEnd(id) {
    if (endHandledFor === id || !settings.enabled || !settings.autoOnEnd) return;
    endHandledFor = id;
    goRandom(id, { auto: true });
  }

  document.addEventListener(
    'timeupdate',
    (e) => {
      const v = e.target;
      if (!isEpisodeVideo(v)) return;
      const id = watchIdOf(location.href);
      if (!id) return;
      playback = { id, progress: v.currentTime / v.duration, ended: false };
      if (v.currentTime > 0) checkStartOfEpisode(id, v.currentTime);
      // Counts as played once it actually starts, however it was opened.
      if (recordedFor !== id && v.currentTime > 0) {
        recordedFor = id;
        recordPlayed(id).catch((err) => console.warn('[Random Episode]', err));
      }
      if (!v.paused && v.duration - v.currentTime <= END_LEAD_SECONDS) onEpisodeEnd(id);
    },
    true
  );

  // Backup in case the video does reach its end.
  document.addEventListener(
    'ended',
    (e) => {
      if (!isEpisodeVideo(e.target)) return;
      const id = watchIdOf(location.href);
      if (!id) return;
      playback = { id, progress: 1, ended: true };
      onEpisodeEnd(id);
    },
    true
  );

  // ---------- UI: button + toast ----------

  let btn = null;
  let toastEl = null;
  let btnTimer = null;
  let toastTimer = null;

  function ensureStyles() {
    if (document.getElementById('hrnd-style')) return;
    const s = document.createElement('style');
    s.id = 'hrnd-style';
    s.textContent = `
      .hrnd-btn, .hrnd-toast {
        position: fixed; z-index: 2147483647; right: 24px;
        font: 600 14px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
        color: #fff; background: rgba(20, 20, 20, .82);
        border: 1px solid rgba(255, 255, 255, .25); border-radius: 999px;
        opacity: 0; pointer-events: none; transition: opacity .2s;
      }
      .hrnd-btn { bottom: 96px; padding: 10px 16px; cursor: pointer; }
      .hrnd-btn:hover { background: #1ce783; color: #000; }
      .hrnd-btn.hrnd-visible, .hrnd-btn:hover { opacity: 1; pointer-events: auto; }
      .hrnd-toast { bottom: 150px; padding: 10px 16px; max-width: 360px; border-radius: 12px; font-weight: 500; line-height: 1.3; }
      .hrnd-toast.hrnd-visible { opacity: 1; }
    `;
    document.documentElement.appendChild(s);
  }

  // In fullscreen only the fullscreen element's subtree is visible.
  function uiHost() {
    const fs = document.fullscreenElement;
    return fs && !(fs instanceof HTMLVideoElement) ? fs : document.body;
  }

  function toast(message, ms = 4000) {
    ensureStyles();
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'hrnd-toast';
    }
    toastEl.textContent = message;
    if (toastEl.parentElement !== uiHost()) uiHost().appendChild(toastEl);
    requestAnimationFrame(() => toastEl.classList.add('hrnd-visible'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('hrnd-visible'), ms);
  }

  function refreshUi() {
    const show = settings.enabled && settings.showButton && !!watchIdOf(location.href);
    if (!show) {
      if (btn) btn.remove();
      return;
    }
    ensureStyles();
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hrnd-btn';
      btn.textContent = '🎲 Random episode';
      btn.addEventListener('click', () => goRandom(watchIdOf(location.href)));
    }
    if (btn.parentElement !== uiHost()) uiHost().appendChild(btn);
    if (toastEl && toastEl.parentElement && toastEl.parentElement !== uiHost()) {
      uiHost().appendChild(toastEl);
    }
  }

  // Reveal the button on mouse movement, like Hulu's own player controls.
  document.addEventListener(
    'mousemove',
    () => {
      if (!btn || !btn.isConnected) return;
      btn.classList.add('hrnd-visible');
      clearTimeout(btnTimer);
      btnTimer = setTimeout(() => btn && btn.classList.remove('hrnd-visible'), 3000);
    },
    { passive: true }
  );
  document.addEventListener('fullscreenchange', () => {
    // Leaving the player's own fullscreen also leaves the window fullscreen around it.
    if (!document.fullscreenElement) leaveWindowFullscreen();
    refreshUi();
  });

  // ---------- SPA route handling ----------

  function onRouteChange(prevUrl, newUrl) {
    const prevId = watchIdOf(prevUrl);
    const newId = watchIdOf(newUrl);

    // Hulu advanced to another episode by itself after the previous one finished.
    // Shuffle the series that just finished, not whatever Hulu moved on to.
    if (
      settings.enabled && settings.autoOnEnd &&
      prevId && newId && prevId !== newId && newId !== ownNavigationTo &&
      playback.id === prevId && (playback.ended || playback.progress >= END_PROGRESS)
    ) {
      goRandom(prevId, { alsoExclude: [newId], auto: true });
    }

    playback = { id: null, progress: 0, ended: false };
    endHandledFor = null;
    recordedFor = null;
    // Closing the player (or leaving it some other way) ends the window fullscreen.
    if (!newId) leaveWindowFullscreen();
    refreshUi();
    prefetch();
  }

  function watchUrlChanges() {
    setInterval(() => {
      if (location.href === lastUrl) return;
      const prev = lastUrl;
      lastUrl = location.href;
      onRouteChange(prev, lastUrl);
    }, 500);
  }

  // ---------- init ----------

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (changes[k]) settings[k] = changes[k].newValue;
    }
    refreshUi();
  });

  (async () => {
    readStartOverFlag();
    // Version 1.0 stored episodes scraped from the page, including unrelated ones.
    await chrome.storage.local.remove('hrnd');
    await loadSettings();
    restoreFullscreenIfFlagged();
    refreshUi();
    prefetch();
    watchUrlChanges();
  })();
})();
