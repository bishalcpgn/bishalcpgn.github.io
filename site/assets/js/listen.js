/* "Listen to this page": reads a blog post or a course lesson aloud.

   Recorded audio first: tools/blog.py audio records every paragraph with a Piper voice into
   content/audio/, and the build adds data-listen-audio="/audio/pages/<page>.json" to the page.
   Pages without (up-to-date) recordings fall back to the browser's own voice (the Web Speech API).
   Either way nothing is sent anywhere, and nothing is downloaded until the reader presses Listen.

   A page opts in with one empty placeholder, which tools/blog.py adds by itself:
     <div class="listen" data-listen="CSS selector of the text to read" hidden></div>
   The page's <h1> is read first, then the text inside the selector, one block at a time.
   Code, tables, labs, quizzes and anything marked data-listen-skip are left out.
   tools/audio.py reads pages with the same READ/SKIP rules: change both together. */
(function () {
  'use strict';

  var bar = document.querySelector('[data-listen]');
  if (!bar || bar.getAttribute('data-listen') === 'off') return;
  var root = document.querySelector(bar.getAttribute('data-listen') || 'main');
  if (!root) return;

  var manifestUrl = bar.getAttribute('data-listen-audio');
  var synth = window.speechSynthesis;
  var canSpeak = !!(synth && typeof window.SpeechSynthesisUtterance === 'function');
  var canPlay = !!(manifestUrl && typeof window.Audio === 'function');
  if (!canPlay && !canSpeak) return;

  var READ = 'h1, h2, h3, h4, p, li, dt, dd, figcaption, blockquote, summary';
  var SKIP = 'pre, code, table, svg, script, style, button, nav, form, iframe, details:not([open]) > :not(summary), ' +
    '.listen, .lab-card, .quiz, .terminal, .crumbs, .tags, .copy-btn, .breadcrumb, .lesson-meta, .lesson-foot, ' +
    '.post-head__meta, [hidden], [aria-hidden="true"], [data-listen-skip]';
  var SPEEDS = [1, 1.25, 1.5, 1.75];
  var WPM = 160;                      // speaking speed at 1x, for the time shown before anything is loaded
  var GAP = 250;                      // ms of quiet between blocks of recorded audio
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- the text to read ---------- */
  // The text of an element without its nested blocks (a list item's sub-list is read as its own items).
  function ownText(el) {
    var copy = el.cloneNode(true);
    copy.querySelectorAll(READ + ', ' + SKIP.replace('pre, code, ', 'pre, ')).forEach(function (n) { n.remove(); });
    return copy.textContent.replace(/\s+/g, ' ').trim();
  }

  function collect() {
    var list = [];
    var h1 = document.querySelector('main h1') || document.querySelector('h1');
    if (h1 && !root.contains(h1)) list.push({ el: h1, text: ownText(h1) });
    root.querySelectorAll(READ).forEach(function (el) {
      if (el.closest(SKIP)) return;
      var text = ownText(el);
      if (text) list.push({ el: el, text: text });
    });
    return list;
  }

  // Same hash as key() in tools/audio.py: FNV-1a over the block's lowercase letters and digits.
  function key(text) {
    var s = text.toLowerCase().replace(/[^a-z0-9]+/g, '');
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8) + '-' + s.length;
  }

  /* ---------- recorded audio ---------- */
  // The clip list is the script: it was made from this page's HTML at build time (tools/audio.py) and the
  // build only links it when every paragraph has a clip. The live page is used just to find what to
  // highlight, so widgets that change the page (steppers, filters) can't break playback.
  var manifest = null;                // { items: [{ clip, el }], seconds } once loaded
  function elementsByKey() {
    var map = {};
    var h1 = document.querySelector('main h1') || document.querySelector('h1');
    var all = h1 ? [h1] : [];
    root.querySelectorAll(READ).forEach(function (el) { all.push(el); });
    all.forEach(function (el) {
      var k = key(ownText(el));
      if (!map[k]) map[k] = el;
    });
    return map;
  }

  function loadManifest() {
    if (!canPlay) return Promise.resolve(null);
    if (manifest) return Promise.resolve(manifest);
    return fetch(manifestUrl, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    }).then(function (data) {
      var els = elementsByKey();
      var base = manifestUrl.replace(/\/pages\/.*$/, '/clips/');
      var seconds = 0;
      var items = data.blocks.map(function (b) {
        seconds += b[2];
        return { clip: base + b[1], el: els[b[0]] || null, text: '' };
      });
      if (!items.length) return null;
      manifest = { items: items, seconds: seconds };
      return manifest;
    }).catch(function () { return null; });
  }

  var player = canPlay ? new Audio() : null;
  var preload = canPlay ? new Audio() : null;
  var gapTimer = 0;

  /* ---------- browser voice ---------- */
  var lang = (document.documentElement.lang || 'en').toLowerCase();
  function pickVoice() {
    if (!canSpeak) return null;
    var all = synth.getVoices() || [];
    var mine = all.filter(function (v) { return v.lang && v.lang.toLowerCase().indexOf(lang.slice(0, 2)) === 0; });
    if (!mine.length) return null;
    var nicer = /natural|neural|premium|enhanced|google|samantha|daniel|aria|jenny/i;
    return mine.find(function (v) { return nicer.test(v.name) && v.localService; }) ||
           mine.find(function (v) { return nicer.test(v.name); }) ||
           mine.find(function (v) { return v.default; }) || mine[0];
  }

  /* ---------- controls ---------- */
  var ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z"/></svg>';
  var ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
  var ICON_STOP = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6h12v12H6z"/></svg>';

  var blocks = [];
  var index = 0;
  var mode = null;                    // 'audio' | 'speech', chosen on the first press
  var state = 'idle';                 // idle | loading | playing | paused
  var run = 0;                        // bumps on every (re)start, so callbacks of cancelled playback are ignored
  var current = null;
  var rate = 1;
  try { rate = parseFloat(localStorage.getItem('listen-rate')) || 1; } catch (e) { /* storage blocked */ }
  if (SPEEDS.indexOf(rate) === -1) rate = 1;

  function minutes() {
    var secs = manifest ? manifest.seconds
      : blocks.reduce(function (n, b) { return n + b.text.split(' ').length; }, 0) / WPM * 60;
    return Math.max(1, Math.round(secs / 60 / rate));
  }

  bar.innerHTML =
    '<button type="button" class="listen__play">' + ICON_PLAY + '<span class="listen__label">Listen</span>' +
    '<span class="listen__time"></span></button>' +
    '<button type="button" class="listen__stop" aria-label="Stop reading" hidden>' + ICON_STOP + '</button>' +
    '<label class="listen__speed"><span class="visually-hidden">Reading speed</span><select></select></label>' +
    '<p class="listen__status visually-hidden" aria-live="polite"></p>';

  var playBtn = bar.querySelector('.listen__play');
  var stopBtn = bar.querySelector('.listen__stop');
  var label = bar.querySelector('.listen__label');
  var time = bar.querySelector('.listen__time');
  var select = bar.querySelector('select');
  var status = bar.querySelector('.listen__status');

  SPEEDS.forEach(function (s) {
    var o = document.createElement('option');
    o.value = String(s);
    o.textContent = s + '×';
    o.selected = s === rate;
    select.appendChild(o);
  });

  function render() {
    playBtn.querySelector('svg').outerHTML = state === 'playing' ? ICON_PAUSE : ICON_PLAY;
    label.textContent = state === 'playing' ? 'Pause' : state === 'paused' ? 'Resume'
      : state === 'loading' ? 'Loading…' : 'Listen';
    time.textContent = state === 'idle' ? minutes() + ' min' : '';
    time.hidden = state !== 'idle';
    stopBtn.hidden = state === 'idle';
    playBtn.disabled = state === 'loading';
    bar.classList.toggle('is-active', state !== 'idle');
  }

  function mark(el) {
    if (current) current.classList.remove('is-reading');
    current = el;
    if (!el || !el.getClientRects().length) return;   // not on screen (e.g. a step the reader hasn't opened)
    el.classList.add('is-reading');
    var r = el.getBoundingClientRect();
    if (r.top < 80 || r.bottom > window.innerHeight - 40) {
      el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
    }
  }

  function next() {
    index++;
    if (mode === 'audio') {
      clearTimeout(gapTimer);
      var mine = run;
      gapTimer = setTimeout(function () { if (mine === run && state === 'playing') play(); }, GAP / rate);
    } else {
      play();
    }
  }

  function play() {
    if (index >= blocks.length) { finish('Finished reading.'); return; }
    var mine = run;
    mark(blocks[index].el);
    if (mode === 'audio') {
      player.src = blocks[index].clip;
      player.playbackRate = rate;
      if ('preservesPitch' in player) player.preservesPitch = true;
      if (index + 1 < blocks.length) { preload.src = blocks[index + 1].clip; preload.load(); }
      var p = player.play();
      if (p && p.catch) p.catch(function () { if (mine === run && state === 'playing') pauseNow(); });
      return;
    }
    var u = new SpeechSynthesisUtterance(blocks[index].text);
    var voice = pickVoice();
    try { if (voice) u.voice = voice; } catch (e) { voice = null; }
    u.lang = voice ? voice.lang : lang;
    u.rate = rate;
    u.onend = function () { if (mine === run && state === 'playing') next(); };
    u.onerror = function (e) {
      if (mine !== run || e.error === 'interrupted' || e.error === 'canceled') return;
      next();                         // skip a block the voice can't read rather than stopping
    };
    synth.speak(u);
  }

  if (player) {
    player.addEventListener('ended', function () { if (state === 'playing') next(); });
    player.addEventListener('error', function () { if (state === 'playing' && player.src) next(); });
  }

  function halt() {
    run++;
    clearTimeout(gapTimer);
    if (player) player.pause();
    if (canSpeak) synth.cancel();
  }

  function start(from) {
    halt();
    state = 'playing';
    index = from;
    render();
    play();
  }

  function pauseNow() {
    if (mode === 'audio') { run++; clearTimeout(gapTimer); player.pause(); }
    else halt();                      // speech pause() is unreliable, so resuming restarts the current block
    state = 'paused';
    render();
    status.textContent = 'Paused.';
  }

  function resume() {
    status.textContent = '';
    if (mode === 'audio' && player.src && !player.ended && player.currentTime > 0) {
      run++;
      state = 'playing';
      render();
      player.playbackRate = rate;
      player.play();
    } else {
      start(index);
    }
  }

  function finish(msg) {
    halt();
    state = 'idle';
    index = 0;
    mark(null);
    render();
    status.textContent = msg || '';
  }

  playBtn.addEventListener('click', function () {
    if (state === 'playing') { pauseNow(); return; }
    if (state === 'paused') { resume(); return; }
    if (state !== 'idle') return;
    if (mode === 'audio') { status.textContent = 'Reading the page aloud.'; start(0); return; }
    blocks = collect();
    if (!blocks.length) return;
    if (mode) { status.textContent = 'Reading the page aloud.'; start(0); return; }
    state = 'loading';
    render();
    loadManifest().then(function (m) {
      mode = m ? 'audio' : (canSpeak && pickVoice() ? 'speech' : null);
      if (mode === 'audio') blocks = m.items;
      if (!mode) {
        state = 'idle';
        render();
        status.textContent = 'Sorry, this page can’t be read aloud in this browser.';
        return;
      }
      status.textContent = 'Reading the page aloud.';
      mediaSession();
      start(0);
    });
  });

  stopBtn.addEventListener('click', function () { finish('Stopped.'); playBtn.focus(); });

  select.addEventListener('change', function () {
    rate = parseFloat(select.value) || 1;
    try { localStorage.setItem('listen-rate', String(rate)); } catch (e) { /* storage blocked */ }
    if (mode === 'audio' && player) player.playbackRate = rate;
    else if (state === 'playing') start(index);
    if (state === 'idle') render();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state !== 'idle') finish('Stopped.');
  });
  window.addEventListener('pagehide', function () { halt(); });

  // Lock-screen and headphone controls for recorded audio.
  function mediaSession() {
    if (mode !== 'audio' || !('mediaSession' in navigator)) return;
    try {
      var h1 = document.querySelector('h1');
      navigator.mediaSession.metadata = new MediaMetadata({ title: h1 ? h1.textContent.trim() : document.title });
      navigator.mediaSession.setActionHandler('play', function () { if (state === 'paused') resume(); });
      navigator.mediaSession.setActionHandler('pause', function () { if (state === 'playing') pauseNow(); });
      navigator.mediaSession.setActionHandler('stop', function () { finish('Stopped.'); });
    } catch (e) { /* older browsers */ }
  }

  // Show the controls: straight away for recorded audio, or once the browser has a voice.
  function ready() {
    if (!bar.hidden) return;
    if (!canPlay && !pickVoice()) return;
    blocks = collect();
    if (!blocks.length) return;
    render();
    bar.hidden = false;
  }
  ready();
  if (bar.hidden && canSpeak && 'onvoiceschanged' in synth) synth.addEventListener('voiceschanged', ready);
  if (canSpeak) synth.cancel();       // drop speech left over from a page that was closed mid-sentence
})();
