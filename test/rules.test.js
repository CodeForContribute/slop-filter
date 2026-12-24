// Run: node --test test/
// Fixtures are made up but shaped like what content.js extracts from the
// live feed (header line, author-block labels, body with line breaks).
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, isFeedPath, baitScore, selfPromoScore, DEFAULTS } = require('../rules.js');

const post = (o) => ({
  header: '',
  labels: ['Asha Rao', 'Follow', '3h'],
  author: 'Asha Rao',
  body: '',
  postText: '',
  notFollowing: false,
  ...o,
});
const cat = (p, s) => (classify(p, s) || {}).category || null;

// ---- things that must be hidden ----------------------------------------

test('promoted label in the author block', () => {
  const p = post({ header: 'Omar N follows this page', labels: ['Acme Corp', 'Follow Acme Corp', 'Follow', 'Promoted', '363,068 followers'] });
  assert.equal(cat(p), 'promoted');
});

test('"Promoted by X" on a thought-leader ad', () => {
  assert.equal(cat(post({ labels: ['Jane Roe', 'Promoted by Globex'] })), 'promoted');
});

test('"Promoted by" split across text nodes, as in the live feed', () => {
  const v = classify(post({ labels: ['Jane Roe', 'Follow Jane Roe', 'Follow', 'Promoted by', 'Globex', 'President at Globex'], notFollowing: true }));
  assert.deepEqual(v, { category: 'promoted', reason: 'Promoted by Globex' });
});

test('secondhand headers', () => {
  for (const header of [
    'Mira Q likes this',
    'Theo B and Lina V like this',
    'Omar N follows this page',
    'Felix W supports this',
    'Neha celebrates this',
    'Arun finds this insightful',
    'Priya commented on this',
    'Dev reposted this',
  ]) {
    assert.equal(cat(post({ header })), 'secondhand', header);
  }
});

test('"Followed by X" shows by default and has its own switch', () => {
  const p = post({ header: 'Followed by Ines P', body: 'A plain post about databases.', notFollowing: true });
  assert.equal(cat(p), null);
  assert.equal(cat(p, { categories: { secondhand: true } }), null); // settings saved before the split
  assert.equal(cat(p, { categories: { followed: true, secondhand: false } }), 'followed');
});

test('"Followed by X" posts still go through the other filters', () => {
  const header = 'Followed by Ines P';
  assert.equal(cat(post({ header, labels: ['Acme', 'Promoted'] })), 'promoted');
  assert.equal(cat(post({ header, body: 'Meetings need an agenda.\n\nAgree?' })), 'bait');
  assert.equal(cat(post({ header: 'Followed by Ines P and Theo B likes this' })), 'secondhand');
});

test('jobs module', () => {
  const p = post({ header: 'Jobs recommended for you', labels: [], author: '', postText: 'Jobs recommended for you Staff Software Engineer' });
  assert.equal(cat(p), 'jobs');
});

test('poll', () => {
  const p = post({
    body: 'Which language should a new grad learn first?',
    postText: 'Which language should a new grad learn first? Go Rust Python Java 1,204 votes • 3d left',
  });
  assert.equal(cat(p), 'polls');
});

test('game score share', () => {
  assert.equal(cat(post({ body: 'Queens #412 | 0:32 👑\nFirst 🏅 of my connections\nlnkd.in/queens.' })), 'games');
});

test('LinkedIn Learning course', () => {
  const p = post({ body: 'Just finished this course!', postText: 'Just finished this course! Course from LinkedIn Learning' });
  assert.equal(cat(p), 'learning');
});

test('comment-to-get bait', () => {
  const body = 'I built a 40-page system design guide.\n\nComment "GUIDE" and I\'ll send it to you.\n\n♻️ Repost to help your network.';
  assert.equal(cat(post({ body })), 'bait');
});

test('"Agree?" on its own line', () => {
  assert.equal(cat(post({ body: 'Meetings should have an agenda or be cancelled.\n\nAgree?' })), 'bait');
});

