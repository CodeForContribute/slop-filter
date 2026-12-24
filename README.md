# SlopFilter

A Chrome extension that removes low-value posts from your LinkedIn feed. By default they disappear completely; you can switch to collapsing each one to a thin bar you can click to reveal. Everything runs locally: there are no network requests, no analytics and no API keys.

| Category | What it catches |
|---|---|
| Promoted | "Promoted" and "Promoted by …" posts, and the sidebar display ad |
| Suggested | Posts with no social context from people you don't follow (a Follow or Connect button next to the name) |
| Secondhand activity | "X likes this", "X and Y like this", "X follows this page", "X supports / celebrates / commented on / reposted this" |
| Followed by | "Followed by X": posts from people your connections follow. Off by default, so these show |
| Engagement bait | A score built from "Comment 'X' and I'll send it", ♻️ repost asks, "Agree?", "Follow me for more", "Let that sink in", broetry, emoji or arrow listicles, and hashtag spam |
| Self-promotion | Career stories and announcements about the author: "starting a new position", "was a dream", "my last day at" |
| Image post | Any post with a picture of its own, including charts and diagrams. Videos, documents and link previews stay |
| Polls, games, jobs, courses | Poll posts, Queens/Tango/Zip score shares and the sidebar puzzle-games card, "Jobs recommended for you", and LinkedIn Learning |
| Your keywords | Any phrase you add in the popup |

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder.
4. Reload your LinkedIn tab.

After editing any file, click the reload icon on the extension's card and then reload LinkedIn.

## Popup

- **Master switch:** turns all filtering on or off.
- **Hidden on this page:** a count, broken down by category.
- **Hide:** a switch for each category.
- **Engagement-bait sensitivity:**
  - *Low:* blatant asks only.
  - *Normal:* the default.
  - *High:* also catches "Thoughts?", 👇 and "Unpopular opinion".
- **Hidden posts:** remove completely (the default), or collapse each post to a bar.
  When posts are removed completely, the feed keeps loading until it finds posts to show. Once about 100 posts have loaded, it rests for 1.5 to 12 seconds after every 20 hidden in a row so the page stays responsive; **Check now** skips the rest. It waits while the tab is in the background or you've been away for a minute.
- **Also hide posts containing:** your own phrases, one per line.
- **Never hide posts by:** names that are always shown, even when a rule matches.

Settings sync through your Chrome profile (`chrome.storage.sync`).

## Files

| File | What it does |
|---|---|
| `rules.js` | The pure classifier (no DOM). Edit the patterns here. |
| `content.js` | Finds posts, extracts their text, and collapses them. All LinkedIn selectors are in the `SEL` object at the top. |
| `content.css` | Styles for the collapsed bar |
| `popup.*` | The settings popup |
| `test/rules.test.js` | Tests for the classifier |
| `tools/make-icons.mjs` | Regenerates the icons |

## When LinkedIn changes its markup

The selectors match LinkedIn's feed as of December 2026:

| Part | Selector |
|---|---|
| Post root | `[componentkey^="expanded"][componentkey*="FeedType_"]` |
| Author block | `[role="group"]` |
| Post photo | `img[src*="/feedshare-shrink"]` and similar |
| Post text | `[data-testid="expandable-text-box"]` |
| Feed list and loader | `[data-testid="mainFeed"]` ("For you") or `[data-testid="NetworkFeedListCollection"]` ("Network"); the loader is its last child |
| Header | The blocks between the hidden "Feed post" `<h2>` and the author block |

If posts stop collapsing, open the feed, inspect a post, and update `SEL` in `content.js`.

## Tests

```sh
node --test
```
