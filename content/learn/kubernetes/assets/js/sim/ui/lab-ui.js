/*
 * ui/lab-ui.js: the lab card on lesson pages and the full-screen lab workspace
 * (docs/engine.md §5.4 and §7, docs/authoring.md §4 and §7).
 *
 * Card: `.lab-card[data-lab]` gets the lab title, task count, minutes, a task preview and a
 * Start / Continue / Restart button once `kubesim:ready` fires. Workspace: top bar (title,
 * progress, Reset, Exit), task panel (intro, tasks with Hint and Show solution + Paste, a
 * "Lab complete" card) and terminal tabs. Narrow screens get a Tasks | Terminal switch and
 * toasts. Exit keeps the session in memory; Reset recreates it after a confirmation.
 * Progress goes through KubeCourse.progress (site.js) when it is present.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var ui = KS.ui = KS.ui || {};
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var NARROW = '(max-width: 899px)';
  var MAX_TERMINALS = 4;
  var BOOT_MS = 1500;

  var sessions = Object.create(null);
  var cards = [];
  var ws = null;
  var current = null;
  var inerted = [];
  var toastTimer = null;
  var pendingScroll = null; // a task to scroll to once the (narrow-screen) Tasks pane is shown

  var ICONS = {
    terminal: '<path d="m5 17 5-5-5-5M12 19h7"/>',
    play: '<path d="M7.5 5.6v12.8a1 1 0 0 0 1.5.86l10.2-6.4a1 1 0 0 0 0-1.72L9 4.74a1 1 0 0 0-1.5.86z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    reset: '<path d="M3 12a9 9 0 1 0 2.64-6.36L3 8"/><path d="M3 3v5h5"/>',
    exit: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11"/>',
    bulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2V16h5v-.2c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3z"/>',
    book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M8 7h7M8 11h7"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    paste: '<rect x="8" y="3" width="8" height="4" rx="1"/><path d="M16 5h2a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2"/><path d="M9 14h6M12 11v6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5M12 16.2v.1"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/>',
    arrowLeft: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
    arrowRightSm: '<path d="M5 12h14M12 5l7 7-7 7"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    externalLink: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"/>',
    textSize: '<path d="M4 7V5h10v2M9 5v14M7 19h4"/><path d="M14 12v-1.5h6V12M17 10.5V19M15.5 19h3"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
    volumeMute: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>',
  };

  /* ------------------------------------------------------------------ helpers */

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    [].concat(children === undefined || children === null ? [] : children).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function icon(name, cls) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }

  function trustedHtml(node, html) {
    // Lab text (intro, task body, hint, done) is trusted HTML from the course files.
    node.innerHTML = html || '';
    return node;
  }

  function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function isNarrow() {
    return !!(window.matchMedia && window.matchMedia(NARROW).matches);
  }

  function courseApi() {
    return globalThis.KubeCourse || null;
  }

  function progressApi() {
    var course = courseApi();
    return course && course.progress ? course.progress : null;
  }

  function lessonIdFor(card) {
    return document.body.getAttribute('data-lesson') || card.getAttribute('data-lab');
  }

  function plural(n, one, many) {
    return n + ' ' + (n === 1 ? one : (many || one + 's'));
  }

  function labMinutes(def) {
    if (def.minutes) return def.minutes;
    return Math.max(4, Math.round((def.tasks || []).length * 1.5));
  }

  function firstLine(text) {
    var line = String(text || '').split('\n')[0];
    return line.length > 60 ? line.slice(0, 57) + '…' : line;
  }

  function fileName(url) {
    return String(url || '').split('?')[0].split('/').slice(-2).join('/');
  }

  /* ------------------------------------------------------------------ audio synthesizer */

  var AudioContextClass = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
  var audioCtx = null;
  var soundButtons = [];

  function getAudioContext() {
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      try {
        audioCtx = new AudioContextClass();
      } catch (e) {
        return null;
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      try {
        var p = audioCtx.resume();
        if (p && typeof p.catch === 'function') {
          p.catch(function () {});
        }
      } catch (e) {}
    }
    return audioCtx;
  }

  function isSoundEnabled() {
    try {
      if (typeof localStorage !== 'undefined') {
        return localStorage.getItem('kubesim_sound') === 'true';
      }
    } catch (e) {}
    return false;
  }

  function setSoundEnabled(val) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('kubesim_sound', val ? 'true' : 'false');
      }
    } catch (e) {}
  }

  function synthSuccess(ctx) {
    var now = ctx.currentTime;
    // Crisp, subtle harmonic chime: C5 (523.25Hz) -> G5 (783.99Hz)
    var osc1 = ctx.createOscillator();
    var gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(523.25, now);
    gain1.gain.setValueAtTime(0.0001, now);
    gain1.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.29);

    var t2 = now + 0.08;
    var osc2 = ctx.createOscillator();
    var gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(783.99, t2);
    gain2.gain.setValueAtTime(0.0001, t2);
    gain2.gain.exponentialRampToValueAtTime(0.15, t2 + 0.02);
    gain2.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.45);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(t2);
    osc2.stop(t2 + 0.46);
  }

  function synthComplete(ctx) {
    var now = ctx.currentTime;
    // Celebratory 3-note ascending chord: C5 (523.25Hz) -> E5 (659.25Hz) -> G5 (783.99Hz)
    var notes = [
      { f: 523.25, d: 0.00, dur: 0.55, vol: 0.12 },
      { f: 659.25, d: 0.10, dur: 0.65, vol: 0.14 },
      { f: 783.99, d: 0.20, dur: 0.85, vol: 0.16 }
    ];
    notes.forEach(function (n) {
      var t = now + n.d;
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.f, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(n.vol, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + n.dur + 0.02);
    });
  }

  function synthError(ctx) {
    var now = ctx.currentTime;
    // Soft, low-frequency subtle notification: 150Hz -> 90Hz
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(150, now);
    osc.frequency.exponentialRampToValueAtTime(90, now + 0.18);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.23);
  }

  function synthPreview(ctx) {
    var now = ctx.currentTime;
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, now);
    osc.frequency.setValueAtTime(880.00, now + 0.05);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.17);
  }

  function updateSoundButtons() {
    var enabled = isSoundEnabled();
    soundButtons.forEach(function (btn) {
      btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      btn.setAttribute('title', enabled ? 'Sound effects on (click to mute)' : 'Toggle sound effects');
      btn.setAttribute('aria-label', enabled ? 'Sound effects on (click to mute)' : 'Toggle sound effects');
      if (enabled) {
        btn.classList.add('is-sound-on');
      } else {
        btn.classList.remove('is-sound-on');
      }
      btn.textContent = '';
      btn.appendChild(icon(enabled ? 'volume' : 'volumeMute'));
    });
  }

  function toggleSound() {
    var next = !isSoundEnabled();
    setSoundEnabled(next);
    updateSoundButtons();
    if (next) {
      try {
        var ctx = getAudioContext();
        if (ctx) synthPreview(ctx);
      } catch (e) {}
    }
    return next;
  }

  var audio = {
    isEnabled: isSoundEnabled,
    setEnabled: function (val) {
      setSoundEnabled(val);
      updateSoundButtons();
    },
    toggle: toggleSound,
    playSuccess: function () {
      if (!isSoundEnabled()) return;
      try {
        var ctx = getAudioContext();
        if (ctx) synthSuccess(ctx);
      } catch (e) {}
    },
    playComplete: function () {
      if (!isSoundEnabled()) return;
      try {
        var ctx = getAudioContext();
        if (ctx) synthComplete(ctx);
      } catch (e) {}
    },
    playError: function () {
      if (!isSoundEnabled()) return;
      try {
        var ctx = getAudioContext();
        if (ctx) synthError(ctx);
      } catch (e) {}
    },
    playPreview: function () {
      try {
        var ctx = getAudioContext();
        if (ctx) synthPreview(ctx);
      } catch (e) {}
    }
  };
  ui.audio = audio;

  var TERM_SIZES = [
    { id: 'sm', label: 'Small', rem: '0.8125rem' },
    { id: 'md', label: 'Medium', rem: '0.875rem' },
    { id: 'lg', label: 'Large', rem: '1rem' },
  ];

  function storedTermSize() {
    try {
      if (typeof localStorage !== 'undefined') {
        var v = localStorage.getItem('kubesim_term_size');
        for (var i = 0; i < TERM_SIZES.length; i++) if (TERM_SIZES[i].id === v) return i;
      }
    } catch (e) { /* storage blocked */ }
    return 1;
  }

  function applyTermSize(index) {
    var size = TERM_SIZES[index] || TERM_SIZES[1];
    if (ws && ws.root) ws.root.style.setProperty('--term-fs', size.rem);
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('kubesim_term_size', size.id);
    } catch (e) { /* storage blocked */ }
    return size;
  }

  /* Learners project these labs in classrooms and read them on laptops; the terminal
     was fixed at 14px.  Cycles small / medium / large and remembers the choice. */
  function buildTermFontControl() {
    var index = storedTermSize();
    var label = el('span', { class: 'term-size-label', text: TERM_SIZES[index].label });
    var button = el('button', {
      type: 'button', class: 'term-size-btn', title: 'Terminal text size',
    }, [icon('textSize'), label]);
    function sync() {
      var size = applyTermSize(index);
      label.textContent = size.label;
      button.setAttribute('aria-label', 'Terminal text size: ' + size.label + '. Activate to change.');
    }
    button.addEventListener('click', function () {
      index = (index + 1) % TERM_SIZES.length;
      sync();
    });
    sync();
    return button;
  }

  function buildSoundToggle(cls) {
    var enabled = isSoundEnabled();
    var btn = el('button', {
      type: 'button',
      class: cls || 'term-sound-btn',
      'aria-pressed': enabled ? 'true' : 'false',
      'aria-label': enabled ? 'Sound effects on (click to mute)' : 'Toggle sound effects',
      title: enabled ? 'Sound effects on (click to mute)' : 'Toggle sound effects'
    }, icon(enabled ? 'volume' : 'volumeMute'));

    if (enabled) btn.classList.add('is-sound-on');

    btn.addEventListener('click', function () {
      toggleSound();
    });

    soundButtons.push(btn);
    return btn;
  }

  /* ------------------------------------------------------------------ the lab card */

  function cardProblem(def) {
    // Engine files that failed point to a connection problem; a missing lab file alone means
    // the lab has not been written yet.
    var failed = (KS.loadErrors || []).filter(function (url) { return /\/sim\//.test(url); });
    if (failed.length) {
      return 'The lab could not load because ' + plural(failed.length, 'file') + ' failed to download (' +
        failed.map(fileName).join(', ') + '). Check your connection and reload the page.';
    }
    if (!def) return 'This lab is not available yet. You can still read the lesson and take the quiz.';
    if (typeof KS.startLab !== 'function' || !ui.terminal) return 'The lab engine is not ready. Reload the page to try again.';
    return null;
  }

  function renderCard(card) {
    var labId = card.getAttribute('data-lab');
    var def = KS.labs ? KS.labs[labId] : null;
    var panel = card.querySelector('.lab-panel');
    if (!panel) {
      panel = el('div', { class: 'lab-panel' });
      card.appendChild(panel);
    }
    panel.textContent = '';

    var problem = cardProblem(def);
    if (problem) {
      panel.setAttribute('data-state', 'error');
      var reload = el('button', { type: 'button', class: 'btn' }, [icon('reset'), 'Reload page']);
      reload.addEventListener('click', function () { window.location.reload(); });
      panel.appendChild(el('p', { class: 'lab-error', role: def ? 'alert' : null }, [icon('alert'), el('span', { text: problem })]));
      if (def || (KS.loadErrors || []).some(function (url) { return /\/sim\//.test(url); })) {
        panel.appendChild(el('div', { class: 'lab-actions' }, reload));
      }
      if (!def) panel.setAttribute('data-state', 'unavailable');
      return;
    }

    var session = sessions[labId] && !sessions[labId].destroyed ? sessions[labId] : null;
    var progress = progressApi();
    var record = progress ? progress.get(lessonIdFor(card)) : null;
    var everDone = !!(record && record.labDone) || !!(session && session.complete);
    var tasks = def.tasks || [];
    var doneCount = session ? countDone(session) : 0;
    panel.setAttribute('data-state', session ? (session.complete ? 'complete' : 'running') : (everDone ? 'complete' : 'ready'));

    var badge = null;
    if (everDone) badge = el('span', { class: 'lab-badge' }, [icon('check'), 'Completed']);
    else if (session) badge = el('span', { class: 'lab-badge is-progress', text: doneCount + ' of ' + tasks.length + ' done' });

    panel.appendChild(el('div', { class: 'lab-panel-head' }, [
      el('span', { class: 'lab-icon' }, icon('terminal')),
      el('div', { class: 'lab-panel-titles' }, [
        el('p', { class: 'lab-title', text: def.title || 'Hands-on lab' }),
        el('p', { class: 'lab-meta', text: plural(tasks.length, 'task') + ' · about ' + labMinutes(def) + ' min · runs in your browser' }),
      ]),
      badge,
    ]));

    var preview = el('ol', { class: 'lab-preview', 'aria-label': 'Tasks in this lab' });
    tasks.forEach(function (task, i) {
      var done = session ? session.statuses[i] === 'done' : everDone;
      preview.appendChild(el('li', { class: done ? 'is-done' : null }, [
        el('span', { class: 'lab-preview-mark', 'aria-hidden': 'true' }, done ? icon('check') : String(i + 1)),
        el('span', { class: 'lab-preview-title' }, [task.title || 'Task ' + (i + 1), done ? el('span', { class: 'sr-only', text: ' (done)' }) : null]),
      ]));
    });
    panel.appendChild(preview);

    var label = session ? (session.complete ? 'Open lab' : 'Continue lab') : (everDone ? 'Restart lab' : 'Start lab');
    var button = el('button', { type: 'button', class: 'btn btn-primary btn-lg lab-start' }, [
      icon(session ? 'terminal' : (everDone ? 'reset' : 'play')), label,
    ]);
    button.addEventListener('click', function () { openLab(card); });
    var note = session
      ? (session.complete ? 'Your terminal is still running.' : 'Your session is still running. Pick up where you left off.')
      : 'A simulated cluster starts in your browser. Nothing to install.';
    panel.appendChild(el('div', { class: 'lab-actions' }, [button, el('p', { class: 'lab-note', text: note })]));
  }

  function renderCards() {
    cards.forEach(renderCard);
  }

  /* ------------------------------------------------------------------ sessions */

  function createSession(card, def) {
    var s = {
      labId: card.getAttribute('data-lab'),
      lessonId: lessonIdFor(card),
      card: card,
      def: def,
      run: null,
      error: null,
      views: [],
      active: 0,
      statuses: [],
      expanded: [],
      complete: false,
      booted: false,
      destroyed: false,
      commands: 0,
      terminalCount: 0,
      lastPane: 'tasks',
      offs: [],
      poll: null,
    };
    try {
      s.run = KS.startLab(def, { realtime: true });
    } catch (err) {
      s.error = err;
      if (globalThis.console) console.error(err);
    }
    buildSessionDom(s);
    if (s.run && typeof s.run.on === 'function') {
      ['task', 'change', 'complete'].forEach(function (name) {
        try {
          var off = s.run.on(name, function () { syncTasks(s); });
          if (typeof off === 'function') s.offs.push(off);
        } catch (e) { /* optional */ }
      });
    }
    s.poll = window.setInterval(function () { syncTasks(s); }, 1000);
    return s;
  }

  function destroySession(s) {
    if (!s || s.destroyed) return;
    s.destroyed = true;
    window.clearInterval(s.poll);
    s.offs.forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
    s.views.forEach(function (entry) { entry.view.destroy(); });
    s.views = [];
    if (s.soundBtn) {
      soundButtons = soundButtons.filter(function (b) { return b !== s.soundBtn; });
    }
    try { if (s.run && typeof s.run.destroy === 'function') s.run.destroy(); } catch (e) { /* ignore */ }
    if (s.panelRoot.parentNode) s.panelRoot.parentNode.removeChild(s.panelRoot);
    if (s.termRoot.parentNode) s.termRoot.parentNode.removeChild(s.termRoot);
  }

  function countDone(s) {
    return s.statuses.filter(function (status) { return status === 'done'; }).length;
  }

  function taskDefs(s) {
    return s.def.tasks || [];
  }

  function displayStatus(s, i) {
    if (s.statuses[i] === 'done') return 'done';
    for (var j = 0; j < taskDefs(s).length; j++) {
      if (s.statuses[j] !== 'done') return j === i ? 'active' : 'pending';
    }
    return 'pending';
  }

  function nextLesson(s) {
    var course = courseApi();
    if (!course) return null;
    var lesson = typeof course.nextLesson === 'function' ? course.nextLesson(s.lessonId) : null;
    if (lesson) return { href: course.lessonUrl(lesson), label: 'Next lesson: ' + lesson.title };
    if (course.lesson && course.lesson(s.lessonId) && course.url) {
      return { href: course.url('reference/next-steps.html'), label: 'Next steps' };
    }
    return null;
  }

  /* ------------------------------------------------------------------ web preview */

  function parseUrl(str) {
    var m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/:]+)(?::(\d+))?(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/.exec(str);
    if (!m) return null;
    return {
      scheme: m[1] ? m[1].toLowerCase() : 'http',
      host: m[2],
      port: m[3] ? parseInt(m[3], 10) : (m[1] === 'https' ? 443 : 80),
      path: m[4] || '/',
      query: m[5] ? '?' + m[5] : ''
    };
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function detectActiveEndpoints(s) {
    if (!s.run || !s.run.cluster) return [];
    var cluster = s.run.cluster;
    var list = [];
    var seen = Object.create(null);

    // 1. Check Port Forwards
    if (cluster.network && typeof cluster.network.listPortForwards === 'function') {
      var forwards = cluster.network.listPortForwards();
      forwards.forEach(function (f) {
        var u = 'http://localhost:' + f.localPort;
        if (!seen[u]) {
          seen[u] = true;
          list.push({ url: u, label: 'localhost:' + f.localPort, desc: (f.pod || f.target || 'forward'), type: 'port-forward' });
        }
      });
    }

    // 2. Check NodePort Services
    var svcs = (typeof cluster._list === 'function' ? cluster._list('services', null) : []) || [];
    svcs.forEach(function (svc) {
      (svc.spec && svc.spec.ports || []).forEach(function (p) {
        if (p.nodePort) {
          var u = 'http://192.168.49.2:' + p.nodePort;
          if (!seen[u]) {
            seen[u] = true;
            list.push({ url: u, label: svc.metadata.name + ':' + p.nodePort, desc: 'NodePort', type: 'nodeport' });
          }
        }
      });
    });

    // 3. Check LoadBalancer Services
    svcs.forEach(function (svc) {
      if (svc.spec && svc.spec.type === 'LoadBalancer' && svc.status && svc.status.loadBalancer && svc.status.loadBalancer.ingress) {
        svc.status.loadBalancer.ingress.forEach(function (ing) {
          if (ing.ip) {
            var u = 'http://' + ing.ip;
            if (!seen[u]) {
              seen[u] = true;
              list.push({ url: u, label: svc.metadata.name + ' (' + ing.ip + ')', desc: 'LoadBalancer', type: 'loadbalancer' });
            }
          }
        });
      }
    });

    return list;
  }

  function updateWebEndpoints(s) {
    if (!s || !s.previewQuickList) return;
    var endpoints = detectActiveEndpoints(s);

    if (endpoints.length > 0) {
      if (s.previewBadge) {
        s.previewBadge.hidden = false;
      }
      if (!s.previewUrlVisited && s.previewUrlInput && (!s.previewUrlInput.value || s.previewUrlInput.value === 'http://localhost:8080')) {
        s.previewUrlInput.value = endpoints[0].url;
      }
    } else {
      if (s.previewBadge) s.previewBadge.hidden = true;
    }

    var key = endpoints.map(function (e) { return e.url; }).join('|');
    if (s.previewEndpointsKey !== key) {
      s.previewEndpointsKey = key;
      s.previewQuickList.textContent = '';
      if (endpoints.length > 0) {
        var label = el('span', { class: 'browser-quick-label', text: 'Endpoints:' });
        s.previewQuickList.appendChild(label);
        endpoints.forEach(function (ep) {
          var chip = el('button', {
            type: 'button',
            class: 'browser-endpoint-chip',
            title: 'Navigate to ' + ep.url + ' (' + ep.desc + ')'
          }, [icon('globe'), el('span', { text: ep.label })]);
          chip.addEventListener('click', function () {
            s.previewUrlVisited = true;
            navigatePreview(s, ep.url, true);
          });
          s.previewQuickList.appendChild(chip);
        });
      }
    }
  }

  function renderBrowserErrorHtml(url, errCode, host, port) {
    var title = errCode === 'timeout' ? 'Connection Timed Out' : 'This site can’t be reached';
    var errLabel = errCode === 'timeout' ? 'ERR_CONNECTION_TIMED_OUT' : 'ERR_CONNECTION_REFUSED';
    var safeHost = escapeHtml(host);
    var safePort = escapeHtml(port);

    return [
      '<!doctype html>',
      '<html><head><meta charset="utf-8">',
      '<style>',
      '  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #0f172a; color: #94a3b8; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 1.5rem; box-sizing: border-box; }',
      '  .card { max-width: 500px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 2rem; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.5); text-align: left; }',
      '  .icon { width: 40px; height: 40px; color: #ef4444; margin-bottom: 1rem; }',
      '  h1 { font-size: 1.3rem; color: #f8fafc; margin: 0 0 0.5rem; font-weight: 600; }',
      '  p { margin: 0 0 1.25rem; font-size: 0.9rem; line-height: 1.55; }',
      '  .code-pill { background: #0f172a; border: 1px solid #334155; padding: 0.15rem 0.4rem; border-radius: 4px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.85em; color: #38bdf8; }',
      '  .hints-box { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 1rem; margin-top: 1.25rem; }',
      '  .hints-title { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 700; color: #64748b; margin-bottom: 0.5rem; }',
      '  ul { margin: 0; padding-left: 1.25rem; font-size: 0.85rem; color: #cbd5e1; }',
      '  li { margin-bottom: 0.35rem; }',
      '  .err-tag { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.75rem; color: #64748b; margin-top: 1.25rem; text-align: right; }',
      '</style></head><body>',
      '<div class="card">',
      '  <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
      '  <h1>' + title + '</h1>',
      '  <p><span class="code-pill">' + safeHost + (String(safePort) !== '80' ? ':' + safePort : '') + '</span> refused to connect.</p>',
      '  <div class="hints-box">',
      '    <div class="hints-title">Kubernetes Diagnostics</div>',
      '    <ul>',
      '      <li>Are the Pods in <span class="code-pill">Running</span> state? (<code>kubectl get pods</code>)</li>',
      '      <li>Is the Service exposing a port? (<code>kubectl get svc</code>)</li>',
      '      <li>For NodePort: check URL with <code>minikube service &lt;name&gt; --url</code></li>',
      '      <li>For port-forward: check <code>kubectl port-forward svc/&lt;name&gt; &lt;port&gt;:80</code></li>',
      '    </ul>',
      '  </div>',
      '  <div class="err-tag">' + errLabel + '</div>',
      '</div>',
      '</body></html>'
    ].join('\n');
  }

  function navigatePreview(s, targetUrl, pushHistory) {
    if (!s.run || !s.run.cluster) return;
    var cluster = s.run.cluster;
    var net = cluster.network;
    if (!net) return;

    var raw = String(targetUrl || '').trim();
    if (!raw) {
      var endpoints = detectActiveEndpoints(s);
      raw = endpoints.length ? endpoints[0].url : 'http://localhost:8080';
    }
    if (!/^https?:\/\//i.test(raw)) {
      raw = 'http://' + raw;
    }

    if (pushHistory !== false) {
      if (s.previewHistoryIdx < s.previewHistory.length - 1) {
        s.previewHistory = s.previewHistory.slice(0, s.previewHistoryIdx + 1);
      }
      s.previewHistory.push(raw);
      s.previewHistoryIdx = s.previewHistory.length - 1;
    }

    if (s.previewBackBtn) s.previewBackBtn.disabled = s.previewHistoryIdx <= 0;
    if (s.previewFwdBtn) s.previewFwdBtn.disabled = s.previewHistoryIdx >= s.previewHistory.length - 1;
    if (s.previewUrlInput) s.previewUrlInput.value = raw;

    s.previewStatusBadge.className = 'browser-status-badge is-loading';
    s.previewStatusText.textContent = 'Loading...';

    var res;
    try {
      res = net.http({
        source: { kind: 'host' },
        url: raw,
        method: 'GET',
        headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        timeoutMs: 3000
      });
    } catch (e) {
      res = { ok: false, error: 'exception', message: String(e) };
    }

    var parsed = parseUrl(raw);
    var host = (parsed && parsed.host) || raw;
    var port = (parsed && parsed.port) || 80;

    if (res && res.ok) {
      var status = res.status || 200;
      s.previewStatusBadge.className = 'browser-status-badge is-ok';
      s.previewStatusText.textContent = status + ' ' + (res.statusText || 'OK');

      var body = res.body == null ? '' : String(res.body);
      var contentType = (res.headers && (res.headers['Content-Type'] || res.headers['content-type'])) || '';

      if (/json/i.test(contentType) || (body.charAt(0) === '{' && body.slice(-1) === '}')) {
        try {
          var formatted = JSON.stringify(JSON.parse(body), null, 2);
          s.previewFrame.srcdoc = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:1.5rem;background:#0f172a;color:#10b981;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;line-height:1.5;}pre{margin:0;white-space:pre-wrap;}</style></head><body><pre>' + escapeHtml(formatted) + '</pre></body></html>';
        } catch (err) {
          s.previewFrame.srcdoc = '<!doctype html><html><body style="font-family:monospace;padding:1rem;"><pre>' + escapeHtml(body) + '</pre></body></html>';
        }
      } else {
        if (!/<!doctype|<html/i.test(body)) {
          body = '<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui,-apple-system,sans-serif;padding:2rem;line-height:1.6;color:#1e293b;}</style></head><body>' + body + '</body></html>';
        }
        s.previewFrame.srcdoc = body;
      }
    } else {
      var errCode = (res && res.error) || 'refused';
      s.previewStatusBadge.className = 'browser-status-badge is-error';
      s.previewStatusText.textContent = errCode === 'timeout' ? 'Timeout' : 'Offline';

      var errorHtml = renderBrowserErrorHtml(raw, errCode, host, port);
      s.previewFrame.srcdoc = errorHtml;
    }
  }

  function buildWebPreviewPane(s) {
    var pane = el('div', { class: 'web-preview-pane', hidden: true });

    s.previewHistory = [];
    s.previewHistoryIdx = -1;
    s.previewEndpointsKey = '';
    s.previewUrlVisited = false;

    var backBtn = el('button', { type: 'button', class: 'browser-btn', 'aria-label': 'Back', title: 'Back', disabled: true }, icon('arrowLeft'));
    var fwdBtn = el('button', { type: 'button', class: 'browser-btn', 'aria-label': 'Forward', title: 'Forward', disabled: true }, icon('arrowRightSm'));
    var reloadBtn = el('button', { type: 'button', class: 'browser-btn', 'aria-label': 'Reload', title: 'Reload' }, icon('refresh'));
    s.previewBackBtn = backBtn;
    s.previewFwdBtn = fwdBtn;

    backBtn.addEventListener('click', function () {
      if (s.previewHistoryIdx > 0) {
        s.previewHistoryIdx--;
        navigatePreview(s, s.previewHistory[s.previewHistoryIdx], false);
      }
    });

    fwdBtn.addEventListener('click', function () {
      if (s.previewHistoryIdx < s.previewHistory.length - 1) {
        s.previewHistoryIdx++;
        navigatePreview(s, s.previewHistory[s.previewHistoryIdx], false);
      }
    });

    reloadBtn.addEventListener('click', function () {
      navigatePreview(s, s.previewUrlInput.value, false);
    });

    var navGroup = el('div', { class: 'browser-nav-group' }, [backBtn, fwdBtn, reloadBtn]);

    var lockIcon = el('span', { class: 'browser-lock-icon', 'aria-hidden': 'true' }, icon('lock'));
    var urlInput = el('input', {
      type: 'text',
      class: 'browser-url-input',
      value: 'http://localhost:8080',
      placeholder: 'Enter URL (e.g. http://192.168.49.2:30080 or http://localhost:8080)',
      spellcheck: 'false',
      autocomplete: 'off'
    });
    s.previewUrlInput = urlInput;
    var goBtn = el('button', { type: 'submit', class: 'browser-go-btn', title: 'Navigate' }, el('span', { text: 'Go' }));

    var addressForm = el('form', { class: 'browser-address-form' }, [
      lockIcon, urlInput, goBtn
    ]);

    addressForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      s.previewUrlVisited = true;
      navigatePreview(s, urlInput.value, true);
    });

    var statusDot = el('span', { class: 'browser-status-dot' });
    var statusText = el('span', { class: 'browser-status-text', text: 'Ready' });
    var statusBadge = el('div', { class: 'browser-status-badge is-ready' }, [statusDot, statusText]);
    s.previewStatusDot = statusDot;
    s.previewStatusText = statusText;
    s.previewStatusBadge = statusBadge;

    var toolbar = el('div', { class: 'browser-toolbar' }, [
      navGroup, addressForm, statusBadge
    ]);

    var quickList = el('div', { class: 'browser-quick-bar' });
    s.previewQuickList = quickList;

    var frame = el('iframe', {
      class: 'browser-frame',
      sandbox: 'allow-same-origin',
      title: 'Web Application Preview'
    });
    s.previewFrame = frame;

    var viewport = el('div', { class: 'browser-viewport' }, frame);

    pane.appendChild(toolbar);
    pane.appendChild(quickList);
    pane.appendChild(viewport);

    return pane;
  }

  function selectWebPreview(s, autoNavigate) {
    if (!s.previewPane) return;
    s.previewActive = true;
    s.views.forEach(function (entry) {
      entry.view.el.hidden = true;
      entry.button.setAttribute('aria-pressed', 'false');
      entry.wrap.classList.remove('is-active');
    });
    s.previewPane.hidden = false;
    s.previewTabBtn.setAttribute('aria-pressed', 'true');
    s.previewWrap.classList.add('is-active');
    if (autoNavigate) {
      navigatePreview(s, s.previewUrlInput ? s.previewUrlInput.value : '');
    }
  }

  /* ------------------------------------------------------------------ per-session DOM */

  function buildSessionDom(s) {
    var def = s.def;
    s.taskEls = [];
    var list = el('ol', { class: 'lab-tasklist' });
    taskDefs(s).forEach(function (task, i) { list.appendChild(buildTask(s, task, i)); });
    s.doneCard = buildDoneCard(s);
    s.panelRoot = el('div', { class: 'lab-tasks-inner' }, [
      def.intro ? trustedHtml(el('div', { class: 'lab-intro' }), def.intro) : null,
      list,
      s.doneCard,
    ]);

    s.tabList = el('div', { class: 'term-tab-list' });
    var add = el('button', { type: 'button', class: 'term-tab-add', 'aria-label': 'Open another terminal', title: 'Open another terminal' }, icon('plus'));
    add.addEventListener('click', function () { openAnotherTerminal(s); });
    s.addButton = add;

    s.previewBadge = el('span', { class: 'term-preview-badge', text: 'Live', hidden: true });
    s.previewTabBtn = el('button', {
      type: 'button',
      class: 'term-tab term-tab-preview',
      'aria-pressed': 'false',
      title: 'Open Web Preview browser'
    }, [icon('globe'), el('span', { text: 'Web Preview' }), s.previewBadge]);
    s.previewWrap = el('div', { class: 'term-tab-wrap term-tab-preview-wrap' }, s.previewTabBtn);
    s.previewTabBtn.addEventListener('click', function () { selectWebPreview(s, true); });

    s.termStack = el('div', { class: 'term-stack' });
    s.previewPane = buildWebPreviewPane(s);
    s.termStack.appendChild(s.previewPane);

    /* The sound toggle lives in the lab header only; it used to render twice. */
    s.termSizeBtn = buildTermFontControl();

    s.termRoot = el('div', { class: 'lab-term-inner' }, [
      el('div', { class: 'term-tabs', role: 'group', 'aria-label': 'Terminals and Web Preview' }, [
        s.tabList, add, s.previewWrap,
        el('span', { class: 'term-help', 'aria-hidden': 'true', text: 'Tab completes · ↑ ↓ history · Ctrl+C stops' }),
        s.termSizeBtn,
      ]),
      s.termStack,
    ]);
    renderTaskStates(s);
  }

  function buildTask(s, task, i) {
    var contentId = 'lab-task-' + s.labId + '-' + i;
    var stateText = el('span', { class: 'sr-only' });
    var toggle = el('button', { type: 'button', class: 'lab-task-toggle', 'aria-expanded': 'false', 'aria-controls': contentId }, [
      el('span', { class: 'lab-task-marker', 'aria-hidden': 'true' }, [
        el('span', { class: 'lab-task-num', text: String(i + 1) }), icon('check', 'lab-task-check'),
      ]),
      el('span', { class: 'lab-task-name' }, [el('span', { class: 'sr-only', text: 'Task ' + (i + 1) + ': ' }), task.title || 'Task ' + (i + 1), stateText]),
    ]);
    toggle.addEventListener('click', function () {
      var open = toggle.getAttribute('aria-expanded') === 'true';
      s.expanded[i] = !open;
      renderTaskStates(s);
    });

    var body = trustedHtml(el('div', { class: 'lab-task-body' }), task.body);
    /* "What happens": a short piece of theory that explains what the step does inside the
       cluster. It sits in the Task panel itself, so it is read alongside the instruction. */
    if (task.learn) {
      body.appendChild(el('div', { class: 'lab-learn' }, [
        el('p', { class: 'lab-learn-label' }, [icon('book'), el('span', { text: 'What happens' })]),
        trustedHtml(el('div', { class: 'lab-learn-body' }), task.learn),
      ]));
    }
    var hintBox = null;
    var solutionBox = null;

    if (task.hint) {
      hintBox = el('div', { class: 'lab-hint', id: contentId + '-hint', role: 'tabpanel', hidden: true,
        'aria-labelledby': contentId + '-hint-tab' },
        trustedHtml(el('div', { class: 'lab-hint-body' }), task.hint));
    }

    var commands = Array.isArray(task.solution) ? task.solution : (task.solution ? [task.solution] : []);
    if (commands.length) {
      solutionBox = el('div', { class: 'lab-solution', id: contentId + '-solution', role: 'tabpanel', hidden: true,
        'aria-labelledby': contentId + '-solution-tab' }, [
        el('p', { class: 'lab-solution-label', text: commands.length > 1 ? 'Run these commands in order:' : 'Run this command:' }),
      ]);
      commands.forEach(function (command) {
        var paste = el('button', { type: 'button', class: 'lab-paste', 'aria-label': 'Paste into the terminal: ' + firstLine(command), title: 'Paste into the terminal' }, [
          icon('paste'), el('span', { text: 'Paste' }),
        ]);
        paste.addEventListener('click', function () { pasteCommand(s, command); });
        solutionBox.appendChild(el('div', { class: 'lab-sol-cmd' }, [el('pre', null, el('code', { text: command })), paste]));
      });
    }

    /* Hint and solution used to expand inside the card, pushing the remaining tasks
       down the panel mid-read.  As tabs they swap in place and the layout holds. */
    var panels = [{ id: 'task', label: 'Task', node: body, icon: 'list' }];
    if (hintBox) panels.push({ id: 'hint', label: 'Hint', node: hintBox, icon: 'bulb' });
    if (solutionBox) panels.push({ id: 'solution', label: 'Solution', node: solutionBox, icon: 'eye' });

    body.id = contentId + '-task';
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', contentId + '-task-tab');

    var tabButtons = [];
    var tabs = null;

    function selectPanel(index) {
      panels.forEach(function (panel, i) {
        var on = i === index;
        panel.node.hidden = !on;
        tabButtons[i].setAttribute('aria-selected', on ? 'true' : 'false');
        tabButtons[i].setAttribute('tabindex', on ? '0' : '-1');
        tabButtons[i].classList.toggle('is-active', on);
      });
    }

    if (panels.length > 1) {
      tabs = el('div', { class: 'lab-task-tabs', role: 'tablist', 'aria-label': 'Task, hint and solution' });
      panels.forEach(function (panel, i) {
        var btn = el('button', {
          type: 'button', class: 'lab-task-tab', role: 'tab', id: contentId + '-' + panel.id + '-tab',
          'aria-controls': panel.node.id, 'aria-selected': i === 0 ? 'true' : 'false', tabindex: i === 0 ? '0' : '-1',
        }, [icon(panel.icon), el('span', { text: panel.label })]);
        btn.addEventListener('click', function () { selectPanel(i); });
        btn.addEventListener('keydown', function (event) {
          var dir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          if (!dir) return;
          event.preventDefault();
          var next = (i + dir + panels.length) % panels.length;
          selectPanel(next);
          tabButtons[next].focus();
        });
        tabButtons.push(btn);
        tabs.appendChild(btn);
      });
      selectPanel(0);
    }

    var content = el('div', { class: 'lab-task-content', id: contentId, hidden: true }, [
      tabs, body, hintBox, solutionBox,
    ]);
    var li = el('li', { class: 'lab-task is-pending' }, [el('h3', { class: 'lab-task-title' }, toggle), content]);
    s.taskEls.push({ li: li, toggle: toggle, content: content, state: stateText });
    return li;
  }

  function buildDoneCard(s) {
    var next = nextLesson(s);
    var back = el('button', { type: 'button', class: 'btn' }, 'Back to the lesson');
    back.addEventListener('click', closeWorkspace);
    var keep = el('button', { type: 'button', class: 'btn btn-quiet' }, [icon('terminal'), 'Keep exploring']);
    keep.addEventListener('click', function () {
      setPane('terminal');
      focusTerminal(s);
    });
    return el('div', { class: 'lab-done', hidden: true, tabindex: '-1' }, [
      el('div', { class: 'lab-done-badge', 'aria-hidden': 'true' }, icon('check')),
      el('h3', { class: 'lab-done-title', text: 'Lab complete' }),
      trustedHtml(el('div', { class: 'lab-done-text' }), s.def.done || '<p>You finished every task in this lab.</p>'),
      el('div', { class: 'lab-done-actions' }, [
        next ? el('a', { class: 'btn btn-primary', href: next.href }, [next.label, icon('arrowRight')]) : null,
        back,
        keep,
      ]),
    ]);
  }

  /* ------------------------------------------------------------------ task state */

  function renderTaskStates(s) {
    s.taskEls.forEach(function (t, i) {
      var status = displayStatus(s, i);
      var expanded = status !== 'pending' && (s.expanded[i] !== undefined ? s.expanded[i] : status === 'active');
      t.li.classList.remove('is-pending', 'is-active', 'is-done');
      t.li.classList.add('is-' + status);
      t.toggle.disabled = status === 'pending';
      t.toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      t.content.hidden = !expanded;
      t.state.textContent = status === 'done' ? ' (done)' : status === 'active' ? ' (current task)' : ' (locked until the tasks before it are done)';
    });
  }

  function syncTasks(s) {
    if (!s || s.destroyed || !s.run || !s.booted) return;
    var tasks = Array.isArray(s.run.tasks) ? s.run.tasks : [];
    var newlyDone = [];
    var changed = false;
    tasks.forEach(function (task, i) {
      var status = task && task.status === 'done' ? 'done' : (task && task.status) || 'pending';
      var was = s.statuses[i];
      if (was === status) return;
      changed = true;
      s.statuses[i] = status;
      if (status === 'done') {
        s.expanded[i] = undefined;
        recordTask(s, i);
        if (was !== undefined) newlyDone.push(i);
      }
    });
    updateWebEndpoints(s);
    if (!changed) return;
    var nextActive = -1;
    for (var j = 0; j < taskDefs(s).length; j++) {
      if (s.statuses[j] !== 'done') { nextActive = j; break; }
    }
    if (nextActive >= 0 && newlyDone.length) s.expanded[nextActive] = undefined;
    renderTaskStates(s);
    updateProgress(s);
    newlyDone.forEach(function (i) {
      audio.playSuccess();
      celebrate(s, i, nextActive);
    });
    var total = taskDefs(s).length;
    if (total && countDone(s) >= total) completeLab(s);
  }

  function recordTask(s, i) {
    var progress = progressApi();
    var task = taskDefs(s)[i];
    if (progress && task) progress.taskDone(s.lessonId, task.id || String(i));
  }

  function celebrate(s, i, nextActive) {
    var t = s.taskEls[i];
    var task = taskDefs(s)[i] || {};
    if (t) {
      t.li.classList.add('is-just-done');
      window.setTimeout(function () { t.li.classList.remove('is-just-done'); }, 1400);
    }
    var nextTask = nextActive >= 0 ? taskDefs(s)[nextActive] : null;
    announce('Task ' + (i + 1) + ' done: ' + (task.title || '') + '.' + (nextTask ? ' Next: ' + nextTask.title + '.' : ''));
    if (nextTask && s.taskEls[nextActive]) {
      var target = s.taskEls[nextActive].li;
      target.classList.add('is-just-active');
      window.setTimeout(function () { target.classList.remove('is-just-active'); }, 900);
      scrollTaskIntoView(target);
    }
    if (current === s && isNarrow() && ws && ws.root.getAttribute('data-pane') === 'terminal' && nextTask) {
      showToast('Task ' + (i + 1) + ' done. Next: ' + nextTask.title, 'View task', function () {
        setPane('tasks');
        var next = s.taskEls[nextActive];
        if (next) { scrollTaskIntoView(next.li); next.toggle.focus({ preventScroll: true }); }
      });
    }
  }

  function scrollTaskIntoView(node) {
    if (!ws || !node || ws.root.hidden) return;
    var pane = ws.tasksPane;
    if (!pane.getClientRects().length) { pendingScroll = node; return; } // hidden pane: no layout yet
    pendingScroll = null;
    var top = node.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 16;
    if (pane.scrollTo) pane.scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? 'auto' : 'smooth' });
    else pane.scrollTop = Math.max(0, top);
  }

  function completeLab(s) {
    if (s.complete) return;
    s.complete = true;
    var progress = progressApi();
    if (progress) progress.labDone(s.lessonId);
    s.doneCard.hidden = false;
    audio.playComplete();
    announce('Lab complete. You finished all ' + taskDefs(s).length + ' tasks.');
    if (current === s && ws && !ws.root.hidden) {
      if (isNarrow() && ws.root.getAttribute('data-pane') === 'terminal') {
        showToast('Lab complete. Well done!', 'View', function () {
          setPane('tasks');
          scrollTaskIntoView(s.doneCard);
          s.doneCard.focus({ preventScroll: true });
        });
      } else {
        window.setTimeout(function () { scrollTaskIntoView(s.doneCard); }, 250);
      }
    }
    renderCard(s.card);
  }

  /* A passive count-up, not a countdown: CKA and CKS are timed, so practising with the
     clock visible helps, but pressure in lesson four does not. */
  var clockTick = null;

  function formatClock(ms) {
    var total = Math.floor(ms / 1000);
    var m = Math.floor(total / 60);
    var sec = total % 60;
    return m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function renderClock(s) {
    if (!ws || !s) return;
    var elapsed = (s.elapsedMs || 0) + (s.clockStartedAt ? Date.now() - s.clockStartedAt : 0);
    ws.clock.textContent = formatClock(elapsed);
  }

  function startClock(s) {
    if (!s) return;
    if (!s.clockStartedAt) s.clockStartedAt = Date.now();
    renderClock(s);
    if (clockTick) clearInterval(clockTick);
    clockTick = setInterval(function () { renderClock(s); }, 1000);
  }

  function stopClock(s) {
    if (clockTick) { clearInterval(clockTick); clockTick = null; }
    if (s && s.clockStartedAt) {
      s.elapsedMs = (s.elapsedMs || 0) + (Date.now() - s.clockStartedAt);
      s.clockStartedAt = null;
    }
  }

  function updateProgress(s) {
    if (!ws || current !== s) return;
    var total = taskDefs(s).length;
    var done = countDone(s);
    ws.count.textContent = done + ' / ' + total + ' tasks';
    ws.meter.setAttribute('aria-valuenow', String(done));
    ws.meter.setAttribute('aria-valuemax', String(total));

    /* One segment per task: done, current, or still ahead. */
    if (ws.meter.childNodes.length !== total) {
      ws.meter.textContent = '';
      for (var n = 0; n < total; n++) ws.meter.appendChild(el('span', { class: 'lab-ws-step' }));
    }
    var active = typeof s.active === 'number' ? s.active : done;
    Array.prototype.forEach.call(ws.meter.childNodes, function (seg, i) {
      seg.className = 'lab-ws-step' + (i < done ? ' is-done' : (i === active ? ' is-active' : ''));
    });
    ws.switchCount.textContent = done + '/' + total;
    ws.root.classList.toggle('is-complete', !!total && done >= total);
  }

  /* ------------------------------------------------------------------ terminals */

  function addTerminal(s, term, busy) {
    s.terminalCount += 1;
    var label = 'Terminal ' + s.terminalCount;
    var view = ui.terminal.create(term, {
      label: label, busy: !!busy,
      exitHint: 'This lab terminal stays open. To leave the lab, use the Exit lab button.',
    });
    var button = el('button', { type: 'button', class: 'term-tab', 'aria-pressed': 'false' }, [icon('terminal'), el('span', { text: label })]);
    var close = s.views.length ? el('button', { type: 'button', class: 'term-tab-close', 'aria-label': 'Close ' + label, title: 'Close ' + label }, icon('close')) : null;
    var entry = { view: view, button: button, close: close, wrap: el('div', { class: 'term-tab-wrap' }, [button, close]), label: label };
    button.addEventListener('click', function () { selectTerminal(s, s.views.indexOf(entry), true); });
    if (close) close.addEventListener('click', function () { closeTerminal(s, entry); });
    view.on('command', function () {
      s.commands += 1;
      window.setTimeout(function () { syncTasks(s); }, 30);
    });
    s.views.push(entry);
    s.tabList.appendChild(entry.wrap);
    s.termStack.appendChild(view.el);
    selectTerminal(s, s.views.length - 1, false);
    s.addButton.disabled = s.views.length >= MAX_TERMINALS;
    return entry;
  }

  function openAnotherTerminal(s) {
    if (!s.run || !s.run.world || typeof s.run.world.openTerminal !== 'function' || s.views.length >= MAX_TERMINALS) return;
    var term;
    try { term = s.run.world.openTerminal(); } catch (err) { if (globalThis.console) console.error(err); return; }
    var entry = addTerminal(s, term, false);
    entry.view.focus();
    announce(entry.label + ' opened.');
  }

  function selectTerminal(s, index, focus) {
    if (index < 0 || index >= s.views.length) return;
    s.active = index;
    if (s.previewActive) {
      s.previewActive = false;
      if (s.previewPane) s.previewPane.hidden = true;
      if (s.previewTabBtn) s.previewTabBtn.setAttribute('aria-pressed', 'false');
      if (s.previewWrap) s.previewWrap.classList.remove('is-active');
    }
    s.views.forEach(function (entry, i) {
      var on = i === index;
      entry.view.el.hidden = !on;
      entry.button.setAttribute('aria-pressed', on ? 'true' : 'false');
      entry.wrap.classList.toggle('is-active', on);
    });
    s.views[index].view.scrollToEnd();
    if (focus) s.views[index].view.focus();
  }

  function closeTerminal(s, entry) {
    var index = s.views.indexOf(entry);
    if (index <= 0) return;
    entry.view.destroy();
    if (entry.wrap.parentNode) entry.wrap.parentNode.removeChild(entry.wrap);
    s.views.splice(index, 1);
    s.addButton.disabled = s.views.length >= MAX_TERMINALS;
    selectTerminal(s, Math.min(index, s.views.length - 1), true);
    announce(entry.label + ' closed.');
  }

  function activeView(s) {
    return s && s.views[s.active] ? s.views[s.active].view : null;
  }

  function focusTerminal(s) {
    var view = activeView(s);
    if (view) view.focus();
  }

  function pasteCommand(s, command) {
    var view = activeView(s);
    if (!view) return;
    setPane('terminal');
    view.type(command);
  }

  /* ------------------------------------------------------------------ boot sequence */

  // Same default as the cluster (cluster.js resolveOptions): kindnet for containerd or several nodes,
  // bridge only for the docker runtime on a single node.
  function cniName(cluster, nodes) {
    var names = { bridge: 'bridge CNI', kindnet: 'kindnet CNI', calico: 'Calico CNI (NetworkPolicy enforced)', cilium: 'Cilium CNI (NetworkPolicy enforced)' };
    var cni = cluster.cni || (cluster.runtime === 'docker' && nodes === 1 ? 'bridge' : 'kindnet');
    return names[cni] || String(cni) + ' CNI';
  }

  function ok(text) {
    return [{ t: '  ✓ ', c: 'green' }, { t: text }];
  }

  function bootLines(def) {
    var cluster = def.cluster || {};
    var v = KS.versions || {};
    var nodes = Array.isArray(cluster.nodes) ? cluster.nodes.length : (cluster.nodes || 1);
    if (cluster.started === false) {
      return [
        [{ t: 'Preparing your workstation…', c: 'bold' }],
        ok('kubectl ' + v.kubectl + ', minikube ' + v.minikube + ' and helm ' + v.helm + ' installed'),
        ok('Docker Engine ' + v.docker + ' running'),
        [{ t: '  No cluster is running yet.', c: 'gray' }],
      ];
    }
    var addons = ['storage-provisioner', 'default-storageclass'].concat(cluster.addons || []);
    var workers = [];
    for (var i = 2; i <= nodes; i++) workers.push('minikube-m0' + i);
    return [
      [{ t: 'Provisioning a ' + nodes + '-node Minikube cluster…', c: 'bold' }],
      ok('Control plane ready (Kubernetes ' + v.kubernetes + (cluster.runtime === 'docker' ? ' on Docker ' + v.docker : ' on containerd ' + v.containerd) + ')'),
      workers.length ? ok('Worker ' + (workers.length === 1 ? 'node' : 'nodes') + ' joined: ' + workers.join(', ')) : null,
      ok('Networking: ' + cniName(cluster, nodes)),
      ok('Add-ons: ' + addons.join(', ')),
      ok('kubectl is configured to use the "minikube" context'),
    ].filter(Boolean);
  }

  function writeSlowly(lines, write) {
    return new Promise(function (resolve) {
      var i = 0;
      var gap = Math.max(150, Math.floor(BOOT_MS / Math.max(1, lines.length)));
      (function next() {
        if (i >= lines.length) { resolve(); return; }
        write(lines[i]);
        i += 1;
        window.setTimeout(next, i === 1 ? 300 : gap);
      })();
    });
  }

  function boot(s) {
    s.booted = true;
    var lines = bootLines(s.def);
    var entry = s.run && s.run.terminal ? addTerminal(s, s.run.terminal, true) : null;
    var write = function (line) { if (entry) entry.view.write(line); };
    var ready = s.error ? Promise.resolve(false) : Promise.resolve(s.run && s.run.ready).then(function () { return true; }, function (err) {
      s.error = err;
      if (globalThis.console) console.error(err);
      return false;
    });
    var shown = reducedMotion() || !entry ? Promise.resolve(lines.forEach(write)) : writeSlowly(lines, write);
    Promise.all([ready, shown]).then(function (results) {
      if (s.destroyed) return;
      if (!entry && results[0] && s.run && s.run.terminal) {
        entry = addTerminal(s, s.run.terminal, true);
        lines.forEach(function (line) { entry.view.write(line); });
      }
      if (!results[0] || !entry) {
        showEngineError(s, entry);
        return;
      }
      entry.view.write([{ t: 'Ready. ', c: 'green bold' }, { t: 'Your tasks are checked automatically as you work.', c: 'gray' }]);
      entry.view.write('');
      entry.view.setBusy(false);
      syncTasks(s);
      if (current === s && ws && !ws.root.hidden && !isNarrow() && !ws.root.querySelector('.lab-confirm-backdrop')) entry.view.focus();
    });
  }

  function showEngineError(s, entry) {
    var message = (s.error && (s.error.message || String(s.error))) || 'the simulator did not start';
    if (entry) {
      entry.view.write('');
      entry.view.write([{ t: 'The lab could not start: ' + message, c: 'red' }]);
      entry.view.write([{ t: 'Reload the page to try again.', c: 'gray' }]);
    } else {
      var reload = el('button', { type: 'button', class: 'btn' }, [icon('reset'), 'Reload page']);
      reload.addEventListener('click', function () { window.location.reload(); });
      s.termStack.appendChild(el('div', { class: 'lab-term-error', role: 'alert' }, [
        el('p', { text: 'The lab could not start: ' + message + '.' }), reload,
      ]));
    }
    announce('The lab could not start.');
  }

  /* ------------------------------------------------------------------ workspace */

  var SPLIT_MIN = 22;   /* percent of the workspace width */
  var SPLIT_MAX = 60;
  var SPLIT_DEFAULT = 34;

  function storedSplit() {
    try {
      if (typeof localStorage !== 'undefined') {
        var v = parseFloat(localStorage.getItem('kubesim_split'));
        if (!isNaN(v) && v >= SPLIT_MIN && v <= SPLIT_MAX) return v;
      }
    } catch (e) { /* storage blocked */ }
    return SPLIT_DEFAULT;
  }

  function applySplit(pct, persist) {
    if (!ws) return;
    var value = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, pct));
    ws.split = value;
    ws.root.style.setProperty('--lab-split', value + '%');
    if (ws.splitter) ws.splitter.setAttribute('aria-valuenow', String(Math.round(value)));
    if (persist) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('kubesim_split', String(value));
      } catch (e) { /* storage blocked */ }
    }
  }

  function initSplitter(root, splitter, body) {
    var dragging = false;

    function pctFromX(clientX) {
      var rect = body.getBoundingClientRect();
      if (!rect.width) return ws.split;
      return ((clientX - rect.left) / rect.width) * 100;
    }
    function onMove(event) {
      if (!dragging) return;
      event.preventDefault();
      applySplit(pctFromX(event.clientX), false);
    }
    function onUp() {
      if (!dragging) return;
      dragging = false;
      root.classList.remove('is-resizing');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      applySplit(ws.split, true);
    }
    splitter.addEventListener('pointerdown', function (event) {
      if (isNarrow()) return;
      dragging = true;
      root.classList.add('is-resizing');
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      event.preventDefault();
    });
    splitter.addEventListener('dblclick', function () { applySplit(SPLIT_DEFAULT, true); });
    splitter.addEventListener('keydown', function (event) {
      var step = event.shiftKey ? 8 : 2;
      var next = null;
      if (event.key === 'ArrowLeft') next = ws.split - step;
      else if (event.key === 'ArrowRight') next = ws.split + step;
      else if (event.key === 'Home') next = SPLIT_MIN;
      else if (event.key === 'End') next = SPLIT_MAX;
      else if (event.key === 'Enter') next = SPLIT_DEFAULT;
      if (next === null) return;
      event.preventDefault();
      applySplit(next, true);
    });
  }

  function buildWorkspace() {
    /* The kicker doubles as a route back to the lesson: leaving does not end the
       session, but the old UI only offered "Exit lab", which does not read that way. */
    var kickerText = el('span', { class: 'lab-ws-kicker-text' });
    var kicker = el('button', {
      type: 'button', class: 'lab-ws-kicker', title: 'Back to the lesson (your session keeps running)',
    }, [icon('arrowLeft'), kickerText]);
    var title = el('h2', { class: 'lab-ws-title', id: 'lab-ws-title' });
    var count = el('span', { class: 'lab-ws-count' });
    /* Discrete segments read as a count at a glance; a 2px bar reads as nothing. */
    var meter = el('span', { class: 'lab-ws-steps', role: 'progressbar', 'aria-label': 'Tasks completed', 'aria-valuemin': '0' });
    var meterFill = null;
    var clock = el('span', { class: 'lab-ws-clock-time', text: '0:00' });
    var timer = el('span', { class: 'lab-ws-clock', title: 'Time in this lab' }, [icon('clock'), clock]);
    var soundBtn = buildSoundToggle('btn btn-quiet lab-ws-sound');
    var reset = el('button', { type: 'button', class: 'btn btn-quiet lab-ws-reset', 'aria-label': 'Reset the lab', title: 'Reset the lab' }, [
      icon('reset'), el('span', { class: 'btn-label', text: 'Reset' }),
    ]);
    var exit = el('button', { type: 'button', class: 'btn lab-ws-exit', 'aria-label': 'Exit the lab', title: 'Exit the lab (your session keeps running)' }, [
      icon('exit'), el('span', { class: 'btn-label', text: 'Exit lab' }),
    ]);
    var switchCount = el('span', { class: 'lab-ws-switch-count' });
    var tasksBtn = el('button', { type: 'button', class: 'lab-ws-switch-btn', 'aria-pressed': 'true', 'aria-controls': 'lab-pane-tasks' }, [icon('list'), 'Tasks', switchCount]);
    var termBtn = el('button', { type: 'button', class: 'lab-ws-switch-btn', 'aria-pressed': 'false', 'aria-controls': 'lab-pane-term' }, [icon('terminal'), 'Terminal']);
    var tasksPane = el('aside', { class: 'lab-ws-tasks', id: 'lab-pane-tasks', 'aria-label': 'Tasks' });
    var termPane = el('section', { class: 'lab-ws-term', id: 'lab-pane-term', 'aria-label': 'Terminal' });
    /* Many kubectl outputs wrap at the old fixed width; -o wide on Pods is the usual
       case.  Keyboard-operable as well as draggable, per the separator pattern. */
    var splitter = el('div', {
      class: 'lab-ws-splitter', role: 'separator', tabindex: '0',
      'aria-orientation': 'vertical', 'aria-label': 'Resize the task panel',
      'aria-valuemin': String(SPLIT_MIN), 'aria-valuemax': String(SPLIT_MAX),
    });
    var toast = el('div', { class: 'lab-toast', hidden: true });
    var live = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });

    var root = el('div', { class: 'lab-ws', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'lab-ws-title', hidden: true, 'data-pane': 'tasks' }, [
      el('header', { class: 'lab-ws-bar' }, [
        el('div', { class: 'lab-ws-heading' }, [
          el('span', { class: 'lab-ws-icon', 'aria-hidden': 'true' }, icon('terminal')),
          el('div', { class: 'lab-ws-titles' }, [kicker, title]),
        ]),
        el('div', { class: 'lab-ws-progress' }, [count, meter, timer]),
        el('div', { class: 'lab-ws-actions' }, [soundBtn, reset, exit]),
      ]),
      el('div', { class: 'lab-ws-switch', role: 'group', 'aria-label': 'Show' }, [tasksBtn, termBtn]),
      el('div', { class: 'lab-ws-body' }, [tasksPane, splitter, termPane, toast]),
      live,
    ]);
    document.body.appendChild(root);

    reset.addEventListener('click', confirmReset);
    exit.addEventListener('click', closeWorkspace);
    kicker.addEventListener('click', closeWorkspace);
    tasksBtn.addEventListener('click', function () { setPane('tasks'); });
    termBtn.addEventListener('click', function () { setPane('terminal'); focusTerminal(current); });
    root.addEventListener('keydown', onWorkspaceKey);
    initSplitter(root, splitter, root.querySelector('.lab-ws-body'));

    ws = {
      root: root, kicker: kicker, title: title, count: count, meter: meter, meterFill: meterFill,
      clock: clock, timer: timer, kickerText: kickerText, splitter: splitter, split: SPLIT_DEFAULT,
      tasksBtn: tasksBtn, termBtn: termBtn, switchCount: switchCount,
      tasksPane: tasksPane, termPane: termPane, toast: toast, live: live,
    };
    applySplit(storedSplit(), false);
    applyTermSize(storedTermSize());
    return ws;
  }

  function mountSession(s) {
    current = s;
    pendingScroll = null;
    ws.tasksPane.textContent = '';
    ws.termPane.textContent = '';
    ws.tasksPane.appendChild(s.panelRoot);
    ws.termPane.appendChild(s.termRoot);
    var course = courseApi();
    var lesson = course && course.lesson ? course.lesson(s.lessonId) : null;
    ws.kickerText.textContent = lesson ? 'Back to lesson ' + lesson.n : 'Back to the lesson';
    ws.title.textContent = s.def.title || 'Hands-on lab';
    if (s.error && !s.booted) {
      // startLab threw: boot() will report it in the terminal pane.
    }
    updateProgress(s);
    renderTaskStates(s);
    startClock(s);
  }

  function openLab(cardOrId) {
    var card = typeof cardOrId === 'string' ? document.querySelector('.lab-card[data-lab="' + cardOrId + '"]') : cardOrId;
    if (!card) return;
    var labId = card.getAttribute('data-lab');
    var def = KS.labs ? KS.labs[labId] : null;
    if (!def || cardProblem(def)) { renderCard(card); return; }
    if (!ws) buildWorkspace();
    var s = sessions[labId] && !sessions[labId].destroyed ? sessions[labId] : null;
    if (!s) s = sessions[labId] = createSession(card, def);
    mountSession(s);
    showWorkspace(s);
    if (!s.booted) boot(s);
    else if (!isNarrow()) focusTerminal(s);
  }

  function showWorkspace(s) {
    ws.root.hidden = false;
    document.documentElement.classList.add('lab-open');
    setBackgroundInert(true);
    setPane(isNarrow() ? s.lastPane : 'terminal', true);
    window.addEventListener('beforeunload', guardUnload);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncViewport);
      window.visualViewport.addEventListener('scroll', syncViewport);
      syncViewport();
    }
    if (isNarrow()) {
      ws.tasksBtn.focus({ preventScroll: true });
    } else if (s.booted) {
      focusTerminal(s);
    } else {
      ws.title.setAttribute('tabindex', '-1');
      ws.title.focus({ preventScroll: true });
    }
    announce('Lab opened: ' + (s.def.title || 'hands-on lab') + '.');
  }

  function closeWorkspace() {
    if (!ws || ws.root.hidden) return;
    stopClock(current);
    hideToast();
    var backdrop = ws.root.querySelector('.lab-confirm-backdrop');
    if (backdrop) backdrop.parentNode.removeChild(backdrop);
    ws.root.hidden = true;
    ws.root.style.height = '';
    ws.root.style.top = '';
    document.documentElement.classList.remove('lab-open');
    setBackgroundInert(false);
    window.removeEventListener('beforeunload', guardUnload);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', syncViewport);
      window.visualViewport.removeEventListener('scroll', syncViewport);
    }
    if (current) {
      renderCard(current.card);
      var button = current.card.querySelector('.lab-start');
      if (button) button.focus({ preventScroll: false });
    }
  }

  function setBackgroundInert(on) {
    if (on) {
      inerted = [];
      Array.prototype.forEach.call(document.body.children, function (child) {
        if (child === ws.root || child.tagName === 'SCRIPT' || child.tagName === 'TEMPLATE' || child.hasAttribute('inert')) return;
        child.setAttribute('inert', '');
        inerted.push(child);
      });
    } else {
      inerted.forEach(function (child) { child.removeAttribute('inert'); });
      inerted = [];
    }
  }

  function setPane(name, quiet) {
    if (!ws) return;
    ws.root.setAttribute('data-pane', name);
    ws.tasksBtn.setAttribute('aria-pressed', name === 'tasks' ? 'true' : 'false');
    ws.termBtn.setAttribute('aria-pressed', name === 'terminal' ? 'true' : 'false');
    if (current && isNarrow()) current.lastPane = name;
    if (name === 'tasks' && pendingScroll) scrollTaskIntoView(pendingScroll);
    if (name === 'terminal') {
      var view = activeView(current);
      if (view) view.scrollToEnd();
      hideToast();
    }
    if (!quiet && isNarrow()) announce(name === 'tasks' ? 'Showing tasks.' : 'Showing the terminal.');
  }

  function syncViewport() {
    var vv = window.visualViewport;
    if (!vv || !ws || ws.root.hidden) return;
    ws.root.style.height = Math.round(vv.height) + 'px';
    ws.root.style.top = Math.round(vv.offsetTop) + 'px';
  }

  function guardUnload(event) {
    if (!current || !ws || ws.root.hidden || current.complete || !current.commands) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function focusablesIn(container) {
    return Array.prototype.slice.call(container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(function (node) {
      return node.getClientRects().length > 0 && !node.closest('[inert]');
    });
  }

  function onWorkspaceKey(event) {
    if (event.key !== 'Tab' || event.defaultPrevented) return;
    var scope = ws.root.querySelector('.lab-confirm') || ws.root;
    var items = focusablesIn(scope);
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    var active = document.activeElement;
    if (!scope.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ------------------------------------------------------------------ reset, toast, announce */

  function confirmReset() {
    if (!current || ws.root.querySelector('.lab-confirm-backdrop')) return;
    var s = current;
    var previous = document.activeElement;
    var cancel = el('button', { type: 'button', class: 'btn' }, 'Cancel');
    var confirm = el('button', { type: 'button', class: 'btn btn-danger' }, [icon('reset'), 'Reset lab']);
    var dialog = el('div', { class: 'lab-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'lab-confirm-title', 'aria-describedby': 'lab-confirm-text' }, [
      el('h3', { id: 'lab-confirm-title', text: 'Reset this lab?' }),
      el('p', { id: 'lab-confirm-text', text: 'Your cluster, files and terminals go back to the start, and the tasks begin again from task 1. Lessons you completed stay completed.' }),
      el('div', { class: 'lab-confirm-actions' }, [cancel, confirm]),
    ]);
    var backdrop = el('div', { class: 'lab-confirm-backdrop' }, dialog);
    var siblings = Array.prototype.slice.call(ws.root.children);
    siblings.forEach(function (child) { child.setAttribute('inert', ''); });
    ws.root.appendChild(backdrop);
    cancel.focus();

    function close(restore) {
      siblings.forEach(function (child) { child.removeAttribute('inert'); });
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (restore && previous && previous.focus) previous.focus({ preventScroll: true });
    }
    cancel.addEventListener('click', function () { close(true); });
    backdrop.addEventListener('click', function (event) { if (event.target === backdrop) close(true); });
    dialog.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    });
    confirm.addEventListener('click', function () {
      close(false);
      resetSession(s);
    });
  }

  function resetSession(old) {
    destroySession(old);
    var s = sessions[old.labId] = createSession(old.card, old.def);
    s.lastPane = old.lastPane;
    mountSession(s);
    boot(s);
    renderCard(s.card);
    if (isNarrow()) setPane('terminal');
    announce('The lab was reset.');
    if (!isNarrow()) { ws.title.setAttribute('tabindex', '-1'); ws.title.focus({ preventScroll: true }); }
  }

  function showToast(text, actionLabel, action) {
    if (!ws) return;
    var toast = ws.toast;
    toast.textContent = '';
    toast.appendChild(el('span', { class: 'lab-toast-icon', 'aria-hidden': 'true' }, icon('check')));
    toast.appendChild(el('span', { class: 'lab-toast-text', text: text }));
    if (actionLabel) {
      var button = el('button', { type: 'button', class: 'lab-toast-action', text: actionLabel });
      button.addEventListener('click', function () { hideToast(); action(); });
      toast.appendChild(button);
    }
    toast.hidden = false;
    toast.classList.remove('is-in');
    void toast.offsetWidth;
    toast.classList.add('is-in');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(hideToast, 5000);
  }

  function hideToast() {
    window.clearTimeout(toastTimer);
    if (ws) ws.toast.hidden = true;
  }

  function announce(text) {
    if (!ws) return;
    ws.live.textContent = '';
    window.setTimeout(function () { ws.live.textContent = text; }, 50);
  }

  /* ------------------------------------------------------------------ init */

  function init() {
    cards = Array.prototype.slice.call(document.querySelectorAll('.lab-card[data-lab]'));
    if (!cards.length) return;
    if (KS.loaded !== undefined) renderCards();
    else document.addEventListener('kubesim:ready', renderCards, { once: true });
    document.addEventListener('kubecourse:progress', function () {
      if (KS.loaded !== undefined) renderCards();
    });
  }

  ui.lab = {
    open: openLab,
    close: closeWorkspace,
    renderCard: renderCard,
    sessions: sessions,
    init: init,
    current: function () { return current; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