test('broetry', () => {
  const body = [
    'Monday: the build broke.',
    'Tuesday: I fixed it.',
    'Wednesday: it broke again.',
    'Thursday: I read the logs.',
    'Friday: I found the bug.',
    'It was a typo.',
    'One character.',
    'Three days.',
    'I learned patience.',
    'I learned humility.',
    'Never stop learning.',
    'Let that sink in.',
  ].join('\n\n');
  const v = classify(post({ body }));
  assert.equal(v.category, 'bait');
  assert.match(v.reason, /broetry/);
});

test('emoji listicle with hashtags', () => {
  const body = [
    '7 habits of top engineers:',
    '✅ They write things down',
    '✅ They ask why',
    '✅ They ship small',
    '✅ They read code',
    '✅ They sleep',
    '#engineering #career #growth #leadership #ai #tech',
  ].join('\n');
  assert.equal(cat(post({ body })), 'bait');
});

test('long arrow-bullet buzzword list', () => {
  const items = ['CDN', 'Caching', 'Sharding', 'Queueing', 'Replication', 'Partitioning', 'API Gateway', 'Rate Limiting', 'CAP Theorem', 'Microservices', 'Load Balancing', 'Fault Tolerance'];
  const body = "If you're still failing system design interviews, your fundamentals are weak.\n\nScaling & Architecture\n" + items.map((i) => '↬ ' + i).join('\n');
  const v = classify(post({ body }));
  assert.equal(v.category, 'bait');
  assert.match(v.reason, /listicle/);
});

test('"DM me or email me" is not a keyword ask', () => {
  const body = 'We are hiring two backend engineers in Bengaluru. DM me or email me if you want to chat about the role.';
  assert.equal(baitScore(body).score, 0);
  assert.ok(baitScore('Want the template? DM me "TEMPLATE".').score >= 2);
});

test('thrilled to announce + follow for more', () => {
  const body = "I'm thrilled to announce that I've joined Acme as Staff Engineer!\n\nFollow me for more career tips.";
  assert.equal(cat(post({ body })), 'bait');
});

test('suggested: no header and a Follow button', () => {
  const p = post({ body: 'A plain post about databases and indexing strategies.', notFollowing: true });
  const v = classify(p);
  assert.equal(v.category, 'suggested');
  assert.match(v.reason, /Asha Rao/);
});

test('custom keyword', () => {
  const p = post({ body: 'Our new crypto airdrop is live', postText: 'Our new crypto airdrop is live' });
  assert.equal(cat(p, { keywords: ['airdrop'] }), 'custom');
});

test('self-promotion', () => {
  for (const body of [
    'Happy to share that I am starting a new position as Staff Engineer at Acme!',
    "I'm joining Acme as a Senior Engineer.",
    'Getting into Acme was a dream.\nLeaving it was never part of the plan.',
    'Today was my last day at Acme. So many memories.',
    'I got promoted to Principal Engineer this week.',
  ]) {
    assert.equal(cat(post({ body })), 'selfpromo', body);
  }
});

test('a single career remark is not enough', () => {
  assert.equal(cat(post({ body: 'Getting into Acme was a dream.\nIt taught me a lot about people.' })), null);
});

test('image posts', () => {
  const p = post({ body: 'The state of software engineering in 2026.', hasImage: true });
  assert.equal(cat(p), 'images');
  assert.equal(cat(p, { allowAuthors: ['asha rao'] }), null);
  assert.equal(cat(p, { categories: { images: false } }), null);
});

// ---- things that must stay -------------------------------------------

test('plain update from someone you follow', () => {
  const body = 'We shipped the new storage engine today. Write amplification is down 40% and compaction stalls are gone. Notes and benchmarks in the repo.';
  assert.equal(cat(post({ body })), null);
});

