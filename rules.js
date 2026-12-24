/*
 * Slop Filter: pure classifier. No DOM access, so it runs in the content
 * script and in Node tests alike.
 *
 * classify(post, settings) -> { category, reason } | null
 *
 * post = {
 *   header:       social-context line above the author ("Asha likes this"), or "" if none
 *   labels:       short text bits from the author block (["Promoted"], ["3h"], ...)
 *   author:       author display name
 *   body:         post commentary, with "\n" line breaks
 *   postText:     every bit of text in the post above the action bar (no comments)
 *   notFollowing: true when the author block shows a Follow / Connect button
 * }
 */
(function (root) {
  'use strict';

  const CATEGORIES = {
    promoted: 'Promoted',
    suggested: 'Suggested',
    secondhand: 'Secondhand activity',
    followed: 'Followed by',
    bait: 'Engagement bait',
    polls: 'Poll',
    games: 'Game',
    jobs: 'Jobs module',
    learning: 'Course / learning',
    custom: 'Your keyword',
  };

  const DEFAULTS = {
    enabled: true,
    mode: 'remove', // 'remove' (gone) | 'collapse' (thin bar you can click to reveal)
    sensitivity: 'normal', // 'low' | 'normal' | 'high'
    categories: {
      promoted: true,
      suggested: true,
      secondhand: true,
      followed: false, // often the only posts left, so shown unless switched on
      bait: true,
      polls: true,
      games: true,
      jobs: true,
      learning: true,
    },
    keywords: [],
    allowAuthors: [],
  };

  // Score needed to call a post engagement bait.
  const BAIT_THRESHOLD = { low: 5, normal: 3, high: 2 };

  // ---- label / header patterns ------------------------------------------

  // "Promoted by" and the sponsor's name are separate text nodes in the feed.
  const PROMOTED_LABEL = /^(promoted|promoted by( .+)?|sponsored)$/i;
  const SUGGESTED_LABEL = /^(suggested|suggested for you|recommended for you)$/i;

  const SECONDHAND_HEADER = new RegExp(
    [
      '\\b(likes?|liked|loves?|loved|supports?|supported|celebrates?|celebrated) this$',
      '\\bfinds? this (insightful|funny|interesting|curious)$',
      '\\b(commented|replied) on this$',
      '\\breposted this$',
      '\\bfollows? this (page|person|company)$',
      '\\bfollows .+$',
      '\\bis following .+$',
      '\\bwas mentioned in this$',
      '\\bcontributed to this$',
    ].join('|'),
    'i'
  );

  // A post from someone you don't follow, but your connections do.
  const FOLLOWED_HEADER = /^followed by .+$/i;

  // Module titles LinkedIn renders as feed items.
  const JOBS_HEADER =
    /^(jobs recommended for you|recommended jobs?|jobs you may be interested in|jobs for you|hiring in your network|top job picks for you)/i;
  const LEARNING_HEADER =
    /^(courses? (for you|recommended for you)|recommended courses?|linkedin learning|popular courses?)/i;
  const GAMES_HEADER = /^(today'?s (puzzles?|games?)|play (games|today)|games (for you|on linkedin))/i;

  const GAME_NAMES = '(queens|tango|zip|pinpoint|crossclimb|mini sudoku|patches)';
  const GAME_SCORE = new RegExp('\\b' + GAME_NAMES + '\\s*(no\\.?\\s*)?#\\s*\\d+', 'i');
  const GAME_LINK = /lnkd\.in\/(queens|tango|zip|pinpoint|crossclimb|minisudoku|patches)\b/i;

  const POLL_VOTES = /\b\d[\d,.]*\s*[kKmM]?\s+votes?\b/;
  const POLL_MARKER =
    /\b(\d+\s*(w|d|h|wk|wks|weeks?|days?|hours?)\s+left|poll (closed|ended)|show results|view results|you can see how people vote)\b/i;

  const LEARNING_TEXT = /\b(linkedin learning|add to my learning|course from linkedin learning)\b/i;

  // ---- engagement bait ---------------------------------------------------

  // [weight, regex, label]: label is shown in the bar; null shows the match.
  const BAIT_PHRASES = [
    // Strong calls to action
    [3, /\bcomment\s+["'“”‘’]?[a-z0-9]{2,15}["'“”‘’]?\s+(below|and|to (get|receive)|for (the|my|a)|if you)/i, null],
    [3, /\b(type|drop|write)\s+["'“”‘’]?(yes|me|interested|[a-z]{2,10})["'“”‘’]?\s+(in|below)\b.{0,20}\bcomments?\b/i, null],
    [3, /♻️|\b(repost|reshare)\s+(this|if|to help|so)\b/i, '“Repost this” ask'],
    [3, /\bfollow\s+(me|@?[\w.]+)\s+for\s+(more|daily)\b/i, null],
    [3, /\b(like|comment|react|share)\s+if\s+you\b/i, null],
    [3, /\bsave (this|it) (post )?(for later|now)\b|\bbookmark this\b/i, null],
    [3, /^\s*agree\s*\??\s*[🤔👇]*\s*$/im, '“Agree?”'],
    [3, /\bhit (the )?(🔔|bell|follow)\b/i, null],
    [2, /\bp\.?s\.?\b.{0,60}\b(follow|repost|comment|dm me|subscribe)\b/i, '“P.S. follow/repost” hook'],
    // Medium: formulaic hooks
    [2, /^\s*(thoughts|what do you think|am i wrong|would you agree|do you agree|who else)\s*\??\s*[🤔👇]*\s*$/im, null],
    [2, /\blet that sink in\b/i, null],
    [2, /\bread (that|it) again\b/i, null],
    [2, /\bunpopular opinion\b/i, null],
    [2, /\bhot take\b/i, null],
    [2, /\bstop scrolling\b/i, null],
    [2, /\bnobody (is talking|talks) about\b/i, null],
    [2, /\b(i'?m|i am)\s+(so\s+)?(thrilled|humbled|beyond excited|super excited|honou?red|delighted|over the moon)\s+to\s+(announce|share)\b/i, null],
    [2, /\bhere'?s what (i|it) (learned|taught me)\b/i, null],
    [2, /\bthis (changes|changed) everything\b/i, null],
    [2, /\bmost people (don'?t|won'?t|never|will never)\b/i, null],
    [2, /\b(game[- ]?changer|mind[- ]?blown|🤯)/i, null],
    [2, /\b(dm|message) me\s+["“‘'][^"”’'\n]{2,20}["”’']/i, null],
    [2, /\b(DM|Dm|dm) me\s+[A-Z]{3,}\b/, null],
    [1, /\bhere'?s (the (truth|thing|kicker|secret)|why)\b/i, null],
    [1, /\bwhat would you add\b/i, null],
    [1, /👇|⬇️/u, '👇 arrows'],
  ];

  // Decorative bullets: emoji and arrow glyphs. Plain •, -, * and numbers are normal lists.
  const EMOJI_LINE_START = /^\s*(\p{Extended_Pictographic}|[→➡↬➜➤➔⇒↳↪▪◆◇‣►▶✓✔☑✅❌👉🔹🔸✨🚀💡📌])/u;
  const EMOJI_ALL = /\p{Extended_Pictographic}/gu;
  const LIST_LINE = /^\s*(\d+[.)]|[-–•*·]|[a-z][.)])\s+/i;
  const URL_LINE = /^\s*(https?:\/\/|lnkd\.in\/|www\.)\S+\s*$/i;

  function lines(text) {
    return (text || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function wordCount(s) {
    return s.split(/\s+/).filter(Boolean).length;
  }

  function snippet(s, max) {
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function baitScore(body) {
    const signals = [];
    const text = body || '';
    if (!text.trim()) return { score: 0, signals };

    for (const [weight, re, label] of BAIT_PHRASES) {
      const m = text.match(re);
      if (m) signals.push({ weight, label: label || '“' + snippet(m[0], 40) + '”' });
    }

    const all = lines(text);
    // Broetry: many one-sentence paragraphs.
    const prose = all.filter(
      (l) => !LIST_LINE.test(l) && !EMOJI_LINE_START.test(l) && !URL_LINE.test(l) && !l.startsWith('#')
    );
    if (prose.length >= 6 && prose.length >= all.length * 0.6) {
      const short = prose.filter((l) => wordCount(l) <= 8).length;
      if (short / prose.length >= 0.7) {
        signals.push({ weight: prose.length >= 12 ? 3 : 2, label: 'one-line “broetry”' });
      }
    }

    // Emoji / arrow listicle.
    const emojiLines = all.filter((l) => EMOJI_LINE_START.test(l)).length;
    if (emojiLines >= 5) {
      signals.push({ weight: emojiLines >= 12 ? 3 : 2, label: `emoji/arrow listicle (${emojiLines} lines)` });
    }

    // Hashtag spam.
    const tags = (text.match(/#[\p{L}\p{N}_]{2,}/gu) || []).length;
    if (tags >= 8) signals.push({ weight: 2, label: tags + ' hashtags' });
    else if (tags >= 5) signals.push({ weight: 1, label: tags + ' hashtags' });

    // Emoji confetti.
    const emojis = (text.match(EMOJI_ALL) || []).length;
    if (emojis >= 10) signals.push({ weight: 1, label: emojis + ' emojis' });

    const score = signals.reduce((a, s) => a + s.weight, 0);
    signals.sort((a, b) => b.weight - a.weight);
    return { score, signals };
  }

  // ---- classify ----------------------------------------------------------

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  function mergeSettings(s) {
    s = s || {};
    return {
      ...DEFAULTS,
      ...s,
      categories: { ...DEFAULTS.categories, ...(s.categories || {}) },
      keywords: Array.isArray(s.keywords) ? s.keywords : [],
      allowAuthors: Array.isArray(s.allowAuthors) ? s.allowAuthors : [],
    };
  }

  function classify(post, rawSettings) {
    const settings = mergeSettings(rawSettings);
    if (!settings.enabled) return null;
    const on = settings.categories;

    const header = norm(post.header);
    const labels = (post.labels || []).map(norm).filter(Boolean);
    const author = norm(post.author);
    const body = post.body || '';
    const postText = post.postText || body;

    // 1. Never hide these authors.
    if (author) {
      const a = author.toLowerCase();
      for (const name of settings.allowAuthors) {
        const n = norm(name).toLowerCase();
        if (n && a.includes(n)) return null;
      }
    }

    const hit = (category, reason) => ({ category, reason });

    // 2. Promoted / Suggested labels.
    const pi = labels.findIndex((l) => PROMOTED_LABEL.test(l));
    let promo = pi >= 0 ? labels[pi] : PROMOTED_LABEL.test(header) ? header : null;
    if (/^promoted by$/i.test(promo || '') && labels[pi + 1]) promo += ' ' + labels[pi + 1];
    if (promo && on.promoted) return hit('promoted', promo);

    const sugg = labels.find((l) => SUGGESTED_LABEL.test(l)) || (SUGGESTED_LABEL.test(header) ? header : null);
    if (sugg && on.suggested) return hit('suggested', sugg);

    // 3. Modules LinkedIn renders as feed items.
    if (JOBS_HEADER.test(header)) return on.jobs ? hit('jobs', snippet(header, 50)) : null;
    if (LEARNING_HEADER.test(header)) return on.learning ? hit('learning', snippet(header, 50)) : null;
    if (GAMES_HEADER.test(header)) return on.games ? hit('games', snippet(header, 50)) : null;

    // 4. Secondhand activity.
    if (header && SECONDHAND_HEADER.test(header) && on.secondhand) {
      return hit('secondhand', snippet(header, 60));
    }

    if (on.followed && FOLLOWED_HEADER.test(header)) return hit('followed', snippet(header, 60));

    // 5. Polls, games, courses inside a post.
    if (on.polls && POLL_VOTES.test(postText) && POLL_MARKER.test(postText)) return hit('polls', 'poll');
    if (on.games) {
      const g = body.match(GAME_SCORE) || body.match(GAME_LINK);
      if (g) return hit('games', snippet(g[0], 40));
    }
    if (on.learning && LEARNING_TEXT.test(postText)) return hit('learning', 'LinkedIn Learning');

    // 6. Engagement bait.
    if (on.bait) {
      const { score, signals } = baitScore(body);
      const threshold = BAIT_THRESHOLD[settings.sensitivity] || BAIT_THRESHOLD.normal;
      if (score >= threshold) return hit('bait', signals[0].label);
    }

    // 7. Your own keywords.
    if (settings.keywords.length) {
      const hay = (header + '\n' + author + '\n' + postText).toLowerCase();
      for (const kw of settings.keywords) {
        const k = norm(kw).toLowerCase();
        if (k && hay.includes(k)) return hit('custom', '“' + snippet(kw, 30) + '”');
      }
    }

    // 8. Suggested: no social context, and you don't follow the author.
    if (on.suggested && post.notFollowing && !header) return hit('suggested', "you don't follow " + (author || 'them'));

    return null;
  }

  const api = { classify, baitScore, mergeSettings, CATEGORIES, DEFAULTS, BAIT_THRESHOLD };
  root.SlopRules = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
