'use strict';

const { CATEGORIES, mergeSettings } = globalThis.SlopRules;

const CATEGORY_ROWS = [
  ['promoted', 'Promoted posts and sidebar ads'],
  ['suggested', "Suggested posts from people you don't follow"],
  ['secondhand', '“X likes this”, “X commented on this”, reposts'],
  ['followed', 'Posts from people your connections follow'],
  ['bait', 'Engagement bait, broetry, hashtag spam'],
  ['selfpromo', 'Career stories and announcements about the author'],
  ['images', 'Every post with a picture, charts and diagrams too'],
  ['polls', 'Polls'],
  ['games', 'Puzzle-score posts and the sidebar games card'],
  ['jobs', '“Jobs recommended for you” modules'],
  ['learning', 'LinkedIn Learning courses'],
];

const SENSITIVITY_HINT = {
  low: 'Only blatant asks like “Comment YES and I’ll send it”.',
  normal: 'Clear calls to action, “Agree?”, broetry, emoji listicles.',
  high: 'Also catches milder hooks such as “Thoughts?” and 👇.',
};

const $ = (id) => document.getElementById(id);
let settings = mergeSettings();

function save(patch) {
  settings = mergeSettings({ ...settings, ...patch });
  chrome.storage.sync.set(settings);
  render();
}

function renderCategories() {
  const box = $('categories');
  box.textContent = '';
  for (const [key, text] of CATEGORY_ROWS) {
    const row = document.createElement('label');
    row.className = 'row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !!settings.categories[key];
    input.addEventListener('change', () =>
      save({ categories: { ...settings.categories, [key]: input.checked } })
    );
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = CATEGORIES[key];
    const desc = document.createElement('span');
    desc.className = 'desc';
    desc.textContent = text;
    const words = document.createElement('span');
    words.className = 'words';
    words.append(name, desc);
    row.append(input, words);
    box.append(row);
  }
}

function renderSegmented(id, value) {
  for (const b of $(id).querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.value === value);
    b.setAttribute('aria-pressed', String(b.dataset.value === value));
  }
}

function render() {
  $('enabled').checked = settings.enabled;
  document.body.classList.toggle('off', !settings.enabled);
  renderCategories();
  renderSegmented('sensitivity', settings.sensitivity);
  renderSegmented('mode', settings.mode);
  $('sensitivityHint').textContent = SENSITIVITY_HINT[settings.sensitivity] || '';
  if (document.activeElement !== $('keywords')) $('keywords').value = settings.keywords.join('\n');
  if (document.activeElement !== $('allowAuthors')) $('allowAuthors').value = settings.allowAuthors.join('\n');
}

function linesOf(text) {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function wireTextarea(id) {
  let t;
  $(id).addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => save({ [id]: linesOf($(id).value) }), 400);
  });
  $(id).addEventListener('blur', () => save({ [id]: linesOf($(id).value) }));
}

async function loadStats() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const show = (total, label, rows) => {
    $('total').textContent = total;
    $('totalLabel').textContent = label;
    const ul = $('breakdown');
    ul.textContent = '';
    for (const [cat, n] of rows) {
      const li = document.createElement('li');
      li.dataset.cat = cat;
      li.textContent = `${CATEGORIES[cat] || cat} · ${n}`;
      ul.append(li);
    }
  };
  if (!tab || !tab.id) return show('–', 'open your LinkedIn feed', []);
  try {
    const stats = await chrome.tabs.sendMessage(tab.id, { type: 'sf:stats' });
    if (!stats || !stats.onFeed) return show('–', 'open your LinkedIn feed', []);
    const rows = Object.entries(stats.byCategory).sort((a, b) => b[1] - a[1]);
    show(stats.total, stats.total === 1 ? 'post hidden on this page' : 'posts hidden on this page', rows);
  } catch {
    show('–', 'open your LinkedIn feed', []);
  }
}

$('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
for (const id of ['sensitivity', 'mode']) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) save({ [id]: b.dataset.value });
  });
}
wireTextarea('keywords');
wireTextarea('allowAuthors');

chrome.storage.sync.get(null, (stored) => {
  settings = mergeSettings(stored);
  render();
});
loadStats();
setInterval(loadStats, 1500);