test('long thoughtful post with one "Thoughts?" stays at normal sensitivity', () => {
  const body = [
    'Our team moved the billing service from cron jobs to a proper queue last quarter.',
    'The hardest part was not the code but agreeing on what "exactly once" should mean for invoices.',
    'We ended up with idempotency keys on every write and a nightly reconciliation job that compares ledgers.',
    'Incidents dropped from about one a week to one in two months, and on-call is quieter.',
    'I suspect most teams could get the same result with far less tooling than they expect.',
    'Thoughts?',
  ].join('\n\n');
  assert.equal(cat(post({ body })), null);
  assert.equal(cat(post({ body }), { sensitivity: 'high' }), 'bait');
});

test('numbered reading list with links is not broetry', () => {
  const body = [
    'A handful of old papers explain most of the boxes we draw on whiteboards today.',
    'These are the 10 papers I would read first:',
    '1. The Google File System (2003)',
    'Teaches you chunking, replication and how a single-master design still scaled.',
    'https://lnkd.in/abc',
    '2. MapReduce (2004)',
    'Teaches you batch processing across thousands of machines.',
    'https://lnkd.in/def',
    '3. Bigtable (2006)',
    'Teaches you wide-column storage, SSTables and tablets.',
    'https://lnkd.in/ghi',
    '4. Spanner (2012)',
    'Teaches you global transactions and TrueTime.',
    'https://lnkd.in/jkl',
  ].join('\n');
  assert.equal(cat(post({ body })), null);
});

test('repost with your own words has no secondhand header', () => {
  const p = post({ body: 'Great write-up from our infra team on how we cut p99 latency in half. Worth a read.\n\nWe rebuilt the cache layer.' });
  assert.equal(cat(p), null);
});

test('company post with a few hashtags stays', () => {
  const body = 'We are opening a new office in Pune next month, with roles across engineering and design.\n\n#hiring #pune #engineering';
  assert.equal(cat(post({ body })), null);
});

test('sharing work rather than oneself is not self-promotion', () => {
  for (const body of [
    'Excited to share our new paper on vector search.',
    'We are happy to announce version 2.0 of our storage engine.',
    'The next chapter covers B-trees. Source code is on github.com/acme/btree.',
    'I left the default page size and latency doubled. Here is the benchmark.',
    'We are hiring two backend engineers to join the storage team.',
  ]) {
    assert.equal(selfPromoScore(body).score, 0, body);
    assert.equal(cat(post({ body })), null, body);
  }
});

// ---- settings ----------------------------------------------------------

test('category switched off', () => {
  const p = post({ header: 'Mira Q likes this' });
  assert.equal(cat(p, { categories: { secondhand: false } }), null);
});

test('master switch off', () => {
  assert.equal(cat(post({ labels: ['Promoted'] }), { enabled: false }), null);
});

test('never-hide author wins', () => {
  const p = post({ header: 'Mira Q likes this', author: 'Asha Rao' });
  assert.equal(cat(p, { allowAuthors: ['asha rao'] }), null);
});

test('sensitivity thresholds are ordered', () => {
  const body = 'Unpopular opinion: standups are mostly theatre.';
  assert.equal(baitScore(body).score, 2);
  assert.equal(cat(post({ body }), { sensitivity: 'high' }), 'bait');
  assert.equal(cat(post({ body }), { sensitivity: 'normal' }), null);
});

test('defaults have every category but "Followed by" on, and remove posts completely', () => {
  const off = Object.keys(DEFAULTS.categories).filter((c) => !DEFAULTS.categories[c]);
  assert.deepEqual(off, ['followed']);
  assert.equal(DEFAULTS.mode, 'remove');
});

test('runs on the feed but not on a single opened post', () => {
  for (const p of ['/feed', '/feed/', '/feed/foryou/', '/feed/network/']) assert.equal(isFeedPath(p), true, p);
  for (const p of [
    '/feed/update/urn:li:share:123/',
    '/feed/update/urn:li:activity:123',
    '/feed/update',
    '/in/someone/recent-activity/all/',
    '/feedback/',
    '/sharing/compose',
  ]) {
    assert.equal(isFeedPath(p), false, p);
  }
});
