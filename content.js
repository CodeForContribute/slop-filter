/*
 * Slop Filter: DOM layer for the LinkedIn feed.
 * Finds feed posts, pulls out their text, asks rules.js for a verdict and
 * collapses matching posts behind a thin bar. Nothing leaves the page.
 */
(() => {
  'use strict';

  const { classify, mergeSettings, CATEGORIES } = globalThis.SlopRules;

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
  };

  let settings = mergeSettings();
  const hiddenBySig = new Map(); // sig -> category, for the popup's count
  let dirtyRoots = new Set(); // posts with DOM changes since the last scan
  let scheduled = false;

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

    // Everything above the action bar, for polls / courses.
    let postText;
    if (reaction) {
      const range = document.createRange();
      range.setStart(root, 0);
      range.setEndBefore(reaction);
      postText = range.toString();
    } else {
      postText = root.textContent;
    }

    return { header, labels, author, body, postText, notFollowing };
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

  function unhide(root) {
    const wrap = postWrapper(root);
    if (wrap) wrap.classList.remove('sf-removed-wrap');
    root.classList.remove('sf-collapsed', 'sf-removed', 'sf-revealed');
    root.removeAttribute('data-sf-cat');
    root.removeAttribute('data-sf-reason');
    const bar = root.querySelector(':scope > .sf-bar');
    if (bar) bar.remove();
  }

  function hide(root, verdict, author) {
    const key = verdict.category + '|' + verdict.reason;
    const bar = root.querySelector(':scope > .sf-bar');
    if (root.getAttribute('data-sf-reason') !== key || !bar) {
      if (bar) bar.remove();
      const card = root.firstElementChild;
      const fresh = makeBar(root, verdict, author);
      // Match the card colour so the bar fits light and dark themes.
      if (card) {
        const bg = getComputedStyle(card).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)') fresh.style.backgroundColor = bg;
      }
      root.prepend(fresh);
      root.classList.remove('sf-revealed');
    }
    root.setAttribute('data-sf-cat', verdict.category);
    root.setAttribute('data-sf-reason', key);
    root.classList.toggle('sf-collapsed', settings.mode !== 'remove');
    root.classList.toggle('sf-removed', settings.mode === 'remove');
    const wrap = postWrapper(root);
    if (wrap) wrap.classList.toggle('sf-removed-wrap', settings.mode === 'remove');
  }

  // ---- scanning ----------------------------------------------------------

  function onFeed() {
    return location.pathname.startsWith('/feed');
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
    hideWidgets();
    const dirty = dirtyRoots;
    dirtyRoots = new Set();
    if (!onFeed()) return;

    for (const root of document.querySelectorAll(SEL.post)) {
      const hasBar = !!root.querySelector(':scope > .sf-bar');
      const marked = root.hasAttribute('data-sf-cat');
      // Only look again at new posts, posts that changed, or lost their bar.
      if (root.hasAttribute('data-sf-sig') && !dirty.has(root) && marked === hasBar) continue;

      const post = extract(root);
      // Skip shells LinkedIn hasn't filled in yet.
      if (!post.header && !post.body && !post.labels.length) continue;

      const sig = hash(post.header + '\u0001' + post.labels.join('|') + '\u0001' + post.body);
      if (root.getAttribute('data-sf-sig') === sig && marked === hasBar) continue;
      root.setAttribute('data-sf-sig', sig);

      const verdict = classify(post, settings);
      if (verdict) {
        hide(root, verdict, post.author);
        hiddenBySig.set(sig, verdict.category);
      } else {
        if (marked || hasBar) unhide(root);
        hiddenBySig.delete(sig);
      }
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    if ('requestIdleCallback' in window) requestIdleCallback(scan, { timeout: 400 });
    else setTimeout(scan, 150);
  }

  function rescanAll() {
    hiddenBySig.clear();
    for (const root of document.querySelectorAll('[data-sf-sig]')) root.removeAttribute('data-sf-sig');
    schedule();
  }

  // ---- wiring ------------------------------------------------------------

  chrome.storage.sync.get(null, (stored) => {
    settings = mergeSettings(stored);
    schedule();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    chrome.storage.sync.get(null, (stored) => {
      settings = mergeSettings(stored);
      rescanAll();
    });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.type === 'sf:stats') {
      const byCategory = {};
      for (const cat of hiddenBySig.values()) byCategory[cat] = (byCategory[cat] || 0) + 1;
      reply({ onFeed: onFeed(), total: hiddenBySig.size, byCategory });
    }
  });

  new MutationObserver((mutations) => {
    for (const m of mutations) {
      const el = m.target.nodeType === Node.ELEMENT_NODE ? m.target : m.target.parentElement;
      const root = el && el.closest(SEL.post);
      if (root) dirtyRoots.add(root);
    }
    schedule();
  }).observe(document.documentElement, { childList: true, subtree: true });
  schedule();
})();
