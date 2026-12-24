/*
 * SlopFilter: DOM layer for the LinkedIn feed.
 * Finds feed posts, pulls out their text, asks rules.js for a verdict and
 * collapses matching posts behind a thin bar. Nothing leaves the page.
 */
(() => {
  'use strict';

  const { classify, isFeedPath, mergeSettings, CATEGORIES } = globalThis.SlopRules;

  // LinkedIn's markup changes often; every selector lives here.
  const SEL = {
    post: '[componentkey^="expanded"][componentkey*="FeedType_"]',
    actor: '[role="group"]',
    body: '[data-testid="expandable-text-box"]',
    reactionButton: 'button[aria-label^="Reaction button state"]',
    controlMenu: 'button[aria-label^="Open control menu for post by "]',
    roleButton: '[role="button"]',
    sidebarAd: '[componentkey="MainFeedDesktopNav_feed_ad"]',
    sidebarGames: '[componentkey="feedRightNavGamesComponentRef"]',
    lazyWrapper: '[data-lazy-mount-id]',
    postImage: 'img[src*="/feedshare-shrink"], img[src*="/feedshare-image"], img[src*="/image-shrink"]',
    // "For you" and "Network" tabs. The last child of each is the loader that
    // fetches more posts (see content.css).
    feed: '[data-testid="mainFeed"], [data-testid="NetworkFeedListCollection"]',
  };

  let settings = mergeSettings();
  const hiddenBySig = new Map(); // sig -> category, for the popup's count
  let ready = false; // stored settings loaded; nothing is scanned before that
  let pending = new Set(); // new or changed posts to look at in the next scan
  let fullScan = true; // the next scan checks the whole page, not just `pending`
  let scheduled = false;
  let sweepTimer = 0;
  let wasOnFeed = null;

  const PAUSE_AFTER = 20; // hidden posts in a row before loading takes a rest
  const REST_FROM = 100; // no rests until the feed is this long; short feeds stay fast
  const REST_MS = [1500, 3000, 6000, 12000]; // rests get longer until a post is shown
  const AWAY_MS = 60000; // no input for this long: wait for the user to come back
  const SWEEP_MS = 1000; // at most one whole-page check per this interval

  // ---- text extraction ---------------------------------------------------

  const BLOCK = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE']);

  // textContent with line breaks kept (works while the post is display:none).
  function textWithBreaks(el) {
    let out = '';
    (function walk(node) {
      for (const n of node.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) out += n.textContent;
        else if (n.nodeType === Node.ELEMENT_NODE) {
          if (n.tagName === 'BR') out += '\n';
          else if (n.getAttribute('aria-hidden') === 'true' && n.tagName === 'SPAN' && !n.textContent.trim()) continue;
          else {
            const block = BLOCK.has(n.tagName);
            if (block) out += '\n';
            walk(n);
            if (block) out += '\n';
          }
        }
      }
    })(el);
    return out.replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function textNodes(el) {
    const out = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const t = n.textContent.replace(/\s+/g, ' ').trim();
      if (t && t !== '·') out.push(t);
    }
    return out;
  }

  function precedes(a, b) {
    return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function extract(root) {
    const reaction = root.querySelector(SEL.reactionButton);
    const h2 = root.querySelector('h2');
    const card = h2 ? h2.parentElement : root;
    const actor = card.querySelector(SEL.actor);

    // Header: blocks between the hidden "Feed post" h2 and the author block.
    // Modules (jobs, courses) have no author block: use their first line.
    let header = '';
    if (actor) {
      for (const child of card.children) {
        if (child === h2 || child.classList.contains('sf-bar')) continue;
        if (child.contains(actor)) break;
        header += ' ' + child.textContent;
      }
    } else {
      const first = textNodes(card).find((t) => t !== (h2 && h2.textContent.trim()));
      header = first || '';
    }
    header = header.replace(/\s+/g, ' ').trim();

    const labels = actor ? textNodes(actor) : [];

    let author = '';
    const menu = root.querySelector(SEL.controlMenu);
    if (menu) author = menu.getAttribute('aria-label').replace(/^Open control menu for post by /, '');
    else if (labels.length) author = labels[0];

    let notFollowing = false;
    if (actor) {
      for (const b of actor.querySelectorAll(SEL.roleButton)) {
        const t = b.textContent.trim();
        if (/^Follow\b/.test(t) || /^Invite .+ to connect/.test(t) || /^Connect$/.test(t)) {
          notFollowing = true;
          break;
        }
      }
    }

    // Body: the commentary boxes above the action bar (later ones are comments).
    const boxes = [...root.querySelectorAll(SEL.body)].filter((b) => !reaction || precedes(b, reaction));
    const body = boxes.map(textWithBreaks).join('\n\n');

    return {
      header,
      labels,
      author,
      body,
      notFollowing,
      // Everything above the action bar, for polls / courses. Lazy: only
      // needed when the post is (re)classified.
      get postText() {
        if (!reaction) return root.textContent;
        const range = document.createRange();
        range.setStart(root, 0);
        range.setEndBefore(reaction);
        return range.toString();
      },
    };
  }

  // The post's own picture: not avatars, link previews, documents or comments.
  function hasImage(root) {
    const reaction = root.querySelector(SEL.reactionButton);
    const img = root.querySelector(SEL.postImage);
    return !!img && (!reaction || precedes(img, reaction));
  }

  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // ---- collapse / reveal -------------------------------------------------

  function makeBar(root, verdict, author) {
    const bar = document.createElement('div');
    bar.className = 'sf-bar';
    bar.setAttribute('role', 'button');
    bar.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'sf-label';
    label.textContent = CATEGORIES[verdict.category] || verdict.category;

    const reason = document.createElement('span');
    reason.className = 'sf-reason';
    const showReason = verdict.reason && verdict.reason.toLowerCase() !== label.textContent.toLowerCase();
    reason.textContent = [showReason ? verdict.reason : '', author].filter(Boolean).join(' · ');

    const toggle = document.createElement('span');
    toggle.className = 'sf-toggle';
    toggle.textContent = 'Show';

    bar.append(label, reason, toggle);

    const flip = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const revealed = root.classList.toggle('sf-revealed');
      toggle.textContent = revealed ? 'Hide' : 'Show';
    };
    bar.addEventListener('click', flip);
    bar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') flip(e);
    });
    return bar;
  }

  // LinkedIn wraps each post in a lazy-mount container that keeps ~4px of
  // spacing even when the post is display:none; a run of removed posts leaves
  // a visible gap. Hide the wrapper too, but only if it holds just this post.
  function postWrapper(root) {
    const wrap = root.closest(SEL.lazyWrapper);
    return wrap && wrap.querySelectorAll(SEL.post).length === 1 ? wrap : null;
  }

  // Not querySelector(':scope > .sf-bar'): that walks the whole post on a miss.
  function findBar(root) {
    for (const child of root.children) if (child.classList.contains('sf-bar')) return child;
    return null;
  }

  // False when a LinkedIn re-render dropped our bar or class.
  function isIntact(root) {
    const applied = settings.mode === 'remove' ? root.classList.contains('sf-removed') : !!findBar(root);
    return applied === root.hasAttribute('data-sf-cat');
  }

  function unhide(root) {
    const wrap = postWrapper(root);
    if (wrap) wrap.classList.remove('sf-removed-wrap');
    root.classList.remove('sf-collapsed', 'sf-removed', 'sf-revealed');
    root.removeAttribute('data-sf-cat');
    root.removeAttribute('data-sf-reason');
    const bar = findBar(root);
    if (bar) bar.remove();
  }

  function cardColor(root) {
    const card = [...root.children].find((c) => !c.classList.contains('sf-bar'));
    const bg = card && getComputedStyle(card).backgroundColor;
    return bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : '';
  }

  function hide(root, verdict, author, color) {
    const remove = settings.mode === 'remove';
    const key = verdict.category + '|' + verdict.reason;
    const bar = findBar(root);
    if (remove) {
      // Nothing to click when the post is gone, so no bar.
      if (bar) bar.remove();
      root.classList.remove('sf-revealed');
    } else if (root.getAttribute('data-sf-reason') !== key || !bar) {
      if (bar) bar.remove();
      const fresh = makeBar(root, verdict, author);
      // Match the card colour so the bar fits light and dark themes.
      if (color) fresh.style.backgroundColor = color;
      root.prepend(fresh);
      root.classList.remove('sf-revealed');
    }
    root.setAttribute('data-sf-cat', verdict.category);
    root.setAttribute('data-sf-reason', key);
    root.classList.toggle('sf-collapsed', !remove);
    root.classList.toggle('sf-removed', remove);
    const wrap = postWrapper(root);
    if (wrap) wrap.classList.toggle('sf-removed-wrap', remove);
  }

  // ---- pacing the feed ---------------------------------------------------

  // Removed posts take no space, so LinkedIn's loader stays on screen and it
  // fetches nonstop, freezing the page. After a long run of hidden posts, hide
  // the loader for a moment, then carry on until there is something to show.
  // Collapsed posts take up space, so they don't need it.
  const passed = new WeakSet(); // posts already there when loading last resumed
  let rests = 0; // rests taken since the last visible post
  let restTimer = 0;
  let restOver = false;
  let lastActive = Date.now();

  // Hidden posts at the end of the feed: `run` since loading last resumed,
  // `total` since the last visible post (counted only once `run` is long enough).
  function hiddenRun(feed) {
    let run = 0;
    let total = 0;
    let counting = true;
    for (let item = feed.lastElementChild; item; item = item.previousElementSibling) {
      const post = item.querySelector(SEL.post);
      if (!post || !post.hasAttribute('data-sf-sig')) continue; // loader, or not filled in yet
      if (passed.has(post)) counting = false;
      if (!post.hasAttribute('data-sf-cat')) {
        if (counting) rests = 0; // found something new to show
        break;
      }
      if (counting) run++;
      else if (run < PAUSE_AFTER) break;
      total++;
    }
    return { run, total };
  }

  function resume() {
    const feed = document.querySelector(SEL.feed);
    if (feed) for (const post of feed.querySelectorAll(SEL.post)) passed.add(post);
    updatePause();
  }

  // Carry on after a rest, but only while someone is looking at the page.
  function resumeIfWatched() {
    if (!restOver || document.hidden || Date.now() - lastActive > AWAY_MS) return;
    rests++;
    resume();
  }

  function onActivity() {
    lastActive = Date.now();
    if (restOver) resumeIfWatched();
  }

  function makePauseBar() {
    const bar = document.createElement('div');
    bar.className = 'sf-pause';
    const label = document.createElement('span');
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = 'Check now';
    more.addEventListener('click', () => {
      rests = 0;
      resume();
    });
    bar.append(label, more);
    return bar;
  }

  function updatePause() {
    const feed = document.querySelector(SEL.feed);
    const active = feed && onFeed() && settings.enabled && settings.mode === 'remove';
    const { run, total } = active ? hiddenRun(feed) : { run: 0, total: 0 };
    const paused = run >= PAUSE_AFTER && feed.childElementCount >= REST_FROM;
    if (feed) feed.toggleAttribute('data-sf-paused', paused);

    let bar = document.querySelector('.sf-pause');
    if (bar && (!paused || bar.previousElementSibling !== feed)) {
      bar.remove();
      bar = null;
    }
    if (!paused) {
      clearTimeout(restTimer);
      restTimer = 0;
      restOver = false;
      return;
    }
    if (!restTimer) {
      restTimer = setTimeout(() => {
        restOver = true;
        resumeIfWatched();
      }, REST_MS[Math.min(rests, REST_MS.length - 1)]);
    }
    if (!bar) {
      bar = makePauseBar();
      feed.after(bar);
    }
    const text = total + ' posts hidden, still looking…';
    if (bar.firstChild.textContent !== text) bar.firstChild.textContent = text;
  }

  // ---- scanning ----------------------------------------------------------

  function onFeed() {
    return isFeedPath(location.pathname);
  }

  // Sidebar modules hidden along with their category.
  const WIDGETS = [
    { sel: SEL.sidebarAd, cat: 'promoted' },
    { sel: SEL.sidebarGames, cat: 'games' },
  ];

  // The visible card is a few single-child wrappers above the component.
  function widgetCard(el) {
    while (
      el.parentElement &&
      el.parentElement.children.length === 1 &&
      el.parentElement.tagName !== 'ASIDE' &&
      el.parentElement.closest('aside')
    ) {
      el = el.parentElement;
    }
    return el;
  }

  function hideWidgets() {
    for (const w of WIDGETS) {
      const off = onFeed() && settings.enabled && !!settings.categories[w.cat];
      for (const el of document.querySelectorAll(w.sel)) widgetCard(el).classList.toggle('sf-widget-hidden', off);
    }
  }

  function scan() {
    scheduled = false;
    const full = fullScan;
    const roots = full ? document.querySelectorAll(SEL.post) : pending;
    const changed = pending;
    fullScan = false;
    pending = new Set();
    if (full) hideWidgets();
    if (onFeed()) {
      if (settings.enabled) scanPosts(roots, changed);
      else for (const root of document.querySelectorAll('[data-sf-cat]')) unhide(root);
    } else showOpenedPost();
    updatePause();
    // Drop the records of our own edits, or each hidden post is scanned twice.
    observer.takeRecords();
  }

  // LinkedIn can add an opened post before it changes the address, so the post
  // may have been hidden as part of the feed. Leave posts in the feed alone.
  function showOpenedPost() {
    for (const root of document.querySelectorAll('[data-sf-cat]')) {
      if (root.closest(SEL.feed)) continue;
      hiddenBySig.delete(root.getAttribute('data-sf-sig'));
      root.removeAttribute('data-sf-sig');
      unhide(root);
    }
  }

  // A notification opens the feed with its post pinned first. The address names
  // the post, but nothing in the markup does, so go by position.
  function pinnedPost() {
    if (!new URLSearchParams(location.search).has('highlightedUpdateUrn')) return null;
    const feed = document.querySelector(SEL.feed);
    return feed && feed.querySelector(SEL.post);
  }

  function scanPosts(roots, changed) {
    const pinned = pinnedPost();
    const toHide = [];
    for (const root of roots) {
      if (!root.isConnected) continue;
      // Only look again at new posts, posts that changed, or lost their bar.
      const intact = isIntact(root);
      if (intact && root.hasAttribute('data-sf-sig') && !changed.has(root)) continue;

      const post = extract(root);
      // Skip shells LinkedIn hasn't filled in yet.
      if (!post.header && !post.body && !post.labels.length) continue;

      post.hasImage = hasImage(root);
      const sig = hash([post.header, post.labels.join('|'), post.body, post.hasImage].join('\u0001'));
      const oldSig = root.getAttribute('data-sf-sig');
      if (intact && oldSig === sig) continue;
      if (oldSig && oldSig !== sig) hiddenBySig.delete(oldSig);
      root.setAttribute('data-sf-sig', sig);

      const verdict = root === pinned ? null : classify(post, settings);
      if (verdict) {
        toHide.push({ root, verdict, author: post.author });
        hiddenBySig.set(sig, verdict.category);
      } else {
        if (root.hasAttribute('data-sf-cat') || !intact) unhide(root);
        hiddenBySig.delete(sig);
      }
    }
    // Read every colour before the first write: one style recalc, not one per post.
    if (settings.mode !== 'remove') for (const h of toHide) h.color = cardColor(h.root);
    for (const h of toHide) hide(h.root, h.verdict, h.author, h.color);
  }

  // Filter these posts at once. From onMutations this runs before the browser
  // paints, so a new post that gets hidden is never seen.
  function scanNow(posts) {
    if (!settings.enabled || !onFeed()) return;
    const set = new Set(posts);
    for (const post of set) pending.delete(post);
    scanPosts(set, set);
    updatePause();
    observer.takeRecords();
  }

  function schedule() {
    if (scheduled || !ready) return;
    scheduled = true;
    if ('requestIdleCallback' in window) requestIdleCallback(scan, { timeout: 400 });
    else setTimeout(scan, 150);
  }

  function scheduleFull() {
    fullScan = true;
    schedule();
  }

  // Safety net for changes onMutations can't attribute to a post, such as
  // LinkedIn setting a componentkey or wiping our class after insertion.
  function scheduleSweep() {
    if (sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = 0;
      if (settings.enabled && onFeed()) scheduleFull();
    }, SWEEP_MS);
  }

  function rescanAll() {
    hiddenBySig.clear();
    for (const root of document.querySelectorAll('[data-sf-sig]')) root.removeAttribute('data-sf-sig');
    scheduleFull();
  }

  const WIDGET_SEL = WIDGETS.map((w) => w.sel).join(',');
  const WANTED = SEL.post + ',' + WIDGET_SEL;

  function onMutations(mutations) {
    if (!ready) return;
    const feed = onFeed();
    if (feed !== wasOnFeed) {
      wasOnFeed = feed;
      scheduleFull();
      return;
    }
    if (!feed || !settings.enabled) return;

    const seen = new Set();
    for (const m of mutations) {
      if (!seen.has(m.target)) {
        seen.add(m.target);
        const root = m.target.closest && m.target.closest(SEL.post);
        if (root) pending.add(root);
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        if (n.matches(WANTED)) found(n);
        if (n.firstElementChild) for (const el of n.querySelectorAll(WANTED)) found(el);
      }
    }
    // Posts already filtered once can wait for an idle moment.
    const fresh = [...pending].filter((post) => !post.hasAttribute('data-sf-sig'));
    if (fresh.length) scanNow(fresh);
    if (pending.size || fullScan) schedule();
    scheduleSweep();
  }

  function found(el) {
    if (el.matches(WIDGET_SEL)) fullScan = true;
    else pending.add(el);
  }

  // ---- wiring ------------------------------------------------------------

  chrome.storage.sync.get(null, (stored) => {
    settings = mergeSettings(stored);
    ready = true;
    wasOnFeed = onFeed();
    scheduleFull();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    chrome.storage.sync.get(null, (stored) => {
      settings = mergeSettings(stored);
      if (ready) rescanAll();
    });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.type === 'sf:stats') {
      const byCategory = {};
      for (const cat of hiddenBySig.values()) byCategory[cat] = (byCategory[cat] || 0) + 1;
      reply({ onFeed: onFeed(), total: hiddenBySig.size, byCategory });
    }
  });

  for (const type of ['pointermove', 'wheel', 'scroll', 'keydown', 'touchstart']) {
    addEventListener(type, onActivity, { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) onActivity();
  });

  const observer = new MutationObserver(onMutations);
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
