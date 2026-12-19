/*
 * ui/editor.js: the nano-style editor behind io.edit() (docs/engine.md §5.2, §7).
 *
 *   KubeSim.ui.editor.open({ host, path, content, title, editor, file }) -> Promise<string | null>
 *
 * Resolves with the saved text, or null when the learner leaves without saving anything.
 * The nano/vi commands pass `editor` (the program), `title` (its banner, e.g. "GNU nano 7.2")
 * and `file` (the name as typed); kubectl edit passes only `title` (the object, e.g.
 * "deployment.apps/web") and `path`.
 * Keys: ^O write out (asks for the file name, Enter confirms), ^S save, ^X exit (asks
 * "Save modified buffer?" when there are changes), ^K cut line, ^U paste, ^C location.
 * Opened as vi/vim, Escape then : reads an ex command (:w, :q, :q!, :wq, :x).
 * Save and Cancel buttons cover mouse and touch users. Tab inserts two spaces (YAML-friendly);
 * press Escape then Tab to move focus out of the text area.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var ui = KS.ui = KS.ui || {};

  var VERSION = 'GNU nano 7.2'; // the workstation's nano (builtins.js)
  var counter = 0;

  function make(tag, cls, attrs, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (attrs) Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function countLines(text) {
    if (!text) return 0;
    var n = text.split('\n').length;
    return text.charAt(text.length - 1) === '\n' ? n - 1 : n;
  }

  function keyHint(key, label) {
    var item = make('li', 'nano-key');
    item.appendChild(make('kbd', null, null, key));
    item.appendChild(document.createTextNode(' ' + label));
    return item;
  }

  function open(opts) {
    opts = opts || {};
    var host = opts.host || document.body;
    var id = 'nano-' + (++counter);
    var path = opts.path || '';
    var program = opts.editor || '';
    var vi = program === 'vi' || program === 'vim';
    // An editor command's title is the program banner; kubectl edit's title names the object.
    var banner = program && opts.title ? opts.title : VERSION;
    var name = program
      ? (opts.file || (path ? path.split('/').pop() : '') || 'New Buffer')
      : (opts.title || path || 'New Buffer');
    var original = opts.content === undefined || opts.content === null ? '' : String(opts.content);
    var saved = null;          // text from the last write in this session
    var savedText = original;  // what "unmodified" means
    var cutBuffer = '';
    var lastWasCut = false;
    var escape = false;
    var mode = 'edit';         // edit | save-ask | write
    var afterWrite = null;     // 'stay' | 'exit'
    var previousFocus = document.activeElement;

    return new Promise(function (resolve) {
      var root = make('div', 'nano', { role: 'dialog', 'aria-label': 'Editing ' + name + ' in nano', id: id });
      var bar = make('div', 'nano-bar');
      bar.appendChild(make('span', 'nano-version', null, banner));
      bar.appendChild(make('span', 'nano-file', null, name));
      var modifiedEl = make('span', 'nano-modified', null, 'Modified');
      modifiedEl.hidden = true;
      bar.appendChild(modifiedEl);

      var area = make('textarea', 'nano-text', {
        'aria-label': 'Contents of ' + name, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
        autocorrect: 'off', wrap: 'off', 'data-gramm': 'false', 'aria-describedby': id + '-help',
      });
      area.value = original;

      var status = make('div', 'nano-status', { role: 'status', 'aria-live': 'polite' });
      var promptBar = make('div', 'nano-prompt');
      promptBar.hidden = true;

      var keys = make('ul', 'nano-keys', { 'aria-label': 'Keyboard shortcuts' });
      [['^O', 'Write Out'], ['^S', 'Save'], ['^X', 'Exit'], ['^K', 'Cut'], ['^U', 'Paste'], ['^C', 'Location']].forEach(function (pair) {
        keys.appendChild(keyHint(pair[0], pair[1]));
      });
      var saveBtn = make('button', 'nano-btn nano-btn-primary', { type: 'button' }, 'Save and exit');
      var cancelBtn = make('button', 'nano-btn', { type: 'button' }, 'Cancel');
      var actions = make('div', 'nano-actions');
      actions.appendChild(cancelBtn);
      actions.appendChild(saveBtn);
      var foot = make('div', 'nano-foot');
      foot.appendChild(keys);
      foot.appendChild(actions);
      var help = make('p', 'sr-only', { id: id + '-help' },
        'nano editor. Control S saves, Control X exits, Control O writes out.' +
        (vi ? ' Escape then colon w q also saves and quits, and colon q exclamation mark quits without saving.' : '') +
        ' Tab inserts two spaces; press Escape then Tab to reach the Save and Cancel buttons.');

      root.appendChild(bar);
      root.appendChild(area);
      root.appendChild(status);
      root.appendChild(promptBar);
      root.appendChild(foot);
      root.appendChild(help);
      host.appendChild(root);

      setStatus((original ? '[ Read ' + countLines(original) + ' line' + (countLines(original) === 1 ? '' : 's') + ' ]' : '[ New File ]') +
        (vi ? '  Esc then :wq saves and quits, :q! quits without saving' : ''));
      area.setSelectionRange(0, 0);
      area.focus({ preventScroll: true });
      area.scrollTop = 0;

      /* ---------- helpers */

      function modified() {
        return area.value !== savedText;
      }

      function refreshModified() {
        modifiedEl.hidden = !modified();
      }

      function setStatus(text) {
        status.textContent = text || '';
        status.classList.toggle('has-text', !!text);
      }

      function finalText() {
        var text = area.value;
        if (text && text.charAt(text.length - 1) !== '\n') text += '\n'; // nano ends files with a newline
        return text;
      }

      function write() {
        var text = finalText();
        saved = text;
        savedText = area.value;
        refreshModified();
        var n = countLines(text);
        setStatus('[ Wrote ' + n + ' line' + (n === 1 ? '' : 's') + ' ]');
      }

      function close(result) {
        document.removeEventListener('keydown', onDocKey, true);
        if (root.parentNode) root.parentNode.removeChild(root);
        if (previousFocus && previousFocus.focus && document.contains(previousFocus)) {
          try { previousFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
        }
        resolve(result);
      }

      function insert(text) {
        area.focus({ preventScroll: true });
        var done = false;
        try { done = document.execCommand && document.execCommand('insertText', false, text); } catch (e) { done = false; }
        if (!done) area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end');
        refreshModified();
      }

      function lineBounds() {
        var value = area.value;
        var at = area.selectionStart;
        var start = value.lastIndexOf('\n', at - 1) + 1;
        var end = value.indexOf('\n', at);
        return { start: start, end: end === -1 ? value.length : end + 1 };
      }

      function cutLine() {
        var b = lineBounds();
        if (b.start === b.end) return;
        var text = area.value.slice(b.start, b.end);
        cutBuffer = lastWasCut ? cutBuffer + text : text;
        area.setRangeText('', b.start, b.end, 'start');
        lastWasCut = true;
        refreshModified();
        setStatus('');
      }

      function uncut() {
        if (!cutBuffer) { setStatus('[ Cutbuffer is empty ]'); return; }
        var b = lineBounds();
        area.setSelectionRange(b.start, b.start);
        insert(cutBuffer);
        setStatus('');
      }

      function location() {
        var value = area.value;
        var at = area.selectionStart;
        var lines = value.split('\n');
        var line = value.slice(0, at).split('\n').length;
        var col = at - (value.lastIndexOf('\n', at - 1) + 1) + 1;
        var lineLen = (lines[line - 1] || '').length + 1;
        var pct = function (a, b) { return Math.round((a / Math.max(1, b)) * 100) + '%'; };
        setStatus('[ line ' + line + '/' + lines.length + ' (' + pct(line, lines.length) + '), col ' + col + '/' + lineLen +
          ' (' + pct(col, lineLen) + '), char ' + (at + 1) + '/' + (value.length + 1) + ' (' + pct(at + 1, value.length + 1) + ') ]');
      }

      /* ---------- prompts */

      function hidePrompt() {
        promptBar.hidden = true;
        promptBar.textContent = '';
        mode = 'edit';
        area.focus({ preventScroll: true });
      }

      function promptButton(label, key, fn) {
        var button = make('button', 'nano-btn', { type: 'button' });
        button.appendChild(make('kbd', null, null, key));
        button.appendChild(document.createTextNode(' ' + label));
        button.addEventListener('click', fn);
        return button;
      }

      function askSave() {
        mode = 'save-ask';
        promptBar.textContent = '';
        promptBar.hidden = false;
        var text = make('span', 'nano-prompt-text', null, 'Save modified buffer?');
        var yes = promptButton('Yes', 'Y', function () { askWrite('exit'); });
        var no = promptButton('No', 'N', function () { close(saved); });
        var cancel = promptButton('Cancel', '^C', function () { setStatus('[ Cancelled ]'); hidePrompt(); });
        promptBar.appendChild(text);
        promptBar.appendChild(yes);
        promptBar.appendChild(no);
        promptBar.appendChild(cancel);
        yes.focus({ preventScroll: true });
      }

      function askWrite(then) {
        mode = 'write';
        afterWrite = then;
        promptBar.textContent = '';
        promptBar.hidden = false;
        var form = make('form', 'nano-write');
        var label = make('label', 'nano-prompt-text', { for: id + '-name' }, 'File Name to Write:');
        var field = make('input', 'nano-name', { id: id + '-name', type: 'text', readonly: 'readonly', value: opts.file || path || name });
        var ok = make('button', 'nano-btn', { type: 'submit' }, 'Write');
        var cancel = promptButton('Cancel', '^C', function () { setStatus('[ Cancelled ]'); hidePrompt(); });
        form.appendChild(label);
        form.appendChild(field);
        form.appendChild(ok);
        form.appendChild(cancel);
        form.addEventListener('submit', function (event) {
          event.preventDefault();
          write();
          if (afterWrite === 'exit') { close(saved); return; }
          hidePrompt();
        });
        promptBar.appendChild(form);
        field.focus({ preventScroll: true });
      }

      // vi/vim: Escape then ":" reads an ex command, as in vim's command line.
      function askEx() {
        mode = 'write';
        afterWrite = null;
        promptBar.textContent = '';
        promptBar.hidden = false;
        var form = make('form', 'nano-write');
        var label = make('label', 'nano-prompt-text', { for: id + '-ex' }, ':');
        var field = make('input', 'nano-name', {
          id: id + '-ex', type: 'text', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false',
          'aria-label': 'Editor command, such as wq to save and quit',
        });
        var cancel = promptButton('Cancel', '^C', function () { setStatus(''); hidePrompt(); });
        form.appendChild(label);
        form.appendChild(field);
        form.appendChild(cancel);
        form.addEventListener('submit', function (event) {
          event.preventDefault();
          var cmd = field.value.trim();
          if (cmd === 'w') { write(); hidePrompt(); return; }
          if (cmd === 'wq' || cmd === 'wq!' || cmd === 'x' || cmd === 'x!') { write(); close(saved); return; }
          if (cmd === 'q!') { close(saved); return; }
          if (cmd === 'q') {
            if (!modified()) { close(saved); return; }
            hidePrompt();
            setStatus('E37: No write since last change (add ! to override)');
            return;
          }
          hidePrompt();
          setStatus(cmd ? 'E492: Not an editor command: ' + cmd : '');
        });
        promptBar.appendChild(form);
        field.focus({ preventScroll: true });
      }

      function exitRequest() {
        if (modified()) askSave();
        else close(saved);
      }

      /* ---------- keys */

      function onDocKey(event) {
        if (!root.contains(event.target)) return;
        var key = event.key;
        var ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
        var k = key && key.length === 1 ? key.toLowerCase() : key;
        if (event.metaKey && !event.ctrlKey && k === 's' && mode === 'edit') { event.preventDefault(); write(); return; }

        if (mode === 'save-ask') {
          if (k === 'y') { event.preventDefault(); askWrite('exit'); return; }
          if (k === 'n') { event.preventDefault(); close(saved); return; }
          if ((ctrl && k === 'c') || key === 'Escape') { event.preventDefault(); setStatus('[ Cancelled ]'); hidePrompt(); return; }
          return;
        }
        if (mode === 'write') {
          if ((ctrl && k === 'c') || key === 'Escape') { event.preventDefault(); setStatus('[ Cancelled ]'); hidePrompt(); }
          return;
        }

        if (key === 'Escape') { escape = true; return; }
        if (event.target !== area) return;

        if (key === 'Tab' && !ctrl) {
          if (escape || event.shiftKey) { escape = false; return; }
          event.preventDefault();
          insert('  ');
          return;
        }
        if (vi && escape && key === ':' && !ctrl) { event.preventDefault(); escape = false; askEx(); return; }
        if (key !== 'Shift') escape = false;
        if (k !== 'k') lastWasCut = false;

        if (key === 'Enter' && !ctrl && !event.shiftKey) {
          event.preventDefault();
          var value = area.value;
          var at = area.selectionStart;
          var lineStart = value.lastIndexOf('\n', at - 1) + 1;
          var indent = /^[ \t]*/.exec(value.slice(lineStart, at))[0];
          insert('\n' + indent);
          return;
        }
        if (!ctrl) return;
        var actions = {
          o: function () { askWrite('stay'); },
          s: write,
          x: exitRequest,
          k: cutLine,
          u: uncut,
          c: location,
        };
        if (actions[k]) {
          if (k === 'c' && area.selectionStart !== area.selectionEnd) return; // with a selection, Ctrl+C copies
          event.preventDefault();
          actions[k]();
        }
      }

      area.addEventListener('input', function () {
        lastWasCut = false;
        refreshModified();
        if (status.textContent) setStatus('');
      });
      saveBtn.addEventListener('click', function () { write(); close(saved); });
      cancelBtn.addEventListener('click', function () { close(saved); });
      document.addEventListener('keydown', onDocKey, true);
    });
  }

  ui.editor = { open: open };
})();
