/*
 * site.js: shared page chrome, components and progress for every page of Kubernetes Labs.
 * Reads globalThis.COURSE (assets/js/course.js). Contract: docs/authoring.md §2, §3 and §7.
 *
 * Builds the header, the course sidebar (a drawer on small screens), the lesson breadcrumb,
 * meta line and footer (mark complete, prev/next), the landing page learning path (five
 * lesson tracks plus Reference as section 6), the reference breadcrumb and the site footer.
 * Adds behaviour to code blocks, tabs, steppers, hotspot diagrams, quizzes and filters.
 * Exposes globalThis.KubeCourse (progress and helpers).
 * Everything here is progressive: pages read fine without it.
 */
(function () {
  'use strict';

  var SCRIPT = document.currentScript;
  var COURSE = globalThis.COURSE || { brand: 'Kubernetes Labs', tracks: [], lessons: [], reference: [] };
  var THEME_KEY = 'theme'; // shared with the main site, so one choice applies everywhere
  var PROGRESS_KEY = 'k8s-course:v1';
  var TABS_KEY = 'k8s-course:tabs:';
  var PROGRESS_EVENT = 'kubecourse:progress';
  var DESKTOP_QUERY = '(min-width: 1024px)';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var html = document.documentElement;
  var ROOT = siteRoot();
  var memoryStore = Object.create(null);
  var tabGroups = Object.create(null);
  var announcer = null;

  /* ------------------------------------------------------------------ utilities */

  function siteRoot() {
    var src = SCRIPT && SCRIPT.src;
    if (!src) {
      var found = document.querySelector('script[src*="assets/js/site.js"]');
      src = found ? found.src : '';
    }
    var at = src.lastIndexOf('assets/js/site.js');
    return at >= 0 ? src.slice(0, at) : new URL('./', document.baseURI).href;
  }

  function url(path) {
    return ROOT + String(path || '').replace(/^\.?\//, '');
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'onclick') node.addEventListener('click', value);
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    append(node, children);
    return node;
  }

  function append(node, children) {
    if (children === null || children === undefined) return node;
    [].concat(children).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function $(selector, scope) { return (scope || document).querySelector(selector); }
  function $$(selector, scope) { return Array.prototype.slice.call((scope || document).querySelectorAll(selector)); }

  var ICONS = {
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M20.5 14.1A8.5 8.5 0 1 1 9.9 3.5a7 7 0 0 0 10.6 10.6z"/>',
    github: '<path fill="currentColor" stroke="none" d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-1.97c-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a10.9 10.9 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.39-5.27 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowLeft: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    terminal: '<path d="m5 17 5-5-5-5M12 19h7"/>',
    book: '<path d="M4 19.5V5a2 2 0 0 1 2-2h14v14H6.5A2.5 2.5 0 0 0 4 19.5zm0 0A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    circle: '<circle cx="12" cy="12" r="8.5"/>',
    half: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/>',
    done: '<circle cx="12" cy="12" r="9.5" fill="currentColor" stroke="none"/><path class="icon-on" d="m8 12.5 2.8 2.8L16.2 9.6" stroke-width="2.4"/>',
    wrong: '<path d="M18 6 6 18M6 6l12 12"/>',
    reset: '<path d="M3 12a9 9 0 1 0 2.64-6.36L3 8"/><path d="M3 3v5h5"/>',
    flask: '<path d="M9 3h6M10 3v6.5L4.6 18.4A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.4-2.6L14 9.5V3"/><path d="M7.5 15h9"/>',
  };

  function icon(name, cls) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }

  function srOnly(text) { return el('span', { class: 'sr-only', text: text }); }

  function storageGet(key) {
    try {
      var value = window.localStorage.getItem(key);
      if (value !== null) return value;
    } catch (e) { /* storage blocked: fall back to memory */ }
    return key in memoryStore ? memoryStore[key] : null;
  }

  function storageSet(key, value) {
    memoryStore[key] = value;
    try { window.localStorage.setItem(key, value); } catch (e) { /* memory only */ }
  }

  function storageRemove(key) {
    delete memoryStore[key];
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function announce(text) {
    if (!announcer) {
      announcer = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite', id: 'site-announcer' });
      document.body.appendChild(announcer);
    }
    announcer.textContent = '';
    window.setTimeout(function () { announcer.textContent = text; }, 60);
  }

  function legacyCopy(text) {
    var active = document.activeElement;
    var area = el('textarea', { class: 'sr-only', readonly: true, 'aria-hidden': 'true' });
    area.value = text;
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    area.remove();
    if (active && active.focus) active.focus({ preventScroll: true });
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

  /* ------------------------------------------------------------------ course helpers */

  function lessonById(id) {
    for (var i = 0; i < COURSE.lessons.length; i++) if (COURSE.lessons[i].id === id) return COURSE.lessons[i];
    return null;
  }

  function trackById(id) {
    for (var i = 0; i < COURSE.tracks.length; i++) if (COURSE.tracks[i].id === id) return COURSE.tracks[i];
    return { id: id, title: id, blurb: '' };
  }

  function lessonsInTrack(trackId) {
    return COURSE.lessons.filter(function (lesson) { return lesson.track === trackId; });
  }

  function neighbours(id) {
    var lesson = lessonById(id);
    if (!lesson) return { prev: null, next: null };
    var i = lesson.n - 1;
    return { prev: COURSE.lessons[i - 1] || null, next: COURSE.lessons[i + 1] || null };
  }

  function lessonUrl(lessonOrId) {
    var lesson = typeof lessonOrId === 'string' ? lessonById(lessonOrId) : lessonOrId;
    return lesson ? url(lesson.file) : url('index.html');
  }

  function referenceTrack() {
    return COURSE.referenceTrack || { id: 'reference', title: 'Reference', blurb: '' };
  }

  /* Reference pages are section 6 (after the lesson tracks): 6.1, 6.2, … */
  function referenceNumber(i) {
    return (COURSE.tracks.length + 1) + '.' + (i + 1);
  }

  function referenceById(id) {
    for (var i = 0; i < COURSE.reference.length; i++) if (COURSE.reference[i].id === id) return COURSE.reference[i];
    return null;
  }

  /* ------------------------------------------------------------------ progress (authoring.md §7) */

  function createProgress() {
    function load() {
      var data = null;
      var raw = storageGet(PROGRESS_KEY);
      if (raw) {
        try { data = JSON.parse(raw); } catch (e) { data = null; }
      }
      if (!data || typeof data !== 'object' || !data.lessons || typeof data.lessons !== 'object') {
        data = { v: 1, lessons: {}, last: null };
      }
      return data;
    }

    function save(data, id) {
      storageSet(PROGRESS_KEY, JSON.stringify(data));
      notify(id);
    }

    function record(data, id) {
      if (!data.lessons[id] || typeof data.lessons[id] !== 'object') data.lessons[id] = {};
      return data.lessons[id];
    }

    function isComplete(rec) {
      if (rec.marked === true) return true;
      if (rec.marked === false) return false;
      return !!rec.lab;
    }

    function view(rec) {
      rec = rec || {};
      var tasks = rec.tasks && typeof rec.tasks === 'object' ? rec.tasks : {};
      var quiz = rec.quiz && typeof rec.quiz === 'object' ? rec.quiz : {};
      var answered = Object.keys(quiz);
      var complete = isComplete(rec);
      return {
        visited: !!rec.visited,
        visitedAt: rec.visited || null,
        tasks: Object.assign({}, tasks),
        tasksDone: Object.keys(tasks).length,
        labDone: !!rec.lab,
        quiz: Object.assign({}, quiz),
        quizCorrect: answered.filter(function (k) { return quiz[k] === true; }).length,
        quizAnswered: answered.length,
        markedComplete: rec.marked === true,
        complete: complete,
        started: complete || !!rec.visited || Object.keys(tasks).length > 0 || answered.length > 0,
      };
    }

    function change(id, fn) {
      if (!id) return;
      var data = load();
      if (fn(record(data, id), data) !== false) save(data, id);
    }

    return {
      get: function (id) { return view(load().lessons[id]); },
      all: function () {
        var data = load();
        var out = {};
        Object.keys(data.lessons).forEach(function (id) { out[id] = view(data.lessons[id]); });
        return out;
      },
      last: function () { return load().last || null; },
      markVisited: function (id) {
        change(id, function (rec, data) {
          if (!rec.visited) rec.visited = Date.now();
          data.last = id;
        });
      },
      taskDone: function (id, taskId) {
        change(id, function (rec) {
          rec.tasks = rec.tasks && typeof rec.tasks === 'object' ? rec.tasks : {};
          if (rec.tasks[taskId]) return false;
          rec.tasks[taskId] = Date.now();
        });
      },
      labDone: function (id) {
        change(id, function (rec) {
          if (rec.lab && rec.marked === undefined) return false;
          rec.lab = rec.lab || Date.now();
          delete rec.marked;
        });
      },
      quizAnswered: function (id, qIndex, correct) {
        change(id, function (rec) {
          rec.quiz = rec.quiz && typeof rec.quiz === 'object' ? rec.quiz : {};
          rec.quiz[qIndex] = !!correct;
        });
      },
      markComplete: function (id, done) {
        change(id, function (rec) { rec.marked = done !== false; });
      },
      reset: function () {
        storageRemove(PROGRESS_KEY);
        notify(null);
      },
      summary: function () {
        var all = this.all();
        var done = COURSE.lessons.filter(function (lesson) { return all[lesson.id] && all[lesson.id].complete; }).length;
        var started = COURSE.lessons.filter(function (lesson) { return all[lesson.id] && all[lesson.id].started; }).length;
        return { complete: done, started: started, total: COURSE.lessons.length };
      },
    };
  }

  function notify(id) {
    document.dispatchEvent(new CustomEvent(PROGRESS_EVENT, { detail: { id: id } }));
  }

  function onProgress(fn) {
    document.addEventListener(PROGRESS_EVENT, function (event) { fn(event.detail || {}); });
  }

  var progress = createProgress();

  function lessonState(rec) {
    if (rec && rec.complete) return 'done';
    if (rec && rec.started) return 'started';
    return 'new';
  }

  var STATE_TEXT = { done: 'Completed', started: 'In progress', new: 'Not started' };
  var STATE_ICON = { done: 'done', started: 'half', new: 'circle' };

  /* ------------------------------------------------------------------ theme */

  function currentTheme() {
    return html.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function storedTheme() {
    var value = storageGet(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  }

  function systemTheme() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function applyTheme(theme) {
    html.setAttribute('data-theme', theme);
    $$('.theme-toggle').forEach(updateThemeButton);
  }

  function updateThemeButton(button) {
    var dark = currentTheme() === 'dark';
    var label = dark ? 'Switch to light theme' : 'Switch to dark theme';
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
    button.textContent = '';
    button.appendChild(icon(dark ? 'sun' : 'moon'));
  }

  function toggleTheme() {
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    storageSet(THEME_KEY, next);
    applyTheme(next);
    announce(next === 'dark' ? 'Dark theme' : 'Light theme');
  }

  function initTheme() {
    applyTheme(storedTheme() || systemTheme());
    if (window.matchMedia) {
      var query = window.matchMedia('(prefers-color-scheme: dark)');
      var follow = function () { if (!storedTheme()) applyTheme(systemTheme()); };
      if (query.addEventListener) query.addEventListener('change', follow);
      else if (query.addListener) query.addListener(follow);
    }
    window.addEventListener('storage', function (event) {
      if (event.key === THEME_KEY) applyTheme(storedTheme() || systemTheme());
      if (event.key === PROGRESS_KEY) notify(null);
    });
  }


  /* ------------------------------------------------------------------ search */

  /* 28 lessons and the reference pages, with no way to find a term in any of
     them.  The index is static JSON built by dev/build-static.mjs and fetched on the
     first keypress, so a normal page view pays nothing for it. */

  var searchState = { open: false, index: null, loading: false, results: [], active: 0 };

  function searchScore(entry, query) {
    var title = entry.t.toLowerCase();
    var kicker = (entry.k || '').toLowerCase();
    var summary = (entry.s || '').toLowerCase();
    var score = 0;
    if (title === query) score += 1000;
    if (title.indexOf(query) === 0) score += 400;
    var at = title.indexOf(query);
    if (at >= 0) score += 220 - Math.min(at, 60);
    if (kicker.indexOf(query) >= 0) score += 40;
    var sumAt = summary.indexOf(query);
    if (sumAt >= 0) score += 70 - Math.min(sumAt, 50);
    if (score) return score;

    /* Subsequence fallback, so "netpol" still reaches "Network policies". */
    var qi = 0;
    for (var i = 0; i < title.length && qi < query.length; i++) {
      if (title.charAt(i) === query.charAt(qi)) qi++;
    }
    return qi === query.length ? 30 : 0;
  }

  function runSearch(query) {
    var q = query.trim().toLowerCase();
    if (!q || !searchState.index) return [];
    var hits = [];
    searchState.index.forEach(function (entry) {
      var score = searchScore(entry, q);
      if (score > 0) hits.push({ entry: entry, score: score });
    });
    hits.sort(function (a, b) { return b.score - a.score; });
    return hits.slice(0, 20).map(function (h) { return h.entry; });
  }

  function loadSearchIndex(then) {
    if (searchState.index) { then(); return; }
    if (searchState.loading) return;
    searchState.loading = true;
    fetch(url('assets/search-index.json'))
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (data) {
        searchState.index = data;
        searchState.loading = false;
        then();
      })
      .catch(function () {
        searchState.loading = false;
        searchState.index = [];
        then();
      });
  }

  function buildSearch() {
    var input = el('input', {
      type: 'search', class: 'search-input', id: 'site-search-input',
      placeholder: 'Search lessons and reference', autocomplete: 'off',
      role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'site-search-results',
      'aria-autocomplete': 'list', 'aria-label': 'Search the course',
    });
    var list = el('ul', { class: 'search-results', id: 'site-search-results', role: 'listbox', 'aria-label': 'Search results' });
    var empty = el('p', { class: 'search-empty', hidden: true });
    var panel = el('div', { class: 'search-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Search' }, [
      el('div', { class: 'search-field' }, [icon('search'), input,
        el('kbd', { class: 'search-esc', text: 'Esc' })]),
      list, empty,
    ]);
    var overlay = el('div', { class: 'search-overlay', hidden: true }, panel);
    document.body.appendChild(overlay);

    function close() {
      if (!searchState.open) return;
      searchState.open = false;
      overlay.hidden = true;
      document.documentElement.classList.remove('search-open');
      input.value = '';
      list.textContent = '';
      empty.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      if (searchState.opener && searchState.opener.focus) searchState.opener.focus();
    }

    function render() {
      list.textContent = '';
      var items = searchState.results;
      input.setAttribute('aria-expanded', items.length ? 'true' : 'false');
      if (!items.length) {
        empty.hidden = !input.value.trim();
        empty.textContent = input.value.trim() ? 'Nothing matches “' + input.value.trim() + '”.' : '';
        return;
      }
      empty.hidden = true;
      items.forEach(function (entry, i) {
        var link = el('a', { class: 'search-hit' + (i === searchState.active ? ' is-active' : ''), href: url(entry.u) }, [
          el('span', { class: 'search-hit-kicker', text: entry.k || entry.g || '' }),
          el('span', { class: 'search-hit-title', text: entry.t }),
          entry.s ? el('span', { class: 'search-hit-summary', text: entry.s }) : null,
        ]);
        var li = el('li', { role: 'option', id: 'search-opt-' + i, 'aria-selected': i === searchState.active ? 'true' : 'false' }, link);
        link.addEventListener('mouseenter', function () { searchState.active = i; render(); });
        list.appendChild(li);
      });
      input.setAttribute('aria-activedescendant', 'search-opt-' + searchState.active);
      var activeEl = $('.is-active', list);
      if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
    }

    function update() {
      loadSearchIndex(function () {
        searchState.results = runSearch(input.value);
        searchState.active = 0;
        render();
      });
    }

    input.addEventListener('input', update);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (!searchState.results.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        var dir = event.key === 'ArrowDown' ? 1 : -1;
        searchState.active = (searchState.active + dir + searchState.results.length) % searchState.results.length;
        render();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        var hit = searchState.results[searchState.active];
        if (hit) window.location.href = url(hit.u);
      }
    });
    overlay.addEventListener('mousedown', function (event) {
      if (event.target === overlay) close();
    });

    return { overlay: overlay, input: input, close: close, update: update };
  }

  var searchUi = null;

  function openSearch(opener) {
    if (!searchUi) searchUi = buildSearch();
    searchState.opener = opener || document.activeElement;
    searchState.open = true;
    searchUi.overlay.hidden = false;
    document.documentElement.classList.add('search-open');
    searchUi.input.focus();
    loadSearchIndex(function () { /* warm for the first keystroke */ });
  }

  function initSearch() {
    var button = el('button', {
      type: 'button', class: 'search-trigger', 'aria-label': 'Search the course',
    }, [icon('search'), el('span', { class: 'search-trigger-text', text: 'Search' }),
      el('kbd', { class: 'search-trigger-kbd', text: IS_MAC ? '\u2318K' : 'Ctrl K' })]);
    button.addEventListener('click', function () { openSearch(button); });

    var tools = $('.header-tools');
    if (tools) tools.insertBefore(button, tools.firstChild);

    document.addEventListener('keydown', function (event) {
      var typing = /^(input|textarea|select)$/i.test((event.target.tagName || '')) ||
        event.target.isContentEditable;
      if ((event.metaKey || event.ctrlKey) && (event.key === 'k' || event.key === 'K')) {
        event.preventDefault();
        searchState.open ? searchUi.close() : openSearch(button);
      } else if (event.key === '/' && !typing && !searchState.open) {
        event.preventDefault();
        openSearch(button);
      }
    });
  }

  var IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

  /* ------------------------------------------------------------------ page chrome */

  function pageKind() {
    var body = document.body;
    if (body.hasAttribute('data-lesson')) return 'lesson';
    return body.getAttribute('data-page') || 'other';
  }

  function buildSkipLink() {
    if ($('.skip-link') || !document.getElementById('main')) return;
    document.body.insertBefore(el('a', { class: 'skip-link', href: '#main', text: 'Skip to content' }), document.body.firstChild);
  }

  function buildHeader(kind, hasDrawer) {
    /* dev/build-static.mjs pre-renders the header so crawlers see the nav. Adopt it. */
    var prebuilt = $('.site-header');
    if (prebuilt) {
      var themeBtn = $('.theme-toggle', prebuilt);
      if (themeBtn) {
        themeBtn.addEventListener('click', toggleTheme);
        updateThemeButton(themeBtn);
      }
      return { header: prebuilt, menu: $('.menu-btn', prebuilt), adopted: true };
    }
    /* No pre-rendered header (a page dev/build-static.mjs has not processed): render the shared one. */
    document.body.insertAdjacentHTML('afterbegin', COURSE.headerHtml(url));
    var header = $('.site-header');
    header.remove();   // buildChrome inserts it in its place
    var theme = $('.theme-toggle', header);
    theme.addEventListener('click', toggleTheme);
    updateThemeButton(theme);
    return { header: header, menu: hasDrawer ? $('.menu-btn', header) : null };
  }

  function buildSidebar(currentId, kind) {
    /* Pre-rendered by dev/build-static.mjs; progress and active state are applied after. */
    var prebuilt = document.getElementById('course-nav');
    if (prebuilt) {
      return {
        nav: prebuilt, close: $('.sidebar-close', prebuilt),
        scroller: $('.sidebar-scroll', prebuilt), meter: $('.sidebar-progress', prebuilt),
        adopted: true,
      };
    }
    var nav = el('nav', { class: 'sidebar', id: 'course-nav', 'aria-label': 'Course' });
    var scroller = el('div', { class: 'sidebar-scroll' });

    var close = el('button', { type: 'button', class: 'icon-btn sidebar-close', 'aria-label': 'Close course menu' }, icon('close'));
    nav.appendChild(el('div', { class: 'sidebar-top' }, [el('span', { class: 'sidebar-top-title', text: 'Course menu' }), close]));

    var firstRef = COURSE.reference[0];
    scroller.appendChild(el('ul', { class: 'sidebar-main-links' }, [
      el('li', null, el('a', { href: url('index.html'), text: COURSE.brand })),
      firstRef ? el('li', null, el('a', { href: url(firstRef.file), text: 'Reference' })) : null,
    ]));

    var meter = el('div', { class: 'sidebar-progress' });
    scroller.appendChild(meter);

    COURSE.tracks.forEach(function (track) {
      var labelId = 'side-track-' + track.id;
      var list = el('ol', { class: 'side-lessons', 'aria-labelledby': labelId });
      lessonsInTrack(track.id).forEach(function (lesson) {
        var current = lesson.id === currentId;
        var link = el('a', {
          class: 'side-lesson' + (current ? ' is-current' : ''), href: url(lesson.file),
          'data-lesson-link': lesson.id, 'aria-current': current ? 'page' : null,
        }, [
          el('span', { class: 'side-num', text: String(lesson.n) }),
          el('span', { class: 'side-title', text: lesson.title }),
          el('span', { class: 'side-state' }),
        ]);
        var item = el('li', null, link);
        if (current) item.appendChild(buildPageToc());
        list.appendChild(item);
      });
      scroller.appendChild(el('div', { class: 'side-track' }, [
        el('p', { class: 'side-track-title', id: labelId, text: track.title }), list,
      ]));
    });

    /* Reference: section 6, after the five lesson tracks, in the same list style (6.1, 6.2, …). */
    if (COURSE.reference.length) {
      var refTrack = referenceTrack();
      var refLabel = 'side-track-' + refTrack.id;
      var refList = el('ol', { class: 'side-lessons', 'aria-labelledby': refLabel });
      COURSE.reference.forEach(function (ref, i) {
        var current = kind === 'reference' && document.body.getAttribute('data-ref') === ref.id;
        var item = el('li', null, el('a', {
          class: 'side-lesson' + (current ? ' is-current' : ''), href: url(ref.file),
          'data-ref-link': ref.id, 'aria-current': current ? 'page' : null,
        }, [
          el('span', { class: 'side-num', text: referenceNumber(i) }),
          el('span', { class: 'side-title', text: ref.title }),
          el('span', { class: 'side-state' }),
        ]));
        if (current) item.appendChild(buildPageToc());
        refList.appendChild(item);
      });
      scroller.appendChild(el('div', { class: 'side-track' }, [
        el('p', { class: 'side-track-title', id: refLabel, text: refTrack.title }), refList,
      ]));
    }

    nav.appendChild(scroller);
    return { nav: nav, close: close, scroller: scroller, meter: meter };
  }

  function buildPageToc() {
    var main = document.getElementById('main');
    var list = el('ol', { class: 'side-toc', 'aria-label': 'On this page' });
    if (!main) return list;
    /* Same rule as dev/build-static.mjs: a section's first-child h2, by section id, else h2 id. */
    $$('section > h2:first-child', main).forEach(function (h2) {
      var id = h2.parentNode.id || h2.id;
      if (!id) return;
      list.appendChild(el('li', null, el('a', { href: '#' + id, text: h2.textContent.trim(), 'data-toc-for': id })));
    });
    return list;
  }

  function updateSidebarState(sidebar) {
    if (!sidebar) return;
    var all = progress.all();
    $$('[data-lesson-link]', sidebar.nav).forEach(function (link) {
      var state = lessonState(all[link.getAttribute('data-lesson-link')]);
      link.classList.toggle('is-done', state === 'done');
      var slot = $('.side-state', link);
      slot.textContent = '';
      if (state === 'done') {
        slot.appendChild(icon('check'));
        slot.appendChild(srOnly(' (completed)'));
      }
    });
    var sum = progress.summary();
    sidebar.meter.textContent = '';
    append(sidebar.meter, [
      el('span', { class: 'sidebar-progress-text', text: sum.complete + ' of ' + sum.total + ' lessons complete' }),
      meterBar(sum.complete, sum.total, 'Course progress'),
    ]);
  }

  function meterBar(value, max, label) {
    var bar = el('span', {
      class: 'meter', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0',
      'aria-valuemax': String(max), 'aria-valuenow': String(value),
    }, el('span', { class: 'meter-fill' }));
    bar.firstChild.style.width = (max ? Math.round((value / max) * 100) : 0) + '%';
    return bar;
  }

  function initDrawer(menu, sidebar) {
    if (!menu || !sidebar) return;
    var overlay = el('div', { class: 'drawer-overlay', hidden: true });
    document.body.appendChild(overlay);
    var desktop = window.matchMedia ? window.matchMedia(DESKTOP_QUERY) : null;
    var lastFocus = null;

    function isDrawerMode() {
      return !(document.body.classList.contains('has-sidebar') && desktop && desktop.matches);
    }

    function open() {
      lastFocus = document.activeElement;
      sidebar.nav.classList.add('is-open');
      overlay.hidden = false;
      menu.setAttribute('aria-expanded', 'true');
      html.classList.add('drawer-open');
      var current = $('.is-current', sidebar.nav);
      window.setTimeout(function () {
        (current || sidebar.close).focus({ preventScroll: true });
        if (current) scrollIntoSidebar(sidebar.scroller, current);
      }, 30);
    }

    function close(restore) {
      if (!sidebar.nav.classList.contains('is-open')) return;
      sidebar.nav.classList.remove('is-open');
      overlay.hidden = true;
      menu.setAttribute('aria-expanded', 'false');
      html.classList.remove('drawer-open');
      if (restore !== false && lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
    }

    menu.addEventListener('click', function () {
      if (sidebar.nav.classList.contains('is-open')) close(); else open();
    });
    sidebar.close.addEventListener('click', function () { close(); });
    overlay.addEventListener('click', function () { close(); });
    sidebar.nav.addEventListener('click', function (event) {
      var link = event.target.closest && event.target.closest('a');
      if (link && isDrawerMode()) close(false);
    });
    sidebar.nav.addEventListener('keydown', function (event) {
      if (!sidebar.nav.classList.contains('is-open')) return;
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key === 'Tab') trapTab(event, sidebar.nav);
    });
    if (desktop) {
      var onChange = function () { if (!isDrawerMode()) close(false); };
      if (desktop.addEventListener) desktop.addEventListener('change', onChange);
      else if (desktop.addListener) desktop.addListener(onChange);
    }
  }

  function focusables(container) {
    return $$('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])', container)
      .filter(function (node) { return node.offsetParent !== null || node === document.activeElement; });
  }

  function trapTab(event, container) {
    var items = focusables(container);
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  function scrollIntoSidebar(scroller, item) {
    var top = item.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
  }

  function initScrollSpy(sidebar) {
    /* The section list is rendered twice: nested in the drawer, and as the right-hand
       rail above 1280px.  Spy on section ids so both copies highlight together. */
    var all = $$('[data-toc-for]');
    if (!all.length) return;
    var ids = [];
    all.forEach(function (link) {
      var id = link.getAttribute('data-toc-for');
      if (ids.indexOf(id) < 0) ids.push(id);
    });
    var links = ids.map(function (id) { return $$('[data-toc-for="' + id + '"]'); });
    var targets = ids.map(function (id) { return document.getElementById(id); });
    var ticking = false;
    function update() {
      ticking = false;
      var active = 0;
      var line = 140;
      targets.forEach(function (target, i) {
        /* Skip sections a reference-page filter has hidden. */
        if (target && target.getClientRects().length && target.getBoundingClientRect().top <= line) active = i;
      });
      if ((window.innerHeight + window.scrollY) >= document.documentElement.scrollHeight - 4) active = targets.length - 1;
      links.forEach(function (group, i) {
        group.forEach(function (link) {
          link.classList.toggle('is-active', i === active);
          if (i === active) link.setAttribute('aria-current', 'location');
          else link.removeAttribute('aria-current');
        });
      });
    }
    window.addEventListener('scroll', function () {
      if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
    }, { passive: true });
    update();
  }

  function buildFooter() {
    if ($('.site-footer')) return;
    document.body.insertAdjacentHTML('beforeend', COURSE.footerHtml(url));
  }

  function buildChrome(kind, lesson) {
    var body = document.body;
    var main = document.getElementById('main');
    var withSidebar = kind === 'lesson' || kind === 'reference';
    var hasDrawer = !!COURSE.lessons.length;
    buildSkipLink();
    var head = buildHeader(kind, hasDrawer);
    if (!head.adopted) {
      var skip = $('.skip-link');
      body.insertBefore(head.header, skip ? skip.nextSibling : body.firstChild);
    }

    var sidebar = hasDrawer ? buildSidebar(lesson ? lesson.id : null, kind) : null;
    if (sidebar && sidebar.adopted) {
      if (withSidebar) body.classList.add('has-sidebar');
    } else if (withSidebar && main) {
      body.classList.add('has-sidebar');
      var layout = el('div', { class: 'page-layout' });
      main.parentNode.insertBefore(layout, main);
      layout.appendChild(sidebar.nav);
      layout.appendChild(main);
    } else if (sidebar) {
      body.insertBefore(sidebar.nav, head.header.nextSibling);
    }
    if (sidebar) {
      updateSidebarState(sidebar);
      onProgress(function () { updateSidebarState(sidebar); });
      initDrawer(head.menu, sidebar);
      if (withSidebar) {
        initScrollSpy(sidebar);
        var current = $('.is-current', sidebar.nav);
        if (current) scrollIntoSidebar(sidebar.scroller, current);
      }
    }
    buildFooter();
    initSearch();
  }

  /* ------------------------------------------------------------------ lesson pages */

  function initLesson(lesson) {
    var main = document.getElementById('main');
    if (!main || !lesson) return;
    progress.markVisited(lesson.id);
    buildLessonHead(main, lesson);
    buildLessonFoot(main, lesson);
  }

  function buildLessonHead(main, lesson) {
    var head = $('.lesson-head', main);
    if (!head) return;
    var track = trackById(lesson.track);
    var crumbs = el('nav', { class: 'breadcrumb', 'aria-label': 'Breadcrumb' }, el('ol', null, [
      el('li', null, el('a', { href: url('index.html#path'), text: 'Lessons' })),
      el('li', null, el('a', { href: url('index.html#track-' + track.id), text: track.title })),
    ]));
    var lab = el('span', { class: 'meta-item meta-lab', hidden: true });
    var meta = el('p', { class: 'lesson-meta' }, [
      el('span', { class: 'meta-item meta-num', text: 'Lesson ' + lesson.n + ' of ' + COURSE.lessons.length }),
      el('span', { class: 'meta-item' }, [icon('clock'), lesson.minutes + ' min']),
      el('span', { class: 'meta-item meta-level', text: lesson.level }),
      lab,
    ]);
    head.insertBefore(meta, head.firstChild);
    head.insertBefore(crumbs, meta);

    document.addEventListener('kubesim:ready', function () {
      var card = $('.lab-card[data-lab]', main);
      var labs = globalThis.KubeSim && globalThis.KubeSim.labs;
      var def = card && labs ? labs[card.getAttribute('data-lab')] : null;
      if (!def || !Array.isArray(def.tasks)) return;
      lab.textContent = '';
      append(lab, [icon('terminal'), 'Lab · ' + plural(def.tasks.length, 'task')]);
      lab.hidden = false;
    });
  }

  function buildLessonFoot(main, lesson) {
    var foot = el('div', { class: 'lesson-foot' });


    var button = el('button', { type: 'button', class: 'btn complete-btn', 'aria-pressed': 'false' });
    var note = el('p', { class: 'complete-note' });
    function render() {
      var rec = progress.get(lesson.id);
      button.setAttribute('aria-pressed', rec.complete ? 'true' : 'false');
      button.classList.toggle('is-complete', rec.complete);
      button.textContent = '';
      append(button, rec.complete ? [icon('check'), 'Completed'] : [icon('circle'), 'Mark as complete']);
      note.textContent = rec.complete
        ? (rec.labDone && !rec.markedComplete ? 'You finished the lab. Nice work.' : 'Marked as complete. Select again to undo.')
        : 'Finished the lab? It marks the lesson complete for you.';
    }
    button.addEventListener('click', function () {
      var rec = progress.get(lesson.id);
      progress.markComplete(lesson.id, !rec.complete);
      announce(rec.complete ? 'Lesson marked as not complete' : 'Lesson marked as complete');
    });
    render();
    onProgress(function (detail) { if (!detail.id || detail.id === lesson.id) render(); });
    foot.appendChild(el('div', { class: 'complete-row' }, [button, note]));

    var near = neighbours(lesson.id);
    var nextRef = !near.next ? referenceById('next-steps') : null;
    var pager = el('nav', { class: 'pager', 'aria-label': 'Previous and next lesson' }, [
      near.prev ? pagerLink(near.prev, 'prev') : el('span', { class: 'pager-spacer' }),
      near.next ? pagerLink(near.next, 'next') : (nextRef ? pagerLink({ title: nextRef.title, file: nextRef.file }, 'next', 'Up next') : null),
    ]);
    foot.appendChild(pager);
    main.appendChild(foot);
  }

  function pagerLink(lesson, dir, label) {
    var isNext = dir === 'next';
    var kicker = label || (isNext ? 'Next' : 'Previous') + (lesson.n ? ' · Lesson ' + lesson.n : '');
    return el('a', { class: 'pager-link pager-' + dir, href: url(lesson.file), rel: isNext ? 'next' : 'prev' }, [
      isNext ? null : icon('arrowLeft'),
      el('span', { class: 'pager-text' }, [
        el('span', { class: 'pager-kicker', text: kicker }),
        el('span', { class: 'pager-title', text: lesson.title }),
      ]),
      isNext ? icon('arrowRight') : null,
    ]);
  }

  /* ------------------------------------------------------------------ lab card placeholder (lab-ui.js takes over) */

  function initLabCards() {
    var cards = $$('.lab-card[data-lab]');
    if (!cards.length) return;
    var hasLoader = !!$('script[src*="sim/load.js"], script[data-kubesim-loader]');
    cards.forEach(function (card) {
      if ($('.lab-panel', card)) return;
      var panel = el('div', { class: 'lab-panel', 'data-state': hasLoader ? 'loading' : 'unavailable' });
      if (hasLoader) {
        append(panel, [
          el('div', { class: 'lab-panel-head' }, [
            el('span', { class: 'lab-icon' }, icon('terminal')),
            el('div', { class: 'lab-panel-titles' }, [
              el('p', { class: 'lab-title', text: 'Preparing your lab…' }),
              el('p', { class: 'lab-meta', text: 'A simulated Kubernetes cluster that runs in your browser.' }),
            ]),
          ]),
          el('div', { class: 'lab-actions' }, el('button', { type: 'button', class: 'btn btn-primary btn-lg lab-start', disabled: true }, [
            el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Loading lab…',
          ])),
        ]);
      } else {
        panel.appendChild(el('p', { class: 'lab-error', text: 'The lab for this lesson is not available yet.' }));
      }
      card.appendChild(panel);
    });
    if (!hasLoader) return;

    var ready = false;
    document.addEventListener('kubesim:ready', function () {
      ready = true;
      var KS = globalThis.KubeSim;
      if (KS && KS.ui && KS.ui.lab) return; // lab-ui.js renders the card
      cards.forEach(function (card) { labCardError(card, 'The lab engine could not load. Reload the page to try again.'); });
    });
    window.setTimeout(function () {
      if (ready) return;
      cards.forEach(function (card) {
        var title = $('.lab-title', card);
        if (title) title.textContent = 'Still loading the lab…';
      });
    }, 12000);
    window.setTimeout(function () {
      if (ready) return;
      cards.forEach(function (card) { labCardError(card, 'The lab is taking too long to load. Check your connection and reload the page.'); });
    }, 45000);
  }

  function labCardError(card, message) {
    var panel = $('.lab-panel', card);
    if (!panel) return;
    panel.setAttribute('data-state', 'error');
    panel.textContent = '';
    var reload = el('button', { type: 'button', class: 'btn', text: 'Reload page' });
    reload.addEventListener('click', function () { window.location.reload(); });
    append(panel, [el('p', { class: 'lab-error', role: 'alert', text: message }), el('div', { class: 'lab-actions' }, reload)]);
  }

  /* ------------------------------------------------------------------ code blocks */

  function enhanceCodeBlocks(scope) {
    $$('pre', scope).forEach(function (pre) {
      if (pre.hasAttribute('data-enhanced') || pre.closest('.term-preview, .lab-ws, .term, [data-no-enhance]')) return;
      pre.setAttribute('data-enhanced', '');
      if (pre.classList.contains('output')) return;
      var code = $('code', pre) || pre;
      var text = code.textContent.replace(/\n+$/, '');
      var isCmd = pre.classList.contains('cmd');
      if (isCmd) addPrompts(code);
      var wrap = el('div', { class: 'code-block' + (isCmd ? ' is-cmd' : '') });
      pre.parentNode.insertBefore(wrap, pre);
      if (isCmd) {
        wrap.appendChild(pre);
        wrap.appendChild(copyButton(text, 'Copy command'));
        return;
      }
      wrap.appendChild(el('div', { class: 'code-head' }, [
        el('span', { class: 'code-lang', text: languageOf(code) || 'Code' }),
        copyButton(text, 'Copy code'),
      ]));
      wrap.appendChild(pre);
    });
  }

  function languageOf(code) {
    var match = /(?:^|\s)lang(?:uage)?-([\w-]+)/.exec(code.className || '');
    if (!match) return '';
    var names = { yaml: 'YAML', yml: 'YAML', json: 'JSON', bash: 'Shell', sh: 'Shell', shell: 'Shell', dockerfile: 'Dockerfile',
      promql: 'PromQL', text: 'Text', ini: 'INI', toml: 'TOML', go: 'Go', python: 'Python', js: 'JavaScript', rego: 'Rego' };
    return names[match[1].toLowerCase()] || match[1].toUpperCase();
  }

  function addPrompts(code) {
    if (code.children.length) { code.classList.add('has-prompt'); return; }
    var lines = code.textContent.replace(/\n+$/, '').split('\n');
    var continued = false;
    var heredoc = null;
    code.textContent = '';
    lines.forEach(function (line, i) {
      var span = el('span', { class: 'line', text: line });
      var prompt = '$';
      if (heredoc) {
        prompt = '';
        if (line.replace(/^\t+/, '').trim() === heredoc) heredoc = null;
      } else if (continued) {
        prompt = '';
      } else if (/^\s*#/.test(line)) {
        prompt = '';
        span.classList.add('comment');
      } else if (!line.trim()) {
        prompt = '';
      }
      if (!heredoc && prompt !== '' || (!heredoc && continued)) {
        var doc = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(line);
        if (doc) heredoc = doc[2];
      }
      continued = !heredoc && /\\$/.test(line);
      span.setAttribute('data-prompt', prompt);
      code.appendChild(span);
      if (i < lines.length - 1) code.appendChild(document.createTextNode('\n'));
    });
    code.classList.add('has-lines');
  }

  function copyButton(text, label) {
    var button = el('button', { type: 'button', class: 'copy-btn', 'aria-label': label, title: label }, [
      icon('copy'), el('span', { class: 'copy-label', text: 'Copy' }),
    ]);
    var timer = null;
    button.addEventListener('click', function () {
      copyText(text).then(function (ok) {
        var labelEl = $('.copy-label', button);
        labelEl.textContent = ok ? 'Copied' : 'Press Ctrl+C';
        button.classList.toggle('is-copied', ok);
        announce(ok ? 'Copied to clipboard' : 'Copy failed. Select the text and copy it manually.');
        window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          labelEl.textContent = 'Copy';
          button.classList.remove('is-copied');
        }, 1800);
      });
    });
    return button;
  }

  function markScrollable(scope) {
    $$('pre, .table-wrap', scope).forEach(function (box) {
      if (box.closest('.lab-ws, .term')) return;
      var scrolls = box.scrollWidth > box.clientWidth + 1;
      if (scrolls && !box.hasAttribute('tabindex')) {
        box.setAttribute('tabindex', '0');
        box.setAttribute('data-scroll-focus', '');
        if (box.classList.contains('table-wrap') && !box.hasAttribute('aria-label')) {
          box.setAttribute('role', 'region');
          box.setAttribute('aria-label', 'Scrollable table');
        }
      } else if (!scrolls && box.hasAttribute('data-scroll-focus')) {
        box.removeAttribute('tabindex');
        box.removeAttribute('data-scroll-focus');
      }
    });
  }

  /* ------------------------------------------------------------------ tabs (authoring.md §3.3) */

  function enhanceTabs(box, index) {
    var key = box.getAttribute('data-tabs') || '';
    var panels = Array.prototype.filter.call(box.children, function (child) { return child.hasAttribute('data-tab'); });
    if (!panels.length || box.classList.contains('is-enhanced')) return;
    var list = el('div', { class: 'tab-list', role: 'tablist', 'aria-label': box.getAttribute('aria-label') || 'Choose an option' });
    var base = 'tabs-' + index;
    var buttons = panels.map(function (panel, i) {
      var tabId = base + '-tab-' + i;
      if (!panel.id) panel.id = base + '-panel-' + i;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tabId);
      panel.setAttribute('tabindex', '0');
      var button = el('button', {
        type: 'button', role: 'tab', class: 'tab', id: tabId, 'aria-controls': panel.id, text: panel.getAttribute('data-tab'),
      });
      button.addEventListener('click', function () { select(i, true); });
      button.addEventListener('keydown', onKey);
      list.appendChild(button);
      return button;
    });
    box.insertBefore(list, box.firstChild);
    box.classList.add('is-enhanced');

    function select(i, remember) {
      buttons.forEach(function (button, j) {
        button.setAttribute('aria-selected', j === i ? 'true' : 'false');
        button.setAttribute('tabindex', j === i ? '0' : '-1');
        panels[j].hidden = j !== i;
      });
      if (remember && key) {
        var label = panels[i].getAttribute('data-tab');
        storageSet(TABS_KEY + key, label);
        (tabGroups[key] || []).forEach(function (fn) { if (fn !== selectByLabel) fn(label); });
      }
    }

    function selectByLabel(label) {
      var i = indexOfLabel(label);
      if (i >= 0) select(i, false);
    }

    function indexOfLabel(label) {
      if (!label) return -1;
      var wanted = String(label).toLowerCase();
      for (var i = 0; i < panels.length; i++) {
        if (panels[i].getAttribute('data-tab').toLowerCase() === wanted) return i;
      }
      return -1;
    }

    function onKey(event) {
      var i = buttons.indexOf(event.currentTarget);
      var next = null;
      if (event.key === 'ArrowRight') next = (i + 1) % buttons.length;
      else if (event.key === 'ArrowLeft') next = (i - 1 + buttons.length) % buttons.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = buttons.length - 1;
      if (next === null) return;
      event.preventDefault();
      select(next, true);
      buttons[next].focus();
    }

    if (key) (tabGroups[key] = tabGroups[key] || []).push(selectByLabel);
    var start = indexOfLabel(key ? storageGet(TABS_KEY + key) : null);
    if (start < 0 && key === 'os') start = guessOsTab(panels);
    select(start < 0 ? 0 : start, false);
  }

  function guessOsTab(panels) {
    var platform = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '').toLowerCase();
    var os = /mac|iphone|ipad/.test(platform) ? 'mac' : /win/.test(platform) ? 'win' : /linux|x11|cros|android/.test(platform) ? 'linux' : '';
    if (!os) return -1;
    for (var i = 0; i < panels.length; i++) {
      if (panels[i].getAttribute('data-tab').toLowerCase().indexOf(os) >= 0) return i;
    }
    return -1;
  }

  /* ------------------------------------------------------------------ stepper (authoring.md §3.4) */

  function enhanceStepper(box) {
    var steps = Array.prototype.filter.call(box.children, function (child) { return child.hasAttribute('data-step'); });
    if (!steps.length || box.classList.contains('is-enhanced')) return;
    var total = steps.length;
    var current = 0;
    box.classList.add('is-enhanced');

    var dots = el('ol', { class: 'stepper-dots', 'aria-label': 'Steps' });
    var dotButtons = steps.map(function (step, i) {
      var button = el('button', { type: 'button', class: 'stepper-dot', 'aria-label': 'Step ' + (i + 1) + ': ' + step.getAttribute('data-step'), text: String(i + 1) });
      button.addEventListener('click', function () { go(i, true); });
      dots.appendChild(el('li', null, button));
      return button;
    });

    steps.forEach(function (step, i) {
      step.classList.add('stepper-step');
      step.insertBefore(el('p', { class: 'step-title' }, [
        el('span', { class: 'step-count', text: 'Step ' + (i + 1) + ' of ' + total }),
        el('span', { class: 'step-name', text: step.getAttribute('data-step') }),
      ]), step.firstChild);
    });

    var prev = el('button', { type: 'button', class: 'btn btn-quiet stepper-prev' }, [icon('arrowLeft'), 'Back']);
    var next = el('button', { type: 'button', class: 'btn stepper-next' });
    var live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
    prev.addEventListener('click', function () { go(current - 1, true); });
    next.addEventListener('click', function () { go(current + 1 >= total ? 0 : current + 1, true); });
    var controls = el('div', { class: 'stepper-controls' }, [prev, next]);

    var head = el('div', { class: 'stepper-head' }, [
      el('span', { class: 'stepper-label' }, [icon('arrowRight'), 'Walkthrough · ' + total + ' steps']),
      el('span', { class: 'stepper-hint', text: 'Use Next, the numbers or the \u2190 \u2192 keys' }),
    ]);
    box.insertBefore(dots, box.firstChild);
    box.insertBefore(head, box.firstChild);
    box.appendChild(controls);
    box.appendChild(live);
    box.setAttribute('tabindex', '0');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Walkthrough, ' + total + ' steps');
    box.classList.add('is-fresh');
    box.addEventListener('keydown', function (e) {
      if (e.target.closest('input, textarea')) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); go(current + 1, true); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); go(current - 1, true); }
    });

    function go(i, announceIt) {
      current = Math.max(0, Math.min(total - 1, i));
      steps.forEach(function (step, j) { step.hidden = j !== current; });
      dotButtons.forEach(function (button, j) {
        button.classList.toggle('is-current', j === current);
        button.classList.toggle('is-past', j < current);
        button.parentNode.classList.toggle('is-past', j < current);
        if (j === current) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
      });
      prev.disabled = current === 0;
      if (announceIt) box.classList.remove('is-fresh');
      next.textContent = '';
      append(next, current === total - 1 ? [icon('reset'), 'Start over'] : ['Next: step ' + (current + 2) + ' of ' + total, icon('arrowRight')]);
      if (announceIt) live.textContent = 'Step ' + (current + 1) + ' of ' + total + ': ' + steps[current].getAttribute('data-step');
    }
    go(0, false);
  }

  /* ------------------------------------------------------------------ hotspot diagrams (authoring.md §3.5) */

  function enhanceHotspots(figure, index) {
    if (figure.classList.contains('is-enhanced')) return;
    figure.classList.add('is-enhanced');
    var svg = $('svg', figure);
    // role="img" hides the clickable parts from assistive technology; a group keeps them reachable.
    if (svg && svg.getAttribute('role') === 'img') svg.setAttribute('role', 'group');
    var spots = $$('[data-hotspot]', figure);
    var infos = $$('.hotspot-info[data-for]', figure);
    var active = null;

    infos.forEach(function (info, i) {
      if (!info.id) info.id = 'hotspot-' + index + '-' + i;
      info.setAttribute('tabindex', '-1');
    });

    function infoFor(name) {
      for (var i = 0; i < infos.length; i++) if (infos[i].getAttribute('data-for') === name) return infos[i];
      return null;
    }

    function activate(spot) {
      var name = spot.getAttribute('data-hotspot');
      var same = active === name;
      active = same ? null : name;
      spots.forEach(function (other) {
        var on = !same && other.getAttribute('data-hotspot') === name;
        other.classList.toggle('is-active', on);
        other.setAttribute('aria-expanded', on ? 'true' : 'false');
      });
      infos.forEach(function (info) { info.hidden = same || info.getAttribute('data-for') !== name; });
      figure.classList.toggle('has-active', !same);
    }

    spots.forEach(function (spot) {
      if (!spot.hasAttribute('tabindex')) spot.setAttribute('tabindex', '0');
      if (!spot.getAttribute('role')) spot.setAttribute('role', 'button');
      spot.setAttribute('aria-expanded', 'false');
      var info = infoFor(spot.getAttribute('data-hotspot'));
      if (info) spot.setAttribute('aria-controls', info.id);
      spot.addEventListener('click', function () { activate(spot); });
      spot.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          activate(spot);
        }
      });
    });
  }

  /* ------------------------------------------------------------------ quiz (authoring.md §3.7) */

  function enhanceQuiz(section) {
    if (section.classList.contains('is-enhanced')) return;
    var questions = $$('.q', section);
    if (!questions.length) return;
    section.classList.add('is-enhanced');
    var lessonId = document.body.getAttribute('data-lesson');
    var firstTry = {};
    var solved = {};
    var summary = el('div', { class: 'quiz-summary', role: 'status', 'aria-live': 'polite' });
    section.appendChild(summary);
    var bar = el('span');
    var count = el('span', { class: 'quiz-progress-count' });
    var progressRow = el('div', { class: 'quiz-progress', 'aria-hidden': 'true' }, [el('span', { class: 'quiz-progress-bar' }, [bar]), count]);
    section.insertBefore(progressRow, questions[0]);
    function renderProgress() {
      var done = Object.keys(solved).length;
      bar.style.width = (100 * done / questions.length) + '%';
      count.textContent = done + ' of ' + questions.length + ' answered';
    }
    renderProgress();

    questions.forEach(function (q, qi) {
      var answer = (q.getAttribute('data-answer') || '').trim();
      var options = $$('.q-options > li[data-option]', q);
      var text = $('.q-text', q);
      if (text) text.insertBefore(el('span', { class: 'q-num', text: 'Question ' + (qi + 1) + ' of ' + questions.length }), text.firstChild);
      var feedback = el('p', { class: 'q-feedback', role: 'status' });
      var explain = $('.q-explain', q);
      if (explain) q.insertBefore(feedback, explain); else q.appendChild(feedback);

      options.forEach(function (li, oi) {
        var button = el('button', { type: 'button', class: 'q-opt' });
        button.appendChild(el('span', { class: 'q-letter', 'aria-hidden': 'true', text: String.fromCharCode(65 + oi) }));
        var label = el('span', { class: 'q-label' });
        while (li.firstChild) label.appendChild(li.firstChild);
        button.appendChild(label);
        button.appendChild(el('span', { class: 'q-mark', 'aria-hidden': 'true' }));
        li.appendChild(button);
        button.addEventListener('click', function () { choose(q, qi, li, button, answer, options, feedback); });
      });
    });

    function choose(q, qi, li, button, answer, options, feedback) {
      if (solved[qi] || button.disabled) return;
      var correct = li.getAttribute('data-option') === answer;
      q.classList.add('is-answered');
      if (!(qi in firstTry)) {
        firstTry[qi] = correct;
        if (lessonId && globalThis.KubeCourse) progress.quizAnswered(lessonId, qi, correct);
      }
      li.classList.add(correct ? 'is-correct' : 'is-wrong');
      $('.q-mark', button).textContent = '';
      $('.q-mark', button).appendChild(icon(correct ? 'check' : 'wrong'));
      button.appendChild(srOnly(correct ? ' (correct)' : ' (incorrect)'));
      if (correct) {
        solved[qi] = true;
        q.classList.add('is-solved');
        options.forEach(function (other) { $('.q-opt', other).disabled = true; });
        feedback.textContent = firstTry[qi] ? 'Correct.' : 'Correct this time.';
        feedback.className = 'q-feedback is-correct';
      } else {
        button.disabled = true;
        feedback.textContent = 'Not quite. Try another answer.';
        feedback.className = 'q-feedback is-wrong';
      }
      renderSummary();
      renderProgress();
    }

    function renderSummary() {
      var answered = Object.keys(firstTry).length;
      summary.textContent = '';
      if (answered < questions.length) return;
      var right = Object.keys(firstTry).filter(function (k) { return firstTry[k]; }).length;
      var retry = el('button', { type: 'button', class: 'btn btn-quiet' }, [icon('reset'), 'Try the quiz again']);
      retry.addEventListener('click', resetQuiz);
      append(summary, [
        el('p', { class: 'quiz-score' }, [
          el('strong', { text: right + ' of ' + questions.length }),
          ' right on the first try. ' + (right === questions.length ? 'Well done.' : 'The explanations above show the reasoning.'),
        ]),
        retry,
      ]);
    }

    function resetQuiz() {
      firstTry = {};
      solved = {};
      questions.forEach(function (q) {
        q.classList.remove('is-answered', 'is-solved');
        var feedback = $('.q-feedback', q);
        feedback.textContent = '';
        feedback.className = 'q-feedback';
        $$('.q-options > li', q).forEach(function (li) {
          li.classList.remove('is-correct', 'is-wrong');
          var button = $('.q-opt', li);
          button.disabled = false;
          $('.q-mark', button).textContent = '';
          $$('.sr-only', button).forEach(function (node) { node.remove(); });
        });
      });
      summary.textContent = '';
      renderProgress();
      var first = $('.q-opt', section);
      if (first) first.focus();
    }
  }

  /* ------------------------------------------------------------------ filter (reference pages) */

  function enhanceFilter(input) {
    var target = $(input.getAttribute('data-filter'));
    if (!target || input.hasAttribute('data-enhanced')) return;
    input.setAttribute('data-enhanced', '');
    var items = $$('[data-filter-item]', target);
    var groups = $$('[data-filter-group]', target);
    var empty = el('p', { class: 'filter-empty', hidden: true });
    var status = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
    target.parentNode.insertBefore(empty, target.nextSibling);
    input.parentNode.insertBefore(status, input.nextSibling);
    var timer = null;

    var groupText = groups.map(function (group) {
      var heading = $('h2, h3', group);
      return heading ? heading.textContent.toLowerCase() : '';
    });

    function apply() {
      var query = input.value.trim().toLowerCase();
      var terms = query.split(/\s+/).filter(Boolean);
      var shown = 0;
      var matchesGroup = groups.map(function (group, i) {
        return terms.length > 0 && terms.every(function (t) { return groupText[i].indexOf(t) >= 0; });
      });
      items.forEach(function (item) {
        var group = item.closest('[data-filter-group]');
        var gi = group ? groups.indexOf(group) : -1;
        var text = item.textContent.toLowerCase();
        var ok = !terms.length || (gi >= 0 && matchesGroup[gi]) || terms.every(function (t) { return text.indexOf(t) >= 0; });
        item.hidden = !ok;
        if (ok) shown += 1;
      });
      groups.forEach(function (group) {
        group.hidden = !$('[data-filter-item]:not([hidden])', group);
      });
      empty.hidden = shown > 0;
      empty.textContent = shown ? '' : 'No matches for “' + input.value.trim() + '”. Try a shorter or different word.';
      status.textContent = terms.length ? (shown ? plural(shown, 'match', 'matches') : 'No matches') : '';
    }

    input.addEventListener('input', function () {
      window.clearTimeout(timer);
      timer = window.setTimeout(apply, 80);
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && input.value) {
        event.preventDefault();
        input.value = '';
        apply();
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      var t = event.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.documentElement.classList.contains('lab-open')) return;
      event.preventDefault();
      input.focus();
    });
    if (input.value) apply();
  }

  function enhanceComponents(scope) {
    if (!scope) return;
    enhanceCodeBlocks(scope);
    $$('.tabs[data-tabs]', scope).forEach(enhanceTabs);
    $$('[data-stepper]', scope).forEach(enhanceStepper);
    $$('[data-hotspots]', scope).forEach(enhanceHotspots);
    $$('[data-quiz]', scope).forEach(enhanceQuiz);
    $$('input.filter[data-filter]', scope).forEach(enhanceFilter);
    markScrollable(scope);
    var timer = null;
    window.addEventListener('resize', function () {
      window.clearTimeout(timer);
      timer = window.setTimeout(function () { markScrollable(scope); }, 200);
    });
  }

  /* ------------------------------------------------------------------ landing page */

  function initLanding() {
    var path = $('[data-path]');
    var overall = $('[data-overall]');
    var cont = $('[data-continue]');
    var start = $('[data-start]');
    if (start && COURSE.lessons[0]) start.setAttribute('href', url(COURSE.lessons[0].file));
    $$('[data-course-text]').forEach(function (node) {
      var key = node.getAttribute('data-course-text');
      var value = key === 'count' ? String(COURSE.lessons.length) : COURSE[key];
      if (value) node.textContent = value;
    });

    function render() {
      var all = progress.all();
      if (path) renderPath(path, all);
      if (overall) renderOverall(overall);
      if (cont) renderContinue(cont, all);
    }
    render();
    onProgress(render);
  }

  function renderPath(container, all) {
    container.textContent = '';
    COURSE.tracks.forEach(function (track, ti) {
      var lessons = lessonsInTrack(track.id);
      var done = lessons.filter(function (lesson) { return lessonState(all[lesson.id]) === 'done'; }).length;
      var list = el('ol', { class: 'path-lessons' });
      lessons.forEach(function (lesson) {
        var state = lessonState(all[lesson.id]);
        list.appendChild(el('li', { class: 'path-lesson is-' + state }, el('a', { class: 'path-link', href: url(lesson.file) }, [
          el('span', { class: 'path-num', 'aria-hidden': 'true' }, state === 'done' ? icon('check') : String(lesson.n)),
          el('span', { class: 'path-main' }, [
            el('span', { class: 'path-title' }, [srOnly('Lesson ' + lesson.n + ': '), lesson.title]),
            el('span', { class: 'path-summary', text: lesson.summary || '' }),
          ]),
          el('span', { class: 'path-meta' }, [
            el('span', { class: 'path-time' }, [icon('clock'), lesson.minutes + ' min']),
            el('span', { class: 'path-level level-' + String(lesson.level || '').toLowerCase(), text: lesson.level }),
          ]),
          el('span', { class: 'path-state', title: STATE_TEXT[state] }, [icon(STATE_ICON[state]), srOnly(STATE_TEXT[state])]),
        ])));
      });
      container.appendChild(el('section', { class: 'path-track', id: 'track-' + track.id, 'aria-labelledby': 'track-' + track.id + '-title' }, [
        el('div', { class: 'path-track-head' }, [
          el('span', { class: 'path-track-num', text: String(ti + 1), 'aria-hidden': 'true' }),
          el('div', { class: 'path-track-titles' }, [
            el('h3', { id: 'track-' + track.id + '-title', text: track.title }),
            el('p', { text: track.blurb || '' }),
          ]),
          el('span', { class: 'path-track-count', text: done + ' / ' + lessons.length + ' done' }),
        ]),
        list,
      ]));
    });
    if (COURSE.reference.length) container.appendChild(renderReferenceTrack());
  }

  function renderReferenceTrack() {
    var track = referenceTrack();
    var list = el('ol', { class: 'path-lessons' });
    COURSE.reference.forEach(function (ref, i) {
      list.appendChild(el('li', { class: 'path-lesson is-ref' }, el('a', { class: 'path-link', href: url(ref.file) }, [
        el('span', { class: 'path-num', 'aria-hidden': 'true', text: referenceNumber(i) }),
        el('span', { class: 'path-main' }, [
          el('span', { class: 'path-title', text: ref.title }),
          el('span', { class: 'path-summary', text: ref.summary || '' }),
        ]),
        el('span', { class: 'path-meta' }),
        el('span', { class: 'path-state' }),
      ])));
    });
    return el('section', { class: 'path-track', id: 'track-' + track.id, 'aria-labelledby': 'track-' + track.id + '-title' }, [
      el('div', { class: 'path-track-head' }, [
        el('span', { class: 'path-track-num', text: String(COURSE.tracks.length + 1), 'aria-hidden': 'true' }),
        el('div', { class: 'path-track-titles' }, [
          el('h3', { id: 'track-' + track.id + '-title', text: track.title }),
          el('p', { text: track.blurb || '' }),
        ]),
      ]),
      list,
    ]);
  }

  function renderOverall(container) {
    var sum = progress.summary();
    container.textContent = '';
    var text = sum.complete === 0 && sum.started === 0
      ? 'Your progress is saved in this browser as you go.'
      : sum.complete + ' of ' + sum.total + ' lessons complete';
    append(container, [
      el('div', { class: 'overall-row' }, [
        el('span', { class: 'overall-text', text: text }),
        sum.started > 0 ? resetButton() : null,
      ]),
      meterBar(sum.complete, sum.total, 'Course progress'),
    ]);
  }

  function resetButton() {
    var button = el('button', { type: 'button', class: 'link-btn', text: 'Reset progress' });
    button.addEventListener('click', function () {
      if (window.confirm('Reset your progress? This clears completed lessons, labs and quiz scores in this browser.')) {
        progress.reset();
        announce('Progress reset');
      }
    });
    return button;
  }

  function continueTarget(all) {
    var lessons = COURSE.lessons;
    var any = lessons.some(function (lesson) { return all[lesson.id] && all[lesson.id].started; });
    if (!any) return null;
    var last = lessonById(progress.last());
    if (last && !(all[last.id] && all[last.id].complete)) return last;
    var startAt = last ? last.n : 0;
    for (var i = 0; i < lessons.length; i++) {
      var lesson = lessons[(startAt + i) % lessons.length];
      if (!(all[lesson.id] && all[lesson.id].complete)) return lesson;
    }
    return null;
  }

  function renderContinue(slot, all) {
    slot.textContent = '';
    var target = continueTarget(all);
    if (!target) return;
    slot.appendChild(el('a', { class: 'btn btn-lg btn-secondary', href: url(target.file) }, [
      'Continue: Lesson ' + target.n, icon('arrowRight'),
    ]));
    slot.appendChild(el('p', { class: 'continue-title', text: target.title }));
  }

  /* ------------------------------------------------------------------ reference pages */

  /* Reference pages share the lesson layout (sidebar, content, "On this page" rail, built in
     buildChrome); here they get the lesson-style breadcrumb: Lessons / Reference. */
  function initReference() {
    var main = document.getElementById('main');
    var head = main && $('.page-head', main);
    if (!head || $('.breadcrumb', head)) return;
    var track = referenceTrack();
    head.insertBefore(el('nav', { class: 'breadcrumb', 'aria-label': 'Breadcrumb' }, el('ol', null, [
      el('li', null, el('a', { href: url('index.html#path'), text: 'Lessons' })),
      el('li', null, el('a', { href: url('index.html#track-' + track.id), text: track.title })),
    ])), head.firstChild);
  }

  /* ------------------------------------------------------------------ 404 */

  function init404() {
    var name = window.location.pathname.split('/').filter(Boolean).pop() || '/';
    try { name = decodeURIComponent(name); } catch (e) { /* keep it encoded */ }
    name = name.slice(0, 60);
    $$('[data-404-path]').forEach(function (slot) { slot.textContent = name; });
    var home = $('[data-home]');
    if (home) home.setAttribute('href', url('index.html'));
    var lessons = $('[data-lessons]');
    if (lessons) lessons.setAttribute('href', url('index.html#path'));
  }

  /* ------------------------------------------------------------------ boot */

  globalThis.KubeCourse = {
    course: COURSE,
    root: ROOT,
    url: url,
    progress: progress,
    lesson: lessonById,
    track: trackById,
    neighbours: neighbours,
    lessonUrl: lessonUrl,
    nextLesson: function (id) { return neighbours(id).next; },
    announce: announce,
    copyText: copyText,
    icon: icon,
    prefersReducedMotion: prefersReducedMotion,
    enhance: enhanceComponents,
    page: { kind: pageKind(), lesson: document.body.getAttribute('data-lesson') || null },
  };

  function init() {
    var kind = pageKind();
    var lesson = kind === 'lesson' ? lessonById(document.body.getAttribute('data-lesson')) : null;
    initTheme();
    buildChrome(kind, lesson);
    if (kind === 'lesson') initLesson(lesson);
    if (kind === 'reference') initReference();
    if (kind === 'home') initLanding();
    if (kind === '404') init404();
    enhanceComponents(document.getElementById('main'));
    initLabCards();
    html.classList.add('site-ready');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
