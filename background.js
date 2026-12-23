// Hulu Random Episode - background service worker.
//
// Puts a Hulu tab's window into fullscreen after a random jump, and back afterwards.
// Unlike the player's own fullscreen, window fullscreen doesn't need a click first.

const prevStateKey = (windowId) => `prevWindowState:${windowId}`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function enterFullscreen(windowId) {
  // The old page's fullscreen may still be closing when the new page asks.
  let win = await chrome.windows.get(windowId);
  for (let i = 0; i < 5 && win.state === 'fullscreen'; i++) {
    await delay(300);
    win = await chrome.windows.get(windowId);
  }
  if (win.state === 'fullscreen') return;
  await chrome.storage.session.set({ [prevStateKey(windowId)]: win.state });
  await chrome.windows.update(windowId, { state: 'fullscreen' });
}

async function exitFullscreen(windowId) {
  const key = prevStateKey(windowId);
  const { [key]: prev } = await chrome.storage.session.get(key);
  await chrome.storage.session.remove(key);
  const win = await chrome.windows.get(windowId);
  if (win.state === 'fullscreen') {
    await chrome.windows.update(windowId, { state: prev || 'maximized' });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const windowId = sender.tab?.windowId;
  const handler = { enterFullscreen, exitFullscreen }[msg?.type];
  if (windowId === undefined || !handler) return false;
  handler(windowId)
    .then(() => sendResponse({ ok: true }))
    .catch((err) => sendResponse({ ok: false, error: String(err) }));
  return true;
});

chrome.windows.onRemoved.addListener((windowId) => {
  chrome.storage.session.remove(prevStateKey(windowId));
});
