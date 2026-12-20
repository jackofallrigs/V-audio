// ---------------------------------------------------------------------------
// ytm_engine.js — JavaScript port of youtube-storm/src/engine.ts for Android.
//
// A real music.youtube.com page runs inside a hidden (1x1, invisible) WebView
// and acts as the playback + library engine, exactly like the desktop V app.
// This file reads that page's DOM for metadata / search / library and drives
// playback by clicking the very same elements the hidden UI would have clicked.
// HTMLElement.click() works on display:none / invisible nodes, which is what
// makes the "invisible browser" trick safe.
//
// Every public function is exposed on window.YTM and returns a JSON STRING
// (the Kotlin side JSON.parses it). Every function is wrapped in try/catch and
// returns a safe empty value on failure — the desktop engine swallows scrape
// errors the same way, and a thrown error must never break the poll loop.
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  var ENGINE_BASE = 'https://music.youtube.com';

  var ROW_SELECTOR = [
    'ytmusic-song-renderer',
    'ytmusic-responsive-list-item-renderer',
    'ytmusic-data-bound-list-item-renderer',
  ].join(', ');

  var CARD_SELECTOR = [
    'ytmusic-two-row-item-renderer',
    'ytmusic-responsive-grid-item-renderer',
    'ytmusic-playlist-shelf-renderer a',
    'a[href*="playlist?list="]',
    'a[href*="/browse/"]',
  ].join(', ');

  // ---------------------------------------------------------------------
  // href normalisation (engine.ts normalizeHref).
  // ---------------------------------------------------------------------
  function normalizeHref(href) {
    if (!href || href.indexOf('javascript:') === 0 || href.indexOf('#') === 0) return '';
    if (href.indexOf('/') === 0) return href;
    if (href.indexOf('http') === 0) {
      // Shelf items on Home sometimes link to www.youtube.com. Following those
      // would reload the page and cut playback off, so only the path is kept
      // and YouTube Music's own router resolves it.
      try {
        var url = new URL(href);
        return url.pathname + url.search;
      } catch (e) {
        return '';
      }
    }
    return '/' + href;
  }

  function text(node) {
    if (!node) return '';
    for (var i = 1; i < arguments.length; i++) {
      var hit = node.querySelector(arguments[i]);
      var t = hit && hit.textContent ? hit.textContent.trim() : '';
      if (t) return t;
    }
    return '';
  }

  function upgradeArt(u) {
    return u.replace(/=w\d+-h\d+/, '=w512-h512').replace(/-w\d+-h\d+-c/, '-w512-h512-c');
  }

  function imgSrc(node) {
    if (!node) return '';
    var imgs = node.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var direct = img.getAttribute('src') || '';
      if (direct && direct.indexOf('data:') !== 0) return upgradeArt(direct);
      var lazy = img.getAttribute('data-src') || img.getAttribute('data-url') || '';
      if (lazy && lazy.indexOf('data:') !== 0) return upgradeArt(lazy);
    }
    // Some renderers paint the thumbnail as a background image instead.
    var styled = node.querySelectorAll('[style*="background-image"]');
    for (var j = 0; j < styled.length; j++) {
      var m = /url\((['"]?)(.*?)\1\)/.exec(styled[j].getAttribute('style') || '');
      if (m && m[2] && m[2].indexOf('data:') !== 0) return upgradeArt(m[2]);
    }
    return '';
  }

  function bestArt(node) {
    return imgSrc(node);
  }

  function declaredSize(a) {
    if (!a) return null;
    var w = parseInt(a.getAttribute('width') || '', 10);
    var h = parseInt(a.getAttribute('height') || '', 10);
    return w > 1 && h > 1 ? { w: w, h: h } : null;
  }

  function artFromHref(href) {
    if (!href) return '';
    var m = /\/watch\?v=([\w-]{11})/.exec(href);
    return m ? 'https://i.ytimg.com/vi/' + m[1] + '/hq720.jpg' : '';
  }

  // ---------------------------------------------------------------------
  // Visibility / liveness helpers (engine.ts).
  // ---------------------------------------------------------------------
  function engineVisible() {
    var app = document.querySelector('ytmusic-app');
    if (!app) return false;
    var st = window.getComputedStyle(app);
    return st.display !== 'none' && st.visibility !== 'hidden';
  }

  function rendered(el) {
    if (!el) return false;
    if (el.offsetParent !== null || el.getClientRects().length > 0) return true;
    // A display:none ancestor also counts as mounted for our purposes, but a
    // detached element does not.
    return document.contains(el);
  }

  function liveRows() {
    return Array.prototype.filter.call(
      document.querySelectorAll(ROW_SELECTOR),
      function (r) { return rendered(r); }
    );
  }

  function isQueueRow(r) {
    return r.tagName === 'YTMUSIC-PLAYER-SONG-RENDERER' ||
      (r.querySelector && !!r.querySelector('.currentlyPlaying, .current-playing, [current], [aria-current="true"]'));
  }

  // What is actually on screen: the page the router mounted, not a hidden one.
  // A stale page is display:none, so this walks top-down and keeps the last
  // mounted one.
  function pageRows() {
    var pages = document.querySelectorAll('#pageManager > ytmusic-page');
    var found = [];
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i];
      if (p.style && p.style.display === 'none') continue;
      found = found.concat(Array.prototype.slice.call(p.querySelectorAll(ROW_SELECTOR)));
    }
    return found;
  }

  // ---------------------------------------------------------------------
  // Player-bar transport (engine.ts media / playerBar / command).
  // ---------------------------------------------------------------------
  function media() {
    return document.querySelector('video, audio');
  }

  function playerBar() {
    return document.querySelector('ytmusic-player-bar') ||
      document.querySelector('tp-yt-paper-header-panel ytmusic-player-bar');
  }

  function buttonMatching(pred) {
    var bar = playerBar();
    if (!bar) return null;
    var buttons = bar.querySelectorAll('button, paper-icon-button, tp-yt-paper-icon-button, ytmusic-play-button-renderer button, [role="button"]');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      var hay = ((b.getAttribute('tooltip') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' +
        (b.getAttribute('aria-label') || '') + ' ' +
        (b.id || '')).toLowerCase();
      if (pred(hay, b)) return b;
    }
    return null;
  }

  function toggleLike() {
    var b = buttonMatching(function (hay) { return /\blike\b|\bthumb\b|\bsave\b/.test(hay); });
    if (b) { b.click(); return true; }
    var bar = playerBar();
    if (!bar) return false;
    var icon = bar.querySelector('ytmusic-like-button-renderer button, like-button button');
    if (icon) { icon.click(); return true; }
    return false;
  }

  function command(action) {
    var map = {
      toggle: /\b(play|pause)\b/,
      prev: /previous|\bback\b|rewind/,
      next: /next|forward/,
      shuffle: /\bshuffle\b/,
      repeat: /\brepeat\b/,
    };
    var re = map[action];
    if (!re) return false;
    var b = buttonMatching(function (hay) { return re.test(hay); });
    if (!b) return false;
    b.click();
    return true;
  }

  // Shuffle / repeat carry their state in the accessible name ("Shuffle on",
  // "Repeat one", "Repeat all") or in a selected/active class, so the UI can
  // mirror YouTube Music's own toggle states the way the desktop app does.
  function stateOf(pred, onWords) {
    var b = buttonMatching(pred);
    if (!b) return 'unknown';
    var hay = ((b.getAttribute('aria-label') || '') + ' ' +
      (b.getAttribute('title') || '') + ' ' +
      (b.getAttribute('tooltip') || '')).toLowerCase();
    var cls = ((b.className && b.className.baseVal !== undefined ? b.className.baseVal : b.className) || '').toLowerCase();
    for (var i = 0; i < onWords.length; i++) {
      if (hay.indexOf(onWords[i]) !== -1) return onWords[i];
    }
    if (b.getAttribute('aria-pressed') === 'true' || /\bselected\b|\bactive\b/.test(cls)) return 'on';
    return 'off';
  }

  function shuffleState() {
    var s = stateOf(function (hay) { return /\bshuffle\b/.test(hay); }, ['shuffle on']);
    if (s === 'on') return 'on';
    // Label-based reads can miss the ON state when a build marks it on the
    // host icon button instead (aria-pressed / selected class, live-DOM check
    // 2026-12-19: the inner button keeps aria-label="Shuffle" while idle).
    var hosts = document.querySelectorAll(
      'ytmusic-player-bar yt-icon-button.shuffle, ytmusic-player-bar .expand-shuffle'
    );
    for (var i = 0; i < hosts.length; i++) {
      var h = hosts[i];
      var hay = ((h.getAttribute('aria-label') || '') + ' ' +
        (h.getAttribute('title') || '')).toLowerCase();
      var cls = ((h.className && h.className.baseVal !== undefined ? h.className.baseVal : h.className) || '').toLowerCase();
      if (hay.indexOf('shuffle on') !== -1) return 'on';
      if (h.getAttribute('aria-pressed') === 'true' || /\bselected\b|\bactive\b/.test(cls)) return 'on';
    }
    return s === 'unknown' ? 'off' : s;
  }

  function repeatState() {
    var s = stateOf(function (hay) { return /\brepeat\b/.test(hay); }, ['repeat one', 'repeat all']);
    if (s === 'on') return 'all';
    return s === 'unknown' ? 'off' : s.replace('repeat ', '');
  }

  function signedOutUi() {
    // The sign-in control lives in the TOP bar on current YouTube Music, not in
    // the player bar. Searching only the player bar made signed-out phones look
    // signed-in, which hid every sign-in entry point in the UI.
    var avatar = document.querySelector(
      'img.ytmusic-avatar-image, ytmusic-avatar img, #avatar_btn img, ytmusic-topbar-menu-renderer img'
    );
    if (avatar) return false;
    var signIn = document.querySelector(
      'ytmusic-toggle-button-renderer, ytmusic-sign-in-button, button[aria-label*="Sign in" i], a[aria-label*="Sign in" i]'
    );
    var label = signIn
      ? ((signIn.textContent || '') + ' ' + (signIn.getAttribute('aria-label') || '')).toLowerCase()
      : '';
    return /\bsign in\b/.test(label);
  }

  function currentVideoId() {
    var m = media();
    if (m && m.currentSrc) {
      var v = /(?:v=|\/video\/|\/embed\/|\/shorts\/)([\w-]{11})/.exec(m.currentSrc);
      if (v) return v[1];
    }
    var bar = playerBar();
    if (bar) {
      var link = bar.querySelector('a.ytmusic-content-link-wrapper, a[href*="watch?v="]');
      var h = link ? (link.getAttribute('href') || '') : '';
      var m2 = /[\?&]v=([\w-]{11})/.exec(h);
      if (m2) return m2[1];
    }
    return null;
  }

  function playVideoId(id) {
    var a = document.querySelector('a[href*="v=' + id + '"]');
    if (a) { a.click(); return true; }
    window.location.href = ENGINE_BASE + '/watch?v=' + id;
    return true;
  }

  // ---------------------------------------------------------------------
  // meta() with the art-settling cache (engine.ts lines ~360-480).
  // ---------------------------------------------------------------------
  var artCache = {}; // key -> { url, at }
  var lastTrackKey = '';
  var lastTrackAt = 0;
  var settlingKey = '';
  var settledAt = 0;

  function meta() {
    var bar = playerBar();
    var m = media();
    if (!bar && !m) return null;
    var title = text(bar, '.title.title, ytmusic-title-text-renderer, .title, h4, a.ytmusic-content-link-wrapper') ||
      ((m && m.title) || '') || document.title || '';
    title = title.replace(/\s*·\s*Original video$/, '').trim();
    var artist = text(bar, '.byline.subtitle, ytmusic-byline-renderer, .subtitle, .byline') || '';
    var album = '';
    if (bar) {
      var byline = bar.querySelector('.byline.subtitle, ytmusic-byline-renderer, .subtitle');
      var links = byline ? byline.querySelectorAll('a') : [];
      if (links.length > 1) album = (links[links.length - 1].textContent || '').trim();
    }
    var playing = !!(m && !m.paused && m.currentTime > 0 && !m.ended);

    // Art is often missing for the first second or two after a track starts
    // (the bar paints the text first, then swaps in the thumbnail).
    var art = bestArt(bar) || '';
    if (!art) {
      var img = bar && bar.querySelector('img.thumbnail-image-image, .image img, img.thumbnail-image');
      if (img) art = upgradeArt(img.getAttribute('src') || img.getAttribute('data-src') || '');
    }

    var dur = m && isFinite(m.duration) && m.duration > 0 ? m.duration : 0;
    var key = title + '|' + artist + '|' + dur;
    var now = Date.now();

    // The art that eventually settles for this track (the one we re-use on a
    // quick next-back), cached so re-renders never re-fetch or clear it.
    if (art) {
      if (settlingKey === key && artCache[key] && artCache[key].url !== art) {
        // The bar swapped in a different image while we were settling; keep
        // the freshest one.
        artCache[key] = { url: art, at: now };
      } else if (!artCache[key]) {
        artCache[key] = { url: art, at: now };
      }
    }

    if (key !== lastTrackKey) {
      lastTrackKey = key;
      lastTrackAt = now;
      settlingKey = key;
      settledAt = 0;
    }

    if (art) {
      // Art has settled for this track.
      settlingKey = '';
      settledAt = now;
    } else {
      // No art yet: fall back to a cached art from an earlier visit to this
      // track (a next-back replay) — but never to a different track's art.
      var hit = artCache[key];
      if (hit && now - hit.at < 3600000) art = hit.url;
    }

    // A track that has been current for a while with no art ever arriving is
    // simply art-less (e.g. some podcasts): stop the 12s re-read hunt.
    var settledLong = settledAt > 0 && now - settledAt > 12000;
    var trackOld = now - lastTrackAt > 12000;
    if (art || settledLong || trackOld) settlingKey = '';

    if (Object.keys(artCache).length > 40) {
      var keys = Object.keys(artCache);
      for (var i = 0; i < keys.length; i++) {
        if (now - artCache[keys[i]].at > 3600000) delete artCache[keys[i]];
      }
    }

    return {
      title: title,
      artist: artist,
      album: album,
      art: art || artFromHref(window.location.href),
      playing: playing,
      now: m ? m.currentTime : 0,
      dur: dur,
      key: key,
      shuffleOn: shuffleState() === 'on',
      repeat: repeatState(),
    };
  }

  // ---------------------------------------------------------------------
  // Scrapers. Each returns a plain array; failures yield [].
  // ---------------------------------------------------------------------
  function scrapeSongs() {
    try {
      var rows = pageRows();
      if (!rows.length) rows = liveRows().filter(function (r) { return !isQueueRow(r); });
      return rows.map(function (r) {
        var a = r.querySelector('a[href*="watch?v="], a[href*="/watch"]') || r;
        var href = normalizeHref(a.getAttribute ? a.getAttribute('href') : '');
        var kind = r.tagName === 'YTMUSIC-SONG-RENDERER' ? 'song' : 'video';
        return {
          kind: kind,
          title: text(r, '.title.text, h4, .title, .text') ||
            (a.textContent || '').trim().slice(0, 120),
          sub: text(r, '.subtitle, .byline, .second-row, .text-secondary') ||
            (r.getAttribute('subtitle') || ''),
          meta: (r.getAttribute('length') || r.getAttribute('length_text') ||
            r.getAttribute('duration') || ''),
          art: bestArt(r) || artFromHref(href),
          href: href,
        };
      }).filter(function (c) { return c.title && c.href; });
    } catch (e) {
      return [];
    }
  }

  function cardFromAnchor(a, kind) {
    var wrap = a.closest('ytmusic-two-row-item-renderer, ytmusic-responsive-grid-item-renderer, ytmusic-card-renderer, ytmusic-regular-item-renderer') || a;
    var href = normalizeHref(a.getAttribute('href') || '');
    return {
      kind: kind,
      title: text(wrap, '.title-text, .title, h3, .header') || (a.getAttribute('title') || (a.textContent || '').trim().slice(0, 100)),
      sub: text(wrap, '.description, .snippet, .subtitle, .metadata') || '',
      meta: text(wrap, '.length, .duration'),
      art: bestArt(wrap) || artFromHref(href),
      href: href,
    };
  }

  function scrapeShelves() {
    try {
      var cards = [];
      var anchors = document.querySelectorAll(CARD_SELECTOR);
      for (var i = 0; i < anchors.length; i++) {
        var a = anchors[i];
        var href = normalizeHref(a.getAttribute ? a.getAttribute('href') : '');
        if (!href) continue;
        var kind = href.indexOf('playlist?list=') >= 0 ? 'playlist' :
          (href.indexOf('/browse/') >= 0 ? 'album' : 'link');
        if (!rendered(a)) continue;
        var card = cardFromAnchor(a, kind);
        if (!card.title || !card.href) continue;
        cards.push(card);
      }
      // Dedupe by href keeping the first occurrence.
      var seen = {};
      return cards.filter(function (c) {
        if (seen[c.href]) return false;
        seen[c.href] = true;
        return true;
      });
    } catch (e) {
      return [];
    }
  }

  function scrapeLibraryLinks() {
    try {
      var out = [];
      var anchors = document.querySelectorAll(
        'a[href*="/playlist?list="], ytmusic-playlist-shelf-renderer a[href]'
      );
      for (var i = 0; i < anchors.length; i++) {
        var a = anchors[i];
        var href = normalizeHref(a.getAttribute('href') || '');
        if (!href || href.indexOf('/playlist?list=') < 0) continue;
        if (!rendered(a)) continue;
        var title = text(a, '.title-text, .title') || (a.getAttribute('title') || '') ||
          (a.textContent || '').trim().slice(0, 100);
        if (!title) continue;
        out.push({ kind: 'playlist', title: title, sub: '', meta: '', art: bestArt(a) || '', href: href });
      }
      // Dedupe by href.
      var seen = {};
      return out.filter(function (c) {
        if (seen[c.href]) return false;
        seen[c.href] = true;
        return true;
      });
    } catch (e) {
      return [];
    }
  }

  function queueSongs() {
    try {
      var rows = Array.prototype.filter.call(
        document.querySelectorAll(ROW_SELECTOR + ', ytmusic-player-song-renderer'),
        function (r) { return rendered(r); }
      );
      return rows.map(function (r) {
        var a = r.querySelector('a[href*="watch?v="], a[href*="/watch"]') || r;
        var href = normalizeHref(a.getAttribute ? a.getAttribute('href') : '');
        return {
          kind: 'queue',
          title: text(r, '.title.text, h4, .title, .text') ||
            (r.getAttribute('title') || '') || (a.textContent || '').trim().slice(0, 120),
          sub: text(r, '.subtitle, .byline, .second-row, .text-secondary') ||
            (r.getAttribute('subtitle') || ''),
          meta: (r.getAttribute('length') || r.getAttribute('length_text') || ''),
          art: bestArt(r) || artFromHref(href),
          href: href,
        };
      }).filter(function (c) { return c.title; });
    } catch (e) {
      return [];
    }
  }

  // ---------------------------------------------------------------------
  // Navigation / playback control.
  // ---------------------------------------------------------------------

  // Play a scraped card by CLICKING its row's anchor — never by navigating the
  // URL directly, which would blow away the SPA session and cut playback.
  function playCard(href) {
    if (!href) return false;
    var vid = /[\?&/]v=([\w-]{11})/.exec(href);
    if (vid) {
      var a = document.querySelector('a[href*="v=' + vid[1] + '"]');
      if (a) { a.click(); return true; }
      return playVideoId(vid[1]);
    }
    // Playlists / albums / charts: route through the SPA.
    return gotoPath(href);
  }

  function gotoPath(href) {
    var p = normalizeHref(href);
    if (!p) return false;
    var a = document.querySelector('a[href="' + p + '"], a[href$="' + p + '"]');
    if (a) { a.click(); return true; }
    window.location.href = ENGINE_BASE + p;
    return true;
  }

  // Guide-driven navigation (engine.ts GUIDE_LABELS + findGuideEntry).
  var GUIDE_LABELS = {
    home: ['Home'],
    library: ['Library', 'Your library'],
    history: ['History'],
    charts: ['Top charts', 'Trending', 'Explore'],
    newReleases: ['New releases', 'New Free'],
    moods: ['Moods and genres'],
  };

  function findEndpoint(node) {
    if (!node) return null;
    if (node.commandMetadata) {
      var runs = node.commandMetadata.webCommandMetadata;
      if (runs && runs.url) return runs.url;
    }
    var s = JSON.stringify(node);
    var m = /"url":"(\/[^"]*)"/.exec(s) || /"url":"(https:\/\/music\.youtube\.com[^"]*)"/.exec(s);
    return m ? m[1] : null;
  }

  function findGuideEntry(labels) {
    var candidates = document.querySelectorAll('ytmusic-guide-entry-renderer, ytmusic-paper-list-item, tp-yt-paper-item');
    var fallback = null;
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var t = (c.textContent || '').trim().toLowerCase();
      for (var j = 0; j < labels.length; j++) {
        if (t === labels[j].toLowerCase()) {
          var ep = findEndpoint(c.__data__ ? c.__data__.endpoint : null) || findEndpoint(c);
          if (ep) return ep;
          if (!fallback) fallback = c;
        }
      }
    }
    return fallback;
  }

  function goto(path) {
    var target = String(path || '').trim();
    if (!target) return false;
    var key = target.toLowerCase().replace(/^\/|\/$/g, '');
    var labels = GUIDE_LABELS[key];
    if (labels) {
      var entry = findGuideEntry(labels);
      if (entry) {
        if (typeof entry.click === 'function') { entry.click(); return true; }
        var link = entry.querySelector ? entry.querySelector('a') : null;
        if (link) { link.click(); return true; }
      }
    }
    if (target === '/' || key === '') {
      var home = findGuideEntry(GUIDE_LABELS.home);
      if (home) { home.click(); return true; }
    }
    return gotoPath(target);
  }

  function search(q) {
    var query = document.querySelector('input[name="query"], input.ytmusic-search-box input, input[placeholder*="Search"]');
    if (!query) return false;
    query.focus();
    query.value = q;
    // Dispatch the events YTM's search box listens for so the query sticks.
    ['input', 'change', 'keyup'].forEach(function (evt) {
      query.dispatchEvent(new Event(evt, { bubbles: true }));
    });
    query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
    query.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
    query.blur();
    return true;
  }

  // ---------------------------------------------------------------------
  // Public surface. Every call is guarded; every result is a JSON string.
  // ---------------------------------------------------------------------
  // evaluateJavascript JSON-serializes whatever the expression evaluates to,
  // so we hand back the raw value (object/array/bool/string) and let the
  // WebView do the encoding. Errors fall through to the safe fallback value.
  function guard(fn, fallback) {
    return function () {
      try {
        var r = fn.apply(null, arguments);
        return r === undefined ? fallback : r;
      } catch (e) {
        return fallback;
      }
    };
  }

  window.YTM = {
    ready: guard(function () {
      return {
        ready: isReady(),
        visible: engineVisible(),
        path: window.location.pathname + window.location.search,
      };
    }, { ready: false, visible: false, path: '' }),
    loc: guard(function () { return window.location.pathname + window.location.search; }, ''),
    meta: guard(meta, null),
    scrapeSongs: guard(scrapeSongs, []),
    scrapeShelves: guard(scrapeShelves, []),
    scrapeLibraryLinks: guard(scrapeLibraryLinks, []),
    queueSongs: guard(queueSongs, []),
    playCard: guard(playCard, false),
    goto: guard(goto, false),
    search: guard(search, false),
    play: guard(function () { if (!isPlaying()) command('toggle'); return isPlaying(); }, false),
    pause: guard(function () { if (isPlaying()) command('toggle'); return !isPlaying(); }, false),
    toggle: guard(function () { return command('toggle'); }, false),
    next: guard(function () { return command('next'); }, false),
    previous: guard(function () {
      // Step back through play order when the player bar offers no back button.
      if (command('prev')) return true;
      return stepBack();
    }, false),
    like: guard(toggleLike, false),
    shuffleOn: guard(function () { return shuffleState() === 'on'; }, false),
    repeatMode: guard(repeatState, 'off'),
    toggleShuffle: guard(function () { return command('shuffle'); }, false),
    cycleRepeat: guard(function () { return command('repeat'); }, false),
    signedOut: guard(signedOutUi, false),
    libraryCount: guard(function () { return scrapeLibraryLinks().length; }, 0),
    sessionProbe: guard(function () {
      var lib = 0;
      try { lib = scrapeLibraryLinks().length; } catch (e) { lib = 0; }
      var out = signedOutUi();
      // YouTube redirects a cookie-less WebView to the Google sign-in page
      // before serving YouTube Music. Parked there we are signed OUT, not
      // "unknown" — otherwise the UI hangs forever on "starting engine".
      var google = /^accounts\.google\./.test(location.hostname);
      var ready = isReady() || out || lib > 0 || google ||
        !!document.querySelector('ytmusic-app');
      return {
        ready: ready,
        signedOut: out || google,
        library: lib,
        state: google ? 'out' : (!ready ? 'unknown' : (out ? 'out' : 'in')),
      };
    }, { ready: false, signedOut: true, library: 0, state: 'unknown' }),
  };

  function isReady() {
    return !!(document.querySelector('ytmusic-app') && playerBar());
  }

  function isPlaying() {
    var m = media();
    return !!(m && !m.paused && !m.ended && m.currentTime > 0);
  }

  // --- play-order step-back (engine.ts playedIds / stepBack) --------------
  var playedIds = [];
  var playOrder = [];
  var lastStepBack = 0;
  var steppingBack = false;

  function notePlayOrder(id) {
    if (!id) return;
    var current = currentVideoId();
    if (!current) return;
    if (current === id) return;
    if (playOrder.length && playOrder[playOrder.length - 1] === id) return;
    playOrder.push(id);
    if (playOrder.length > 60) playOrder = playOrder.slice(-60);
  }

  function canStepBack() {
    if (!playerBar()) return false;
    var vid = currentVideoId();
    if (!vid) return false;
    notePlayOrder(vid);
    return playOrder.length > 1;
  }

  function stepBack() {
    if (Date.now() - lastStepBack < 900) return false;
    if (steppingBack || playOrder.length < 2) return false;
    var current = currentVideoId();
    var ids = playOrder.slice(0, -1);
    var idx = ids.lastIndexOf(current);
    var want = idx >= 0 ? ids[idx - 1] : ids[ids.length - 1];
    if (!want) return false;
    lastStepBack = Date.now();
    steppingBack = true;
    var ok = playVideoId(want);
    setTimeout(function () { steppingBack = false; }, 1500);
    return ok;
  }
})();