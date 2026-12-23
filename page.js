// Hulu Random Episode - runs in the page's own JavaScript world (see manifest.json).
//
// Hulu's player lives in the page, out of reach of the extension's content script, and
// it only seeks properly through its own API: setting the <video>'s currentTime on an
// episode that resumed part-way stalls, because only the video from the resume point on
// has been loaded.

window.addEventListener('hrnd-start-over', () => {
  try {
    window.DashPlayer.getSitePlayer().seek(0);
  } catch (err) {
    console.warn('[Random Episode] could not restart the episode from the beginning', err);
  }
});
