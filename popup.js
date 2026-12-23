const DEFAULTS = { enabled: true, autoOnEnd: true, showButton: true };
const HISTORY_KEY = 'recentEpisodes';
const $ = (id) => document.getElementById(id);

function render(settings) {
  $('enabled').checked = settings.enabled;
  $('autoOnEnd').checked = settings.autoOnEnd;
  $('showButton').checked = settings.showButton;
  $('options').classList.toggle('disabled', !settings.enabled);
  $('state').textContent = settings.enabled ? 'Active on hulu.com' : 'Paused — Hulu plays normally';
}

async function loadHistory() {
  const { [HISTORY_KEY]: history = {} } = await chrome.storage.local.get(HISTORY_KEY);
  return history;
}

async function forget(seriesId) {
  const history = await loadHistory();
  delete history[seriesId];
  await chrome.storage.local.set({ [HISTORY_KEY]: history });
}

async function renderHistory() {
  const history = await loadHistory();
  const entries = Object.entries(history)
    .filter(([, s]) => s.recent.length)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt);

  const list = $('historyList');
  list.replaceChildren(
    ...entries.map(([seriesId, s]) => {
      const li = document.createElement('li');
      const text = document.createElement('div');
      text.className = 'series';
      const name = document.createElement('div');
      name.className = 'series-name';
      name.textContent = s.name;
      name.title = s.name;
      const count = document.createElement('div');
      count.className = 'series-count';
      count.textContent = `${s.recent.length} episode${s.recent.length === 1 ? '' : 's'} remembered`;
      text.append(name, count);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Forget';
      btn.title = `Let any ${s.name} episode be picked again`;
      btn.addEventListener('click', () => forget(seriesId));
      li.append(text, btn);
      return li;
    })
  );
  $('historyEmpty').hidden = entries.length > 0;
  $('forgetAll').hidden = entries.length === 0;
}

async function init() {
  render({ ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) });
  renderHistory();

  for (const key of Object.keys(DEFAULTS)) {
    $(key).addEventListener('change', async () => {
      await chrome.storage.sync.set({ [key]: $(key).checked });
      render({ ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) });
    });
  }

  $('forgetAll').addEventListener('click', () => chrome.storage.local.remove(HISTORY_KEY));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[HISTORY_KEY]) renderHistory();
  });
}

init();
