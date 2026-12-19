/*
 * ui/terminal.js: renders a KubeSim terminal (docs/engine.md §5.1, §5.3 and §7) in the DOM.
 *
 *   var view = KubeSim.ui.terminal.create(term, { label: 'Terminal 1' });
 *   container.appendChild(view.el);
 *
 * A real <textarea> sits under the rendered input line, so mobile keyboards, IME and paste
 * work; the visible line (prompt, text, block cursor) is drawn with spans. Output lines are
 * strings or segment arrays ({ t, c }) and are always rendered with textContent.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var ui = KS.ui = KS.ui || {};

  var MAX_LINES = 2000;
  var MAX_HISTORY = 500;
  var SEGMENT_CLASSES = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray', 'bold', 'dim', 'italic', 'underline', 'inverse'];
  var counter = 0;

  /* ------------------------------------------------------------------ line helpers */

  function segmentClass(c) {
    return String(c || '').split(/\s+/).filter(function (name) {
      return SEGMENT_CLASSES.indexOf(name) >= 0;
    }).map(function (name) { return 't-' + name; }).join(' ');
  }

  function toSegments(line) {
    if (line === null || line === undefined) return [];
    if (typeof line === 'string') return [{ t: line }];
    if (!Array.isArray(line)) return [typeof line === 'object' ? line : { t: String(line) }];
    return line.map(function (seg) {
      if (seg === null || seg === undefined) return { t: '' };
      return typeof seg === 'string' ? { t: seg } : seg;
    });
  }

  function lineText(line) {
    return toSegments(line).map(function (seg) { return seg.t === undefined ? '' : String(seg.t); }).join('');
  }

  // One logical write may contain newlines: split it into display lines, keeping segment classes.
  function splitLines(line) {
    if (typeof line === 'string') {
      var text = line.replace(/\r\n?/g, '\n');
      if (text.length > 1 && text.charAt(text.length - 1) === '\n') text = text.slice(0, -1);
      return text.split('\n').map(function (part) { return [{ t: part }]; });
    }
    var lines = [];
    var current = [];
    toSegments(line).forEach(function (seg) {
      var parts = String(seg.t === undefined ? '' : seg.t).replace(/\r\n?/g, '\n').split('\n');
      parts.forEach(function (part, i) {
        if (i > 0) { lines.push(current); current = []; }
        if (part) current.push({ t: part, c: seg.c });
      });
    });
    lines.push(current);
    return lines;
  }

  function appendSegments(node, line) {
    toSegments(line).forEach(function (seg) {
      var text = seg.t === undefined ? '' : String(seg.t);
      if (!text) return;
      var cls = segmentClass(seg.c);
      if (!cls) { node.appendChild(document.createTextNode(text)); return; }
      var span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      node.appendChild(span);
    });
    return node;
  }

  function lineNode(line) {
    var node = document.createElement('div');
    node.className = 'term-line';
    appendSegments(node, line);
    return node;
  }

  function concatLine(a, b) {
    return toSegments(a).concat(toSegments(b));
  }

  function make(tag, cls, attrs) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (attrs) Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    return node;
  }

  function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  /* ------------------------------------------------------------------ the view */

  function createTerminal(term, options) {
    options = options || {};
    var id = 'term-' + (++counter);
    var listeners = Object.create(null);
    var state = {
      mode: options.busy ? 'busy' : 'idle', // idle | running | reading | busy | editing
      prompt: '$ ',
      initialPrompt: null,
      buffer: null,          // pending multi-line command (continuation prompt "> ")
      history: [],
      histIndex: -1,
      draft: '',
      queue: [],             // complete lines waiting to be submitted (paste, type-ahead)
      queueTail: null,       // text left in the input once the queue drains
      read: null,            // { prompt, secret, resolve }
      kill: '',
      lastTab: false,
      escape: false,
      runToken: 0,
      interruptedAt: 0,
      stick: true,
      pending: [],           // output nodes waiting for the next flush
      flushQueued: false,
      lives: [],
      typing: null,
      destroyed: false,
      offPrompt: null,
      charWidth: 0,
    };

    /* ---------- DOM */

    var root = make('div', 'term', { 'data-mode': state.mode });
    var screen = make('div', 'term-screen', { tabindex: '-1' });
    var output = make('div', 'term-output', {
      role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions', 'aria-label': (options.label || 'Terminal') + ' output',
    });
    var inputLine = make('div', 'term-inputline');
    var promptEl = make('span', 'term-prompt');
    var textEl = make('span', 'term-text', { 'aria-hidden': 'true' });
    var beforeEl = make('span', 'term-before');
    var selEl = make('span', 'term-sel');
    var cursorEl = make('span', 'term-cursor');
    var afterEl = make('span', 'term-after');
    var input = make('textarea', 'term-input', {
      rows: '1', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false',
      'aria-label': (options.label || 'Terminal') + ' input', 'aria-describedby': id + '-help', enterkeyhint: 'send',
      'data-gramm': 'false', 'data-enable-grammarly': 'false', wrap: 'off',
    });
    var help = make('p', 'sr-only', { id: id + '-help' });
    help.textContent = 'Type a command and press Enter. Tab completes, the Up and Down arrows browse history, and Control C stops a running command. To move focus out of the terminal, press Escape then Tab, or Shift Tab.';
    var escHint = make('div', 'term-esc-hint', { 'aria-hidden': 'true' });
    escHint.textContent = 'Press Tab to move focus out of the terminal';
    escHint.hidden = true;
    var measure = make('span', 'term-measure', { 'aria-hidden': 'true' });
    measure.textContent = 'MMMMMMMMMM';

    textEl.appendChild(beforeEl);
    textEl.appendChild(selEl);
    textEl.appendChild(cursorEl);
    textEl.appendChild(afterEl);
    inputLine.appendChild(promptEl);
    inputLine.appendChild(textEl);
    inputLine.appendChild(input);
    screen.appendChild(output);
    screen.appendChild(inputLine);
    screen.appendChild(measure);
    root.appendChild(screen);
    root.appendChild(help);
    root.appendChild(escHint);

    /* ---------- events */

    function emit(name, payload) {
      (listeners[name] || []).slice().forEach(function (fn) {
        try { fn(payload); } catch (e) { console.error(e); }
      });
    }

    function on(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
      return function off() {
        var list = listeners[name] || [];
        var i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    }

    /* ---------- output */

    function writeLine(line) {
      splitLines(line).forEach(function (part) { state.pending.push(lineNode(part)); });
      queueFlush();
    }

    function queueFlush() {
      if (state.flushQueued) return;
      state.flushQueued = true;
      Promise.resolve().then(flush);
    }

    function flush() {
      state.flushQueued = false;
      if (!state.pending.length) return;
      var fragment = document.createDocumentFragment();
      state.pending.forEach(function (node) { fragment.appendChild(node); });
      state.pending = [];
      output.appendChild(fragment);
      trimScrollback();
      scrollToEnd(false);
    }

    function trimScrollback() {
      var extra = output.childNodes.length - MAX_LINES;
      while (extra > 0 && output.firstChild) {
        output.removeChild(output.firstChild);
        extra -= 1;
      }
    }

    function scrollToEnd(force) {
      if (!force && !state.stick) return;
      state.stick = true;
      screen.scrollTop = screen.scrollHeight;
    }

    function clearScreen() {
      state.pending = [];
      output.textContent = '';
      state.lives.forEach(function (live) { output.appendChild(live); });
      scrollToEnd(true);
    }

    function createLive() {
      flush();
      var box = make('div', 'term-live', { 'aria-busy': 'true' });
      output.appendChild(box);
      state.lives.push(box);
      var finished = false;
      return {
        update: function (lines) {
          if (finished) return;
          box.textContent = '';
          [].concat(lines || []).forEach(function (line) {
            splitLines(line).forEach(function (part) { box.appendChild(lineNode(part)); });
          });
          scrollToEnd(false);
        },
        done: function () {
          if (finished) return;
          finished = true;
          box.setAttribute('aria-busy', 'false');
          var i = state.lives.indexOf(box);
          if (i >= 0) state.lives.splice(i, 1);
        },
      };
    }

    /* ---------- prompt and input rendering */

    function refreshPrompt() {
      var next = '$ ';
      try { next = typeof term.prompt === 'function' ? term.prompt() : (term.prompt || '$ '); } catch (e) { next = '$ '; }
      state.prompt = next;
      if (state.initialPrompt === null) state.initialPrompt = lineText(next);
    }

    function inSubshell() {
      return state.initialPrompt !== null && lineText(state.prompt) !== state.initialPrompt;
    }

    function currentPrompt() {
      if (state.mode === 'reading' && state.read) return state.read.prompt;
      if (state.mode !== 'idle') return '';
      return state.buffer !== null ? '> ' : state.prompt;
    }

    function render() {
      if (state.destroyed) return;
      root.setAttribute('data-mode', state.mode);
      promptEl.textContent = '';
      appendSegments(promptEl, currentPrompt());
      var value = input.value;
      var start = input.selectionStart || 0;
      var end = input.selectionEnd || 0;
      if (state.mode === 'reading' && state.read && state.read.secret) {
        value = '';
        start = end = 0;
      }
      if (start !== end) {
        beforeEl.textContent = value.slice(0, start);
        selEl.textContent = value.slice(start, end);
        cursorEl.textContent = '';
        cursorEl.hidden = true;
        afterEl.textContent = value.slice(end);
        return;
      }
      var at = value.charAt(start);
      beforeEl.textContent = value.slice(0, start);
      selEl.textContent = '';
      cursorEl.hidden = false;
      if (!at || at === '\n') {
        cursorEl.textContent = ' ';
        afterEl.textContent = value.slice(start);
      } else {
        cursorEl.textContent = at;
        afterEl.textContent = value.slice(start + 1);
      }
    }

    var renderQueued = false;
    function renderSoon() {
      if (renderQueued) return;
      renderQueued = true;
      window.requestAnimationFrame(function () { renderQueued = false; render(); });
    }

    function setValue(text, caret) {
      input.value = text;
      var at = caret === undefined ? text.length : caret;
      input.setSelectionRange(at, at);
      render();
    }

    function setCaret(at) {
      input.setSelectionRange(at, at);
      render();
    }

    function replaceSelection(text) {
      var start = input.selectionStart;
      var end = input.selectionEnd;
      input.setRangeText(text, start, end, 'end');
      render();
    }

    /* ---------- submitting */

    function submit() {
      stopTyping();
      var line = input.value;
      input.value = '';
      state.histIndex = -1;
      state.draft = '';
      if (state.mode === 'reading') { finishRead(line); return; }
      if (state.mode === 'running' || state.mode === 'busy') {
        writeLine(line);
        state.queue.push(line);
        render();
        return;
      }
      if (state.mode !== 'idle') return;
      acceptLine(line);
    }

    function echoInput(line) {
      var parts = line.split('\n');
      parts.forEach(function (part, i) {
        writeLine(concatLine(i === 0 ? currentPrompt() : '> ', part));
      });
    }

    function acceptLine(line) {
      echoInput(line);
      state.buffer = state.buffer === null ? line : state.buffer + '\n' + line;
      var complete = true;
      try { complete = typeof term.isComplete === 'function' ? term.isComplete(state.buffer) !== false : true; } catch (e) { complete = true; }
      if (!complete) {
        render();
        scrollToEnd(true);
        drainQueue();
        return;
      }
      var command = state.buffer;
      state.buffer = null;
      if (!command.trim()) {
        render();
        scrollToEnd(true);
        drainQueue();
        return;
      }
      addHistory(command);
      runCommand(command);
    }

    function runCommand(command) {
      state.mode = 'running';
      state.interruptedAt = 0;
      var token = ++state.runToken;
      render();
      scrollToEnd(true);
      emit('run', { input: command });
      var io = {
        write: function (line) { writeLine(line); },
        clear: function () { clearScreen(); },
        edit: function (opts) { return openEditor(opts); },
        read: function (prompt, opts) { return startRead(prompt, opts); },
        live: function () { return createLive(); },
      };
      var result;
      try { result = Promise.resolve(term.run(command, io)); } catch (err) { result = Promise.reject(err); }
      result.then(function (code) {
        finishRun(token, command, code);
      }, function (err) {
        if (token === state.runToken) writeLine([{ t: 'kubesim: internal error: ' + ((err && err.message) || err), c: 'red' }]);
        if (globalThis.console) console.error(err);
        finishRun(token, command, 1);
      });
    }

    function finishRun(token, command, code) {
      if (state.destroyed || token !== state.runToken) return;
      flush();
      if (state.read) {
        var pendingRead = state.read;
        state.read = null;
        pendingRead.resolve('');
      }
      state.mode = 'idle';
      state.interruptedAt = 0;
      refreshPrompt();
      render();
      scrollToEnd(false);
      emit('command', { input: command, code: typeof code === 'number' ? code : 0 });
      drainQueue();
    }

    function drainQueue() {
      while (state.mode === 'idle' && state.queue.length) {
        acceptLine(state.queue.shift());
      }
      if (state.mode === 'idle' && !state.queue.length && state.queueTail !== null) {
        var tail = state.queueTail;
        state.queueTail = null;
        setValue(tail + input.value, tail.length);
      }
    }

    function addHistory(command) {
      if (!command.trim()) return;
      if (state.history[state.history.length - 1] !== command) state.history.push(command);
      if (state.history.length > MAX_HISTORY) state.history.shift();
    }

    /* ---------- interactive input: io.read() */

    function startRead(prompt, opts) {
      flush();
      return new Promise(function (resolve) {
        if (state.read) state.read.resolve('');
        state.read = { prompt: prompt === undefined || prompt === null ? '' : prompt, secret: !!(opts && opts.secret), resolve: resolve };
        state.mode = 'reading';
        input.value = '';
        render();
        scrollToEnd(true);
        if (root.contains(document.activeElement) || document.activeElement === document.body) focusInput();
      });
    }

    function finishRead(value) {
      var pending = state.read;
      state.read = null;
      if (!pending) return;
      writeLine(concatLine(pending.prompt, pending.secret ? '' : value));
      state.mode = 'running';
      render();
      pending.resolve(value);
    }

    /* ---------- editor: io.edit() */

    function openEditor(opts) {
      flush();
      var editor = ui.editor;
      if (!editor || typeof editor.open !== 'function') {
        writeLine([{ t: 'nano: the editor is not available', c: 'red' }]);
        return Promise.resolve(null);
      }
      var previous = state.mode;
      state.mode = 'editing';
      screen.setAttribute('inert', '');
      render();
      return Promise.resolve(editor.open(Object.assign({ host: root }, opts || {}))).then(function (result) {
        return result === undefined ? null : result;
      }, function () { return null; }).then(function (result) {
        screen.removeAttribute('inert');
        if (!state.destroyed) {
          state.mode = previous === 'editing' ? 'running' : previous;
          render();
          focusInput();
        }
        return result;
      });
    }

    /* ---------- keys */

    function interrupt() {
      stopTyping();
      if (state.mode === 'reading' && state.read) {
        var pending = state.read;
        state.read = null;
        writeLine(concatLine(pending.prompt, (pending.secret ? '' : input.value) + '^C'));
        input.value = '';
        state.mode = 'running';
        render();
        pending.resolve('');
        callInterrupt();
        return;
      }
      if (state.mode === 'running' || state.mode === 'busy') {
        writeLine(input.value + '^C');
        input.value = '';
        state.queue = [];
        state.queueTail = null;
        if (state.mode === 'running') {
          var now = Date.now();
          if (state.interruptedAt && now - state.interruptedAt > 1500) {
            // The command ignored the first Ctrl+C: give the prompt back anyway.
            state.runToken += 1;
            state.mode = 'idle';
            refreshPrompt();
          } else if (!state.interruptedAt) {
            state.interruptedAt = now;
          }
          callInterrupt();
        }
        render();
        scrollToEnd(true);
        return;
      }
      if (state.mode === 'idle') {
        writeLine(concatLine(currentPrompt(), input.value + '^C'));
        input.value = '';
        state.buffer = null;
        state.histIndex = -1;
        state.queue = [];
        state.queueTail = null;
        render();
        scrollToEnd(true);
      }
    }

    function callInterrupt() {
      try { if (typeof term.interrupt === 'function') term.interrupt(); } catch (e) { /* ignore */ }
    }

    function historyPrev() {
      if (state.mode !== 'idle' || !state.history.length) return;
      if (state.histIndex === -1) {
        state.draft = input.value;
        state.histIndex = state.history.length;
      }
      if (state.histIndex === 0) { bell(); return; }
      state.histIndex -= 1;
      setValue(state.history[state.histIndex]);
    }

    function historyNext() {
      if (state.mode !== 'idle' || state.histIndex === -1) return;
      state.histIndex += 1;
      if (state.histIndex >= state.history.length) {
        state.histIndex = -1;
        setValue(state.draft);
      } else {
        setValue(state.history[state.histIndex]);
      }
    }

    function killBefore() {
      var at = input.selectionStart;
      state.kill = input.value.slice(0, at);
      setValue(input.value.slice(at), 0);
    }

    function killAfter() {
      var at = input.selectionStart;
      state.kill = input.value.slice(at);
      setValue(input.value.slice(0, at), at);
    }

    function killWord() {
      var at = input.selectionStart;
      var head = input.value.slice(0, at);
      var cut = /\S*\s*$/.exec(head)[0].length || /\s*\S*\s*$/.exec(head)[0].length;
      if (!cut) { bell(); return; }
      state.kill = head.slice(head.length - cut);
      setValue(head.slice(0, head.length - cut) + input.value.slice(at), at - cut);
    }

    function ctrlD() {
      if (state.mode === 'reading') { finishRead(input.value); return; }
      if (state.mode !== 'idle') return;
      if (!input.value && state.buffer === null) {
        if (inSubshell()) { input.value = 'exit'; submit(); }
        return;
      }
      var at = input.selectionStart;
      if (at < input.value.length) {
        input.setRangeText('', at, at + 1, 'start');
        render();
      }
    }

    function bell() {
      root.classList.remove('is-bell');
      void root.offsetWidth;
      root.classList.add('is-bell');
      window.setTimeout(function () { root.classList.remove('is-bell'); }, 180);
    }

    /* ---------- Tab completion */

    function applyReplace(head, replace) {
      if (replace.indexOf(head) === 0) return replace;
      var lead = (/^(.*\s)?\S*$/.exec(head) || [])[1] || '';
      if (lead && replace.indexOf(lead) === 0) return replace;
      return lead + replace;
    }

    function completeInput() {
      if (state.mode !== 'idle' || typeof term.complete !== 'function') { bell(); return; }
      var value = input.value;
      var at = input.selectionStart;
      var head = value.slice(0, at);
      var tail = value.slice(input.selectionEnd);
      var result = null;
      try { result = term.complete(head); } catch (e) { result = null; }
      result = result || {};
      var options = Array.isArray(result.options) ? result.options.filter(function (o) { return o !== null && o !== undefined; }).map(String) : [];
      var next = typeof result.replace === 'string' ? applyReplace(head, result.replace) : head;
      if (next !== head) {
        setValue(next + tail, next.length);
        state.lastTab = options.length > 1;
        return;
      }
      if (options.length > 1 && state.lastTab) {
        listOptions(options);
        state.lastTab = false;
        return;
      }
      if (options.length !== 1) bell();
      state.lastTab = true;
    }

    function columnsAvailable() {
      if (!state.charWidth) state.charWidth = measure.getBoundingClientRect().width / 10 || 8.4;
      var style = window.getComputedStyle(screen);
      var inner = screen.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return Math.max(20, Math.floor(inner / state.charWidth));
    }

    function listOptions(options) {
      writeLine(concatLine(currentPrompt(), input.value));
      var width = options.reduce(function (max, o) { return Math.max(max, o.length); }, 0) + 2;
      var cols = Math.max(1, Math.floor(columnsAvailable() / width));
      var rows = Math.ceil(options.length / cols);
      for (var r = 0; r < rows; r++) {
        var line = '';
        for (var c = 0; c < cols; c++) {
          var option = options[c * rows + r];
          if (option === undefined) continue;
          line += c === cols - 1 || options[(c + 1) * rows + r] === undefined ? option : (option + new Array(width - option.length + 1).join(' '));
        }
        writeLine(line);
      }
      render();
      scrollToEnd(true);
    }

    /* ---------- paste and programmatic typing */

    function insertText(text) {
      stopTyping();
      text = String(text || '').replace(/\r\n?/g, '\n');
      if (!text) return;
      if (text.indexOf('\n') < 0) { replaceSelection(text); scrollToEnd(true); return; }
      var parts = text.split('\n');
      var first = parts.shift();
      var last = parts.pop();
      var value = input.value;
      var head = value.slice(0, input.selectionStart) + first;
      var tail = value.slice(input.selectionEnd);
      var busy = state.mode === 'running' || state.mode === 'busy';
      input.value = head;
      submit(); // runs (or queues) the first line before the rest
      if (busy) parts.forEach(function (part) { writeLine(part); });
      state.queue = state.queue.concat(parts);
      state.queueTail = (state.queueTail || '') + last + tail;
      drainQueue();
      render();
      scrollToEnd(true);
    }

    function stopTyping() {
      if (!state.typing) return;
      window.cancelAnimationFrame(state.typing.frame);
      var full = state.typing.text;
      state.typing = null;
      setValue(full);
    }

    function typeCommand(text) {
      stopTyping();
      text = String(text || '');
      focusInput();
      if (text.indexOf('\n') >= 0) {
        setValue('');
        insertText(text);
        return;
      }
      if (reducedMotion() || text.length < 2) { setValue(text); scrollToEnd(true); return; }
      var started = null;
      var duration = Math.min(650, 18 * text.length + 120);
      state.typing = { text: text, frame: 0 };
      var step = function (now) {
        if (!state.typing) return;
        if (started === null) started = now;
        var count = Math.min(text.length, Math.ceil(((now - started) / duration) * text.length));
        setValue(text.slice(0, count));
        if (count < text.length) state.typing.frame = window.requestAnimationFrame(step);
        else state.typing = null;
      };
      state.typing.frame = window.requestAnimationFrame(step);
      scrollToEnd(true);
    }

    /* ---------- focus */

    function focusInput() {
      if (state.destroyed || state.mode === 'editing') return;
      try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
      scrollToEnd(true);
    }

    var typingTimer = null;
    function markTyping() {
      root.classList.add('is-typing');
      window.clearTimeout(typingTimer);
      typingTimer = window.setTimeout(function () { root.classList.remove('is-typing'); }, 600);
    }

    function onKeyDown(event) {
      if (event.isComposing || event.keyCode === 229) return;
      var key = event.key;
      var ctrl = event.ctrlKey && !event.metaKey && !event.altKey;

      if (key === 'Escape') {
        state.escape = true;
        showEscHint();
        return;
      }
      if (key === 'Tab') {
        if (state.escape || event.shiftKey) { state.escape = false; hideEscHint(); return; }
        event.preventDefault();
        completeInput();
        return;
      }
      if (key !== 'Shift') { state.escape = false; hideEscHint(); }
      if (key !== 'Tab' && key !== 'Shift') state.lastTab = false;
      if (state.typing && key !== 'Shift' && key !== 'Control' && key !== 'Alt' && key !== 'Meta') stopTyping();
      markTyping();

      if (key === 'Enter') {
        event.preventDefault();
        submit();
        return;
      }
      if (key === 'ArrowUp' && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        historyPrev();
        return;
      }
      if (key === 'ArrowDown' && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        historyNext();
        return;
      }
      if (ctrl) {
        var k = key.length === 1 ? key.toLowerCase() : key;
        if (k === 'c') {
          if (event.shiftKey || input.selectionStart !== input.selectionEnd) return; // copy
          event.preventDefault();
          interrupt();
          return;
        }
        var actions = {
          l: function () { clearScreen(); render(); },
          a: function () { setCaret(0); },
          e: function () { setCaret(input.value.length); },
          b: function () { setCaret(Math.max(0, input.selectionStart - 1)); },
          f: function () { setCaret(Math.min(input.value.length, input.selectionEnd + 1)); },
          u: killBefore,
          k: killAfter,
          w: killWord,
          y: function () { replaceSelection(state.kill); },
          d: ctrlD,
          h: function () {
            var at = input.selectionStart;
            if (at > 0) { input.setRangeText('', at - 1, at, 'start'); render(); }
          },
        };
        if (actions[k]) {
          event.preventDefault();
          actions[k]();
          return;
        }
      }
      if (event.metaKey && !event.ctrlKey && (key === 'k' || key === 'K')) {
        event.preventDefault();
        clearScreen();
        render();
        return;
      }
      scrollToEnd(true);
      renderSoon();
    }

    var escTimer = null;
    function showEscHint() {
      escHint.hidden = false;
      window.clearTimeout(escTimer);
      escTimer = window.setTimeout(hideEscHint, 2600);
    }

    function hideEscHint() {
      window.clearTimeout(escTimer);
      escHint.hidden = true;
    }

    function onInput() {
      if (input.value.indexOf('\n') >= 0) {
        // Some mobile keyboards insert a newline instead of sending an Enter key event.
        var value = input.value;
        input.value = '';
        insertText(value);
        return;
      }
      render();
    }

    function onPaste(event) {
      var data = event.clipboardData || window.clipboardData;
      if (!data) return;
      event.preventDefault();
      insertText(data.getData('text/plain') || data.getData('Text') || '');
    }

    function onScreenClick() {
      var selection = window.getSelection ? window.getSelection() : null;
      if (selection && !selection.isCollapsed && root.contains(selection.anchorNode)) return;
      focusInput();
    }

    function onScreenKeyDown(event) {
      if (event.target === input) return;
      var key = event.key;
      if ((event.ctrlKey || event.metaKey) && (key === 'c' || key === 'C' || key === 'a' || key === 'A')) return; // copy, select all
      if (key === 'Tab' || key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'Escape') return;
      focusInput();
      if (key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown' || event.ctrlKey) onKeyDown(event);
    }

    function onDocSelection() {
      if (document.activeElement === input) renderSoon();
    }

    input.addEventListener('keydown', onKeyDown);
    input.addEventListener('input', onInput);
    input.addEventListener('paste', onPaste);
    input.addEventListener('select', render);
    input.addEventListener('keyup', renderSoon);
    input.addEventListener('focus', function () { root.classList.add('has-focus'); render(); emit('focus'); });
    input.addEventListener('blur', function () { root.classList.remove('has-focus'); hideEscHint(); });
    screen.addEventListener('click', onScreenClick);
    screen.addEventListener('keydown', onScreenKeyDown);
    screen.addEventListener('scroll', function () {
      state.stick = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 40;
    }, { passive: true });
    document.addEventListener('selectionchange', onDocSelection);
    window.addEventListener('resize', function () { state.charWidth = 0; });

    if (typeof term.on === 'function') {
      try {
        var off = term.on('prompt', function () {
          refreshPrompt();
          render();
        });
        if (typeof off === 'function') state.offPrompt = off;
        if (options.exitHint) {
          // `exit` in the top-level shell: a real terminal window would close; this one stays.
          var offExit = term.on('exit', function () { writeLine([{ t: options.exitHint, c: 'gray' }]); });
          var offPromptOnly = state.offPrompt;
          state.offPrompt = function () {
            if (offPromptOnly) offPromptOnly();
            if (typeof offExit === 'function') offExit();
          };
        }
      } catch (e) { /* optional */ }
    }

    refreshPrompt();
    render();

    /* ---------- public API */

    function setBusy(busy) {
      if (busy) {
        if (state.mode === 'idle') state.mode = 'busy';
      } else if (state.mode === 'busy') {
        state.mode = 'idle';
        refreshPrompt();
      }
      render();
      if (!busy) drainQueue();
    }

    function destroy() {
      if (state.destroyed) return;
      stopTyping();
      state.destroyed = true;
      if (state.read) state.read.resolve('');
      if (state.mode === 'running') callInterrupt();
      if (state.offPrompt) state.offPrompt();
      document.removeEventListener('selectionchange', onDocSelection);
      if (root.parentNode) root.parentNode.removeChild(root);
    }

    return {
      el: root,
      term: term,
      focus: focusInput,
      write: writeLine,
      clear: clearScreen,
      setBusy: setBusy,
      paste: insertText,
      type: typeCommand,
      run: function (command) { setValue(command); submit(); },
      isBusy: function () { return state.mode !== 'idle'; },
      mode: function () { return state.mode; },
      history: function () { return state.history.slice(); },
      on: on,
      scrollToEnd: function () { scrollToEnd(true); },
      destroy: destroy,
    };
  }

  ui.terminal = {
    create: createTerminal,
    lineText: lineText,
    lineNode: lineNode,
    appendSegments: appendSegments,
  };
})();
