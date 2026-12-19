/* shell.js: owner shell. The KubeSim shell language (lexer, parser, word expansion, executor),
 * output sinks and the in-memory filesystem. Worlds and terminals live in session.js,
 * commands in builtins.js. See docs/engine.md §5. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};

  /* ------------------------------------------------------------------ text */

  function segText(s) { return typeof s === 'string' ? s : (s && s.t != null ? String(s.t) : ''); }
  function toText(line) {
    if (line == null) return '';
    if (typeof line === 'string') return line;
    if (Array.isArray(line)) return line.map(segText).join('');
    if (typeof line === 'object' && line.t != null) return String(line.t);
    return String(line);
  }
  function seg(t, c) { return c ? { t: String(t), c: c } : { t: String(t) }; }
  function splitLines(text) {
    var s = String(text == null ? '' : text);
    if (s.endsWith('\n')) s = s.slice(0, -1);
    return s.split('\n');
  }
  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'); }
  function byteLength(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c < 0xdc00) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  /* ------------------------------------------------------------------ paths */

  function normalizePath(p) {
    var parts = [];
    String(p).split('/').forEach(function (x) {
      if (!x || x === '.') return;
      if (x === '..') parts.pop(); else parts.push(x);
    });
    return '/' + parts.join('/');
  }
  function expandHome(p, home) {
    p = String(p);
    if (home && (p === '~' || p.startsWith('~/'))) return home + p.slice(1);
    return p;
  }
  function resolvePath(cwd, p, home) {
    p = expandHome(p, home);
    return normalizePath(p.startsWith('/') ? p : (cwd || '/') + '/' + p);
  }
  function dirname(p) {
    var n = normalizePath(p), i = n.lastIndexOf('/');
    return i <= 0 ? '/' : n.slice(0, i);
  }
  function basename(p) {
    var s = String(p).replace(/\/+$/, '');
    if (!s) return '/';
    var i = s.lastIndexOf('/');
    return i < 0 ? s : s.slice(i + 1);
  }
  function displayPath(p, home) {
    if (home && home !== '/' && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length);
    return p;
  }

  /* ------------------------------------------------------------------ utf-8 and base64 */

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.codePointAt(i);
      if (c > 0xffff) i++;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }
  function utf8Decode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length;) {
      var b = bytes[i], need, cp;
      if (b < 0x80) { s += String.fromCharCode(b); i++; continue; }
      if (b >= 0xc2 && b < 0xe0) { need = 1; cp = b & 0x1f; }
      else if (b >= 0xe0 && b < 0xf0) { need = 2; cp = b & 0x0f; }
      else if (b >= 0xf0 && b < 0xf5) { need = 3; cp = b & 0x07; }
      else { s += '\ufffd'; i++; continue; }
      var j = 1;
      for (; j <= need; j++) {
        var cb = bytes[i + j];
        if (cb === undefined || (cb & 0xc0) !== 0x80) break;
        cp = (cp << 6) | (cb & 0x3f);
      }
      if (j <= need) { s += '\ufffd'; i++; continue; }
      s += String.fromCodePoint(cp);
      i += need + 1;
    }
    return s;
  }
  function b64encode(str) {
    var bytes = utf8Bytes(String(str)), out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      var n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] +
        (b === undefined ? '=' : B64[(n >> 6) & 63]) + (c === undefined ? '=' : B64[n & 63]);
    }
    return out;
  }
  /* Returns { text, ok }: ok false when the input has invalid characters (text = what decoded). */
  function b64decode(input) {
    var s = String(input).replace(/\s+/g, ''), bad = false;
    var pad = s.indexOf('=');
    if (pad >= 0) { if (!/^=*$/.test(s.slice(pad))) bad = true; s = s.slice(0, pad); }
    var clean = '';
    for (var k = 0; k < s.length; k++) {
      if (B64.indexOf(s[k]) < 0) { bad = true; break; }
      clean += s[k];
    }
    if (clean.length % 4 === 1) { bad = true; clean = clean.slice(0, -1); }
    var bytes = [];
    for (var i = 0; i < clean.length; i += 4) {
      var chunk = Math.min(4, clean.length - i), n = 0;
      for (var j = 0; j < 4; j++) n = (n << 6) | (j < chunk ? B64.indexOf(clean[i + j]) : 0);
      bytes.push((n >> 16) & 255);
      if (chunk > 2) bytes.push((n >> 8) & 255);
      if (chunk > 3) bytes.push(n & 255);
    }
    return { text: utf8Decode(bytes), ok: !bad };
  }

  /* ------------------------------------------------------------------ errno */

  var ERRNO = {
    ENOENT: 'No such file or directory', ENOTDIR: 'Not a directory', EISDIR: 'Is a directory',
    EEXIST: 'File exists', ENOTEMPTY: 'Directory not empty', EACCES: 'Permission denied',
    EROFS: 'Read-only file system', EINVAL: 'Invalid argument', EPERM: 'Operation not permitted',
    EBUSY: 'Device or resource busy', ENOSPC: 'No space left on device', EIO: 'Input/output error',
  };
  function fsErr(code) { return { ok: false, code: code, message: ERRNO[code] || String(code) }; }
  function errCodeFromMessage(msg) {
    var m = String(msg || '');
    for (var k in ERRNO) if (m.indexOf(ERRNO[k]) >= 0) return k;
    if (/read-?only/i.test(m)) return 'EROFS';
    if (/permission|denied|forbidden/i.test(m)) return 'EACCES';
    if (/is a directory/i.test(m)) return 'EISDIR';
    if (/not a directory/i.test(m)) return 'ENOTDIR';
    if (/not empty/i.test(m)) return 'ENOTEMPTY';
    if (/exist/i.test(m)) return 'EEXIST';
    if (/not found|no such/i.test(m)) return 'ENOENT';
    return 'EIO';
  }

  /* ------------------------------------------------------------------ host filesystem */

  function canAccess(node, user, bit) {
    if (!user || user.uid === 0 || user.bypass) return true;
    var m = node.mode;
    if (node.uid === user.uid) return !!((m >> 6) & bit);
    if (node.gid === user.gid || (user.groups || []).indexOf(node.gid) >= 0) return !!((m >> 3) & bit);
    return !!(m & bit);
  }
  function ownerOf(user) { return user && !user.bypass ? user : (user && user.bypass ? user : { uid: 0, gid: 0 }); }

  function FS(opts) {
    opts = opts || {};
    this.now = opts.now || function () { return 0; };
    this.onChange = opts.onChange || null;
    this.users = opts.users || { 0: 'root', 1000: 'student' };
    this.groups = opts.groups || { 0: 'root', 1000: 'student' };
    this.root = this._dir(0, 0, 0o755);
  }
  FS.prototype._dir = function (uid, gid, mode) {
    return { type: 'dir', entries: Object.create(null), mode: mode, uid: uid, gid: gid, mtime: this.now() };
  };
  FS.prototype._visible = function (node) { return !(node.dyn && node.dyn.exists && !node.dyn.exists()); };
  FS.prototype._lookup = function (path) {
    var parts = normalizePath(path).split('/').filter(Boolean), node = this.root;
    for (var i = 0; i < parts.length; i++) {
      if (node.type !== 'dir') return { error: 'ENOTDIR' };
      node = node.entries[parts[i]];
      if (!node || !this._visible(node)) return { error: 'ENOENT' };
    }
    return { node: node };
  };
  FS.prototype._parent = function (path) {
    var abs = normalizePath(path);
    if (abs === '/') return { error: 'EBUSY', abs: abs };
    var r = this._lookup(dirname(abs));
    if (r.error) return r;
    if (r.node.type !== 'dir') return { error: 'ENOTDIR' };
    return { dir: r.node, name: basename(abs), abs: abs };
  };
  FS.prototype._data = function (n) { return n.dyn ? String(n.dyn.get() == null ? '' : n.dyn.get()) : n.data; };
  FS.prototype._changed = function (op, path) { if (this.onChange) this.onChange({ op: op, path: path }); };
  FS.prototype._info = function (n) {
    var subdirs = 0;
    if (n.type === 'dir') for (var k in n.entries) if (n.entries[k].type === 'dir') subdirs++;
    return {
      type: n.type, size: n.type === 'dir' ? 4096 : byteLength(this._data(n)), mode: n.mode,
      uid: n.uid, gid: n.gid, owner: this.users[n.uid] || String(n.uid), group: this.groups[n.gid] || String(n.gid),
      mtime: n.mtime, nlink: n.type === 'dir' ? 2 + subdirs : 1, binary: n.binary || null,
    };
  };
  FS.prototype.stat = function (path) {
    var r = this._lookup(path);
    return r.error ? null : this._info(r.node);
  };
  FS.prototype.readFile = function (path, user) {
    var r = this._lookup(path);
    if (r.error) return fsErr(r.error);
    if (r.node.type === 'dir') return fsErr('EISDIR');
    if (!canAccess(r.node, user, 4)) return fsErr('EACCES');
    return { ok: true, data: this._data(r.node) };
  };
  FS.prototype.writeFile = function (path, data, opts) {
    opts = opts || {};
    var p = this._parent(path);
    if (p.error) return fsErr(p.error === 'EBUSY' ? 'EISDIR' : p.error);
    var node = p.dir.entries[p.name];
    data = data == null ? '' : String(data);
    if (node && this._visible(node)) {
      if (node.type === 'dir') return fsErr('EISDIR');
      if (!canAccess(node, opts.user, 2)) return fsErr('EACCES');
      var next = opts.append ? this._data(node) + data : data;
      if (node.dyn) {
        var err = node.dyn.set ? node.dyn.set(next) : 'EACCES';
        if (err) return fsErr(typeof err === 'string' && ERRNO[err] ? err : 'EIO');
      } else node.data = next;
      if (opts.binary !== undefined) node.binary = opts.binary;
      node.mtime = this.now();
    } else {
      if (!canAccess(p.dir, opts.user, 2)) return fsErr('EACCES');
      if (node && node.dyn) {
        var e2 = node.dyn.set ? node.dyn.set(data) : 'EACCES';
        if (e2) return fsErr('EIO');
      } else {
        var u = ownerOf(opts.user);
        p.dir.entries[p.name] = {
          type: 'file', data: data, mode: opts.mode != null ? opts.mode : (u.uid === 0 ? 0o644 : 0o664),
          uid: u.uid, gid: u.gid, mtime: this.now(), binary: opts.binary || null,
        };
      }
      p.dir.mtime = this.now();
    }
    this._changed('write', p.abs);
    return { ok: true };
  };
  FS.prototype.makeDir = function (path, opts) {
    opts = opts || {};
    var u = ownerOf(opts.user), mode = opts.mode != null ? opts.mode : (u.uid === 0 ? 0o755 : 0o775);
    var abs = normalizePath(path);
    if (opts.parents) {
      var parts = abs.split('/').filter(Boolean), cur = this.root, sofar = '';
      for (var i = 0; i < parts.length; i++) {
        sofar += '/' + parts[i];
        var nx = cur.entries[parts[i]];
        if (!nx || !this._visible(nx)) {
          if (!canAccess(cur, opts.user, 2)) return fsErr('EACCES');
          nx = cur.entries[parts[i]] = this._dir(u.uid, u.gid, mode);
          cur.mtime = this.now();
          this._changed('mkdir', sofar);
        } else if (nx.type !== 'dir') return fsErr(i === parts.length - 1 ? 'EEXIST' : 'ENOTDIR');
        cur = nx;
      }
      return { ok: true };
    }
    var p = this._parent(abs);
    if (p.error) return fsErr(p.error === 'EBUSY' ? 'EEXIST' : p.error);
    if (p.dir.entries[p.name] && this._visible(p.dir.entries[p.name])) return fsErr('EEXIST');
    if (!canAccess(p.dir, opts.user, 2)) return fsErr('EACCES');
    p.dir.entries[p.name] = this._dir(u.uid, u.gid, mode);
    p.dir.mtime = this.now();
    this._changed('mkdir', abs);
    return { ok: true };
  };
  FS.prototype.readdir = function (path, user) {
    var r = this._lookup(path);
    if (r.error) return fsErr(r.error);
    if (r.node.type !== 'dir') return fsErr('ENOTDIR');
    if (!canAccess(r.node, user, 4)) return fsErr('EACCES');
    var self = this, names = Object.keys(r.node.entries).filter(function (k) { return self._visible(r.node.entries[k]); });
    return { ok: true, entries: names.sort() };
  };
  FS.prototype.rm = function (path, opts) {
    opts = opts || {};
    var p = this._parent(path);
    if (p.error) return fsErr(p.error);
    var node = p.dir.entries[p.name];
    if (!node || !this._visible(node)) return fsErr('ENOENT');
    if (node.type === 'dir') {
      if (!opts.recursive && !opts.dir) return fsErr('EISDIR');
      if (!opts.recursive && Object.keys(node.entries).length) return fsErr('ENOTEMPTY');
    } else if (opts.dir) return fsErr('ENOTDIR');
    if (!canAccess(p.dir, opts.user, 2)) return fsErr('EACCES');
    if (node.dyn && node.dyn.remove) node.dyn.remove();
    else delete p.dir.entries[p.name];
    p.dir.mtime = this.now();
    this._changed('remove', p.abs);
    return { ok: true };
  };
  FS.prototype.rename = function (from, to, opts) {
    opts = opts || {};
    var a = this._parent(from), b = this._parent(to);
    if (a.error) return fsErr(a.error === 'EBUSY' ? 'EBUSY' : a.error);
    var node = a.dir.entries[a.name];
    if (!node || !this._visible(node)) return fsErr('ENOENT');
    if (b.error) return fsErr(b.error === 'EBUSY' ? 'EBUSY' : b.error);
    if (a.abs === b.abs) return { ok: true };
    var existing = b.dir.entries[b.name];
    if (existing && existing.type === 'dir') {
      if (node.type !== 'dir') return fsErr('EISDIR');
      if (Object.keys(existing.entries).length) return fsErr('ENOTEMPTY');
    }
    if (existing && existing.type !== 'dir' && node.type === 'dir') return fsErr('ENOTDIR');
    if (node.type === 'dir' && (b.abs + '/').startsWith(a.abs + '/')) return fsErr('EINVAL');
    if (!canAccess(a.dir, opts.user, 2) || !canAccess(b.dir, opts.user, 2)) return fsErr('EACCES');
    if (node.dyn) {
      var w = this.writeFile(b.abs, this._data(node), opts);
      if (!w.ok) return w;
      return this.rm(a.abs, opts);
    }
    delete a.dir.entries[a.name];
    b.dir.entries[b.name] = node;
    node.mtime = this.now();
    this._changed('rename', b.abs);
    return { ok: true };
  };
  FS.prototype.chmod = function (path, mode, opts) {
    var r = this._lookup(path);
    if (r.error) return fsErr(r.error);
    var u = opts && opts.user;
    if (u && u.uid !== 0 && !u.bypass && r.node.uid !== u.uid) return fsErr('EPERM');
    r.node.mode = mode;
    return { ok: true };
  };
  FS.prototype.chown = function (path, uid, gid) {
    var r = this._lookup(path);
    if (r.error) return fsErr(r.error);
    if (uid != null) r.node.uid = uid;
    if (gid != null) r.node.gid = gid;
    return { ok: true };
  };
  FS.prototype.touch = function (path) {
    var r = this._lookup(path);
    if (r.error) return fsErr(r.error);
    r.node.mtime = this.now();
    return { ok: true };
  };
  /* Seeding helpers (no permission checks): owner = { uid, gid }, mode optional. */
  function seedOwner(meta) { return { uid: meta.uid || 0, gid: meta.gid != null ? meta.gid : (meta.uid || 0), bypass: true }; }
  FS.prototype.seed = function (path, content, meta) {
    meta = meta || {};
    var owner = seedOwner(meta);
    this.makeDir(dirname(path), { parents: true, user: owner, mode: meta.dirMode });
    return this.writeFile(path, content, { user: owner, mode: meta.mode });
  };
  FS.prototype.seedDir = function (path, meta) {
    meta = meta || {};
    var owner = seedOwner(meta);
    var r = this.makeDir(path, { parents: true, user: owner, mode: meta.mode });
    if (meta.mode != null) this.chmod(path, meta.mode);
    return r;
  };
  /* A file whose content is computed: dyn = { get(), set(text) -> errCode|null, exists?(), remove?() } */
  FS.prototype.defineFile = function (path, dyn, meta) {
    meta = meta || {};
    var owner = seedOwner(meta);
    this.makeDir(dirname(path), { parents: true, user: owner });
    var p = this._parent(path);
    if (p.error) return fsErr(p.error);
    p.dir.entries[p.name] = { type: 'file', dyn: dyn, data: '', mode: meta.mode || 0o600, uid: owner.uid, gid: owner.gid, mtime: this.now() };
  };

  /* ------------------------------------------------------------------ adapter for container / node filesystems */

  function normStat(st, users) {
    var type = st.type;
    if (type === 'directory' || st.isDir === true || st.directory === true ||
        (typeof st.isDirectory === 'function' ? st.isDirectory() : st.isDirectory === true)) type = 'dir';
    if (type !== 'dir') type = type === 'symlink' || type === 'link' ? 'link' : 'file';
    var mode = st.mode;
    if (typeof mode === 'string') mode = /^[0-7]+$/.test(mode) ? parseInt(mode, 8) : parseModeString(mode);
    if (typeof mode !== 'number') mode = type === 'dir' ? 0o755 : 0o644;
    mode &= 0o7777;
    var uid = st.uid != null ? st.uid : 0, gid = st.gid != null ? st.gid : uid;
    return {
      type: type, size: st.size != null ? st.size : (type === 'dir' ? 4096 : (typeof st.data === 'string' ? byteLength(st.data) : 0)),
      mode: mode, uid: uid, gid: gid, owner: st.owner || st.user || (users && users[uid]) || (uid === 0 ? 'root' : String(uid)),
      group: st.group || (users && users[gid]) || (gid === 0 ? 'root' : String(gid)), mtime: st.mtime != null ? st.mtime : 0,
      nlink: st.nlink || (type === 'dir' ? 2 : 1), readOnly: !!st.readOnly, binary: st.binary || null,
    };
  }
  function parseModeString(s) {
    var m = String(s).replace(/^[-dlcbps]/, ''), n = 0;
    if (m.length < 9) return null;
    for (var i = 0; i < 9; i++) if (m[i] !== '-') n |= 1 << (8 - i);
    return n;
  }
  function errorOf(v) {
    if (v == null || v === true || v === undefined) return null;
    if (v === false) return 'EACCES';
    if (typeof v === 'string') return v ? errCodeFromMessage(v) : null;
    if (typeof v === 'object' && (v.ok === false || v.error)) {
      return errCodeFromMessage(v.error || v.message || (v.status && v.status.message) || 'EIO');
    }
    return null;
  }

  /* opts: { fallback(path) -> string|null, fallbackDirs: { dir: [names] }, onRead(path), onWrite(path),
   *         canWrite(path) -> errCode|null, users } */
  function RawFs(raw, opts) {
    this.raw = raw || {};
    this.opts = opts || {};
  }
  RawFs.prototype._call = function (name, args) {
    var fn = this.raw[name];
    if (typeof fn !== 'function') return { missing: true };
    try { return { value: fn.apply(this.raw, args) }; } catch (e) { return { error: errCodeFromMessage(e && e.message) }; }
  };
  RawFs.prototype._fallback = function (abs) {
    return this.opts.fallback ? this.opts.fallback(abs) : null;
  };
  RawFs.prototype._fallbackNames = function (abs) {
    var d = this.opts.fallbackDirs;
    return d && d[abs] ? d[abs].slice() : null;
  };
  RawFs.prototype.stat = function (path) {
    var abs = normalizePath(path);
    var r = this._call('stat', [abs]);
    if (r.value && typeof r.value === 'object' && r.value.ok !== false && !r.value.error) return normStat(r.value, this.opts.users);
    if (abs === '/') return normStat({ type: 'dir' });
    if (this._fallbackNames(abs)) return normStat({ type: 'dir' });
    var fb = this._fallback(abs);
    if (fb != null) return normStat({ type: 'file', size: byteLength(fb) });
    if (r.missing) {
      var l = this._call('list', [abs]);
      if (Array.isArray(l.value)) return normStat({ type: 'dir' });
      var rd = this._call('read', [abs]);
      if (typeof rd.value === 'string') return normStat({ type: 'file', size: byteLength(rd.value) });
    }
    return null;
  };
  RawFs.prototype.readFile = function (path) {
    var abs = normalizePath(path), st = this.stat(abs);
    if (st && st.type === 'dir') return fsErr('EISDIR');
    var r = this._call('read', [abs]), v = r.value;
    if (r.error) return fsErr(r.error);
    if (v && typeof v === 'object') {
      var e = errorOf(v);
      if (e) return fsErr(e);
      v = typeof v.data === 'string' ? v.data : typeof v.content === 'string' ? v.content : null;
    }
    if (v == null) {
      var fb = this._fallback(abs);
      if (fb == null) return fsErr('ENOENT');
      v = fb;
    }
    if (this.opts.onRead) this.opts.onRead(abs);
    return { ok: true, data: String(v) };
  };
  RawFs.prototype.writeFile = function (path, data, opts) {
    opts = opts || {};
    var abs = normalizePath(path);
    var st = this.stat(abs);
    if (st && st.type === 'dir') return fsErr('EISDIR');
    var parent = this.stat(dirname(abs));
    if (!parent) return fsErr('ENOENT');
    if (parent.type !== 'dir') return fsErr('ENOTDIR');
    var deny = this.opts.canWrite ? this.opts.canWrite(abs, opts, st) : null;
    if (deny) return fsErr(deny);
    var r = this._call('write', [abs, data == null ? '' : String(data), { append: !!opts.append, binary: opts.binary }]);
    if (r.missing) return fsErr('EROFS');
    var e = r.error || errorOf(r.value);
    if (e) return fsErr(e);
    if (this.opts.onWrite) this.opts.onWrite(abs, opts);
    return { ok: true };
  };
  RawFs.prototype.readdir = function (path) {
    var abs = normalizePath(path), st = this.stat(abs);
    if (st && st.type !== 'dir') return fsErr('ENOTDIR');
    var r = this._call('list', [abs]), v = r.value;
    if (r.error) return fsErr(r.error);
    if (typeof v === 'string') return fsErr(errCodeFromMessage(v));
    if (v && !Array.isArray(v) && typeof v === 'object') {
      var e = errorOf(v);
      if (e) return fsErr(e);
      v = v.entries || v.items || v.names || Object.keys(v);
    }
    var names = Array.isArray(v) ? v.map(function (x) {
      return typeof x === 'string' ? basename(x) : basename((x && (x.name || x.path)) || String(x));
    }) : null;
    var extra = this._fallbackNames(abs);
    if (!names && !extra && !st) return fsErr('ENOENT');
    var all = (names || []).concat(extra || []), seen = {};
    return { ok: true, entries: all.filter(function (n) { if (!n || seen[n]) return false; seen[n] = 1; return true; }).sort() };
  };
  RawFs.prototype.makeDir = function (path, opts) {
    opts = opts || {};
    var abs = normalizePath(path);
    if (opts.parents) {
      var parts = abs.split('/').filter(Boolean), cur = '';
      for (var i = 0; i < parts.length; i++) {
        cur += '/' + parts[i];
        var s = this.stat(cur);
        if (s && s.type !== 'dir') return fsErr(i === parts.length - 1 ? 'EEXIST' : 'ENOTDIR');
        if (!s) {
          var res = this.makeDir(cur, {});
          if (!res.ok) return res;
        }
      }
      return { ok: true };
    }
    if (this.stat(abs)) return fsErr('EEXIST');
    var parent = this.stat(dirname(abs));
    if (!parent) return fsErr('ENOENT');
    var deny = this.opts.canWrite ? this.opts.canWrite(abs, { mkdir: true }, null) : null;
    if (deny) return fsErr(deny);
    var r = this._call('mkdir', [abs, { parents: false }]);
    if (r.missing) return fsErr('EROFS');
    var e = r.error || errorOf(r.value);
    return e ? fsErr(e) : { ok: true };
  };
  RawFs.prototype.rm = function (path, opts) {
    opts = opts || {};
    var abs = normalizePath(path), st = this.stat(abs);
    if (!st) return fsErr('ENOENT');
    if (st.type === 'dir') {
      if (!opts.recursive && !opts.dir) return fsErr('EISDIR');
      if (!opts.recursive) {
        var ls = this.readdir(abs);
        if (ls.ok && ls.entries.length) return fsErr('ENOTEMPTY');
      }
    } else if (opts.dir) return fsErr('ENOTDIR');
    var deny = this.opts.canWrite ? this.opts.canWrite(abs, { remove: true }, st) : null;
    if (deny) return fsErr(deny);
    var r = this._call('remove', [abs, { recursive: !!opts.recursive }]);
    if (r.missing) return fsErr('EROFS');
    var e = r.error || errorOf(r.value);
    return e ? fsErr(e) : { ok: true };
  };
  RawFs.prototype.rename = function (from, to) {
    var a = normalizePath(from), b = normalizePath(to);
    var r = this._call('rename', [a, b]);
    if (!r.missing) {
      var e = r.error || errorOf(r.value);
      return e ? fsErr(e) : { ok: true };
    }
    var src = this.readFile(a);
    if (!src.ok) return src;
    var w = this.writeFile(b, src.data, {});
    if (!w.ok) return w;
    return this.rm(a, {});
  };
  RawFs.prototype.chmod = function (path, mode) {
    var r = this._call('chmod', [normalizePath(path), mode]);
    if (r.missing) return this.stat(path) ? { ok: true } : fsErr('ENOENT');
    var e = r.error || errorOf(r.value);
    return e ? fsErr(e) : { ok: true };
  };
  RawFs.prototype.touch = function (path) { return this.stat(path) ? { ok: true } : fsErr('ENOENT'); };

  /* ------------------------------------------------------------------ cwd-bound view (ctx.fs) */

  /* The simple API (read/write/list/stat/mkdir/remove) follows docs/engine.md §3.6: read -> string|null,
   * write/mkdir/remove -> null on success or an error message string, list -> names|null.
   * The rich API (readFile/writeFile/readdir/makeDir/rm/rename/chmod) returns { ok, ... } results. */
  function FsView(backend, cwd, home, user) {
    this.backend = backend;
    this.cwd = cwd || '/';
    this.home = home || '/';
    this.user = user || null;
  }
  var V = FsView.prototype;
  V.resolve = function (p) { return resolvePath(this.cwd, p == null || p === '' ? '.' : p, this.home); };
  V.stat = function (p) { return this.backend.stat(this.resolve(p)); };
  V.exists = function (p) { return !!this.stat(p); };
  V.isDir = function (p) { var s = this.stat(p); return !!s && s.type === 'dir'; };
  V.isFile = function (p) { var s = this.stat(p); return !!s && s.type !== 'dir'; };
  V.readFile = function (p) { return this.backend.readFile(this.resolve(p), this.user); };
  V.writeFile = function (p, d, o) { return this.backend.writeFile(this.resolve(p), d, Object.assign({ user: this.user }, o || {})); };
  V.readdir = function (p) { return this.backend.readdir(this.resolve(p), this.user); };
  V.makeDir = function (p, o) { return this.backend.makeDir(this.resolve(p), Object.assign({ user: this.user }, o || {})); };
  V.rm = function (p, o) { return this.backend.rm(this.resolve(p), Object.assign({ user: this.user }, o || {})); };
  V.rename = function (a, b) { return this.backend.rename(this.resolve(a), this.resolve(b), { user: this.user }); };
  V.chmod = function (p, m) { return this.backend.chmod(this.resolve(p), m, { user: this.user }); };
  V.touch = function (p) { return this.backend.touch(this.resolve(p)); };
  V.read = function (p) { var r = this.readFile(p); return r.ok ? r.data : null; };
  V.write = function (p, d, o) { var r = this.writeFile(p, d, o); return r.ok ? null : r.message; };
  V.list = function (p) { var r = this.readdir(p); return r.ok ? r.entries : null; };
  V.mkdir = function (p, o) { var r = this.makeDir(p, o); return r.ok ? null : r.message; };
  V.remove = function (p, o) { var r = this.rm(p, Object.assign({ recursive: true }, o || {})); return r.ok ? null : r.message; };
  V.glob = function (pattern) { return globPaths(String(pattern), this); };
  V.at = function (cwd) { return new FsView(this.backend, this.resolve(cwd), this.home, this.user); };
  V.as = function (user) { return new FsView(this.backend, this.cwd, this.home, user); };

  /* ------------------------------------------------------------------ globbing */

  var CLASSES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', xdigit: '0-9A-Fa-f', punct: '!-\\/:-@\\[-`{-~' };
  function globSource(pat) {
    var re = '', i = 0;
    while (i < pat.length) {
      var c = pat[i];
      if (c === '\\' && i + 1 < pat.length) { re += escapeRe(pat[i + 1]); i += 2; continue; }
      if (c === '*') { re += '.*'; i++; continue; }
      if (c === '?') { re += '.'; i++; continue; }
      if (c === '[') {
        var j = i + 1;
        if (pat[j] === '!' || pat[j] === '^') j++;
        if (pat[j] === ']') j++;
        while (j < pat.length && pat[j] !== ']') { if (pat[j] === '[' && pat[j + 1] === ':') { var e = pat.indexOf(':]', j + 2); if (e > 0) j = e + 1; } j++; }
        if (j >= pat.length) { re += '\\['; i++; continue; }
        var body = pat.slice(i + 1, j), neg = false;
        if (body[0] === '!' || body[0] === '^') { neg = true; body = body.slice(1); }
        body = body.replace(/\[:(\w+):\]/g, function (m, n) { return CLASSES[n] || ''; }).replace(/\\(?![sdw])/g, '\\\\');
        re += '[' + (neg ? '^' : '') + body + ']';
        i = j + 1;
        continue;
      }
      re += escapeRe(c);
      i++;
    }
    return re;
  }
  function globRegex(pat, flags) { return new RegExp('^' + globSource(pat) + '$', flags || ''); }
  function hasGlob(s) { return /(^|[^\\])[*?[]/.test(s); }
  function globPaths(pattern, view) {
    var absolute = pattern[0] === '/';
    var parts = pattern.split('/').filter(Boolean);
    var results = [absolute ? '/' : ''];
    var join = function (base, name) { return base === '' ? name : base === '/' ? '/' + name : base + '/' + name; };
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i], last = i === parts.length - 1, next = [];
      if (!hasGlob(part)) {
        var lit = part.replace(/\\(.)/g, '$1');
        results.forEach(function (r) { var p = join(r, lit); if (last ? view.exists(p) : view.isDir(p)) next.push(p); });
      } else {
        var re = globRegex(part);
        results.forEach(function (r) {
          var ls = view.readdir(r === '' ? '.' : r);
          if (!ls.ok) return;
          ls.entries.forEach(function (name) {
            if (name[0] === '.' && part[0] !== '.') return;
            if (!re.test(name)) return;
            var p = join(r, name);
            if (!last && !view.isDir(p)) return;
            next.push(p);
          });
        });
      }
      results = next;
      if (!results.length) return [];
    }
    if (/\/$/.test(pattern)) results = results.filter(function (r) { return view.isDir(r); }).map(function (r) { return r + '/'; });
    return results.sort();
  }

  /* ------------------------------------------------------------------ lexer */

  function Incomplete(reason) { this.incomplete = true; this.reason = reason; this.message = 'incomplete: ' + reason; }
  function SyntaxErr(token, message) { this.syntax = true; this.token = token; this.message = message || ('syntax error near unexpected token `' + token + "'"); }
  function ShellError(message, code) { this.shellError = true; this.message = message; this.code = code == null ? 1 : code; }
  function ExitSignal(code) { this.exitSignal = true; this.code = code; }
  function LoopSignal(kind, n) { this.loopSignal = true; this.kind = kind; this.n = n || 1; }

  var META = ' \t\n;&|<>()';
  var OPS = ['&>>', '<<<', '<<-', '&&', '||', ';;', '|&', '&>', '>>', '>|', '>&', '<<', '<&', '<>', ';', '&', '|', '(', ')', '<', '>'];
  var REDIR_OPS = { '<': 1, '>': 1, '>>': 1, '>|': 1, '>&': 1, '<&': 1, '<>': 1, '<<': 1, '<<-': 1, '<<<': 1, '&>': 1, '&>>': 1 };

  function Lexer(src, opts) {
    this.src = String(src);
    this.i = 0;
    this.tokens = [];
    this.pending = [];
    this.opts = opts || {};
    this.warnings = [];
  }
  Lexer.prototype.push = function (tok) { this.tokens.push(tok); };
  Lexer.prototype.lineAt = function (pos) { return this.src.slice(0, pos).split('\n').length; };
  Lexer.prototype.skipBlanks = function () {
    var s = this.src;
    while (this.i < s.length) {
      var c = s[this.i];
      if (c === ' ' || c === '\t') { this.i++; continue; }
      if (c === '\\' && s[this.i + 1] === '\n') {
        this.i += 2;
        if (this.i >= s.length && this.opts.check) throw new Incomplete('continuation');
        continue;
      }
      if (c === '\\' && this.i + 1 >= s.length) { if (this.opts.check) throw new Incomplete('continuation'); this.i++; continue; }
      break;
    }
  };
  Lexer.prototype.run = function () {
    var s = this.src;
    while (true) {
      this.skipBlanks();
      if (this.i >= s.length) break;
      var c = s[this.i];
      if (c === '\n') { this.push({ k: 'nl', start: this.i, end: this.i + 1 }); this.i++; this.readHeredocs(); continue; }
      if (c === '#') { while (this.i < s.length && s[this.i] !== '\n') this.i++; continue; }
      if (!((c === '<' || c === '>') && s[this.i + 1] === '(') && this.readOperator()) continue;
      var start = this.i, w = this.readWord('word');
      this.push({ k: 'word', word: w, start: start, end: this.i, raw: s.slice(start, this.i) });
    }
    if (this.pending.length) this.readHeredocs();
    this.push({ k: 'eof', start: s.length, end: s.length });
    return this.tokens;
  };
  Lexer.prototype.readOperator = function () {
    var s = this.src, start = this.i, j = this.i, fd = null;
    var m = /^(\d{1,2})(?=[<>])/.exec(s.slice(j, j + 4));
    if (m) { fd = +m[1]; j += m[1].length; }
    for (var k = 0; k < OPS.length; k++) {
      var op = OPS[k];
      if (!s.startsWith(op, j)) continue;
      if (fd !== null && !REDIR_OPS[op]) return false;
      this.i = j + op.length;
      if (!REDIR_OPS[op]) { this.push({ k: 'op', v: op, start: start, end: this.i }); return true; }
      var tok = { k: 'redir', op: op, fd: fd, start: start, end: this.i };
      if (op === '<<' || op === '<<-') {
        this.skipBlanks();
        var dstart = this.i, w = this.readWord('word');
        if (!w.parts.length) {
          if (this.i >= s.length && this.opts.check) throw new Incomplete('heredoc');
          throw new SyntaxErr(this.i >= s.length || s[this.i] === '\n' ? 'newline' : s[this.i]);
        }
        var rawDelim = s.slice(dstart, this.i);
        tok.heredoc = {
          delim: w.parts.map(function (p) { return p.t === 'lit' ? p.v : p.t === 'var' ? '$' + p.name : ''; }).join(''),
          expand: !/['"\\]/.test(rawDelim), strip: op === '<<-', body: '', line: this.lineAt(start),
        };
        tok.end = this.i;
        this.pending.push(tok.heredoc);
      }
      this.push(tok);
      return true;
    }
    return false;
  };
  Lexer.prototype.readHeredocs = function () {
    var s = this.src;
    while (this.pending.length) {
      var h = this.pending.shift(), lines = [], found = false;
      while (this.i < s.length) {
        var nl = s.indexOf('\n', this.i);
        var line = nl < 0 ? s.slice(this.i) : s.slice(this.i, nl);
        this.i = nl < 0 ? s.length : nl + 1;
        if (h.strip) line = line.replace(/^\t+/, '');
        if (line === h.delim) { found = true; break; }
        lines.push(line);
      }
      if (!found) {
        if (this.opts.check) throw new Incomplete('heredoc');
        this.warnings.push('here-document at line ' + h.line + ' delimited by end-of-file (wanted `' + h.delim + "')");
      }
      h.body = lines.length ? lines.join('\n') + '\n' : '';
    }
  };
  /* mode: 'word' (stops at metacharacters), 'loose' (whole string, quotes processed),
   * 'heredoc' (whole string, quotes literal, only $ ` \ special). */
  Lexer.prototype.readWord = function (mode) {
    var s = this.src, parts = [], lit = '', plain = true, start = this.i, self = this;
    var flush = function () { if (lit) { parts.push({ t: 'lit', v: lit, q: false }); lit = ''; } };
    if (mode === 'word' && s[this.i] === '~') {
      var tm = /^~([A-Za-z0-9_.-]*)/.exec(s.slice(this.i)), after = s[this.i + tm[0].length];
      if (after === undefined || after === '/' || META.indexOf(after) >= 0) {
        parts.push({ t: 'tilde', user: tm[1] });
        this.i += tm[0].length;
        plain = false;
      }
    }
    while (this.i < s.length) {
      var c = s[this.i];
      if (c === '\\') {
        var n = s[this.i + 1];
        if (n === undefined) {
          if (this.opts.check && mode === 'word') throw new Incomplete('continuation');
          lit += '\\'; this.i++; continue;
        }
        if (n === '\n') {
          this.i += 2;
          if (this.i >= s.length && this.opts.check && mode === 'word') throw new Incomplete('continuation');
          continue;
        }
        if (mode === 'heredoc' && '$`\\'.indexOf(n) < 0) { lit += '\\'; this.i++; continue; }
        flush();
        parts.push({ t: 'lit', v: n, q: true });
        this.i += 2;
        plain = false;
        continue;
      }
      if (c === "'" && mode !== 'heredoc') {
        var e = s.indexOf("'", this.i + 1);
        if (e < 0) throw new Incomplete("'");
        flush();
        parts.push({ t: 'lit', v: s.slice(this.i + 1, e), q: true });
        this.i = e + 1;
        plain = false;
        continue;
      }
      if (c === '"' && mode !== 'heredoc') { flush(); this.i++; this.readDouble(parts); plain = false; continue; }
      if (c === '`') { flush(); parts.push({ t: 'cmd', src: this.readBacktick(), q: mode === 'heredoc' }); plain = false; continue; }
      if (c === '$') {
        var p = this.readDollar(mode === 'heredoc', mode !== 'heredoc');
        if (p) { flush(); parts.push(p); plain = false; continue; }
        lit += '$'; this.i++; continue;
      }
      if (mode === 'word' && (c === '<' || c === '>') && s[this.i + 1] === '(' && this.i === start) {
        var pe = this.findClose(this.i + 2);
        if (pe < 0) throw new Incomplete('(');
        parts.push({ t: 'proc', dir: c, src: s.slice(this.i + 2, pe) });
        this.i = pe + 1;
        plain = false;
        continue;
      }
      if (mode === 'word' && META.indexOf(c) >= 0) break;
      lit += c;
      this.i++;
    }
    flush();
    if (mode === 'heredoc') parts.forEach(function (p) { if (p.t === 'lit') p.q = true; });
    return { parts: parts, plain: plain ? self.src.slice(start, this.i) : null };
  };
  Lexer.prototype.readDouble = function (parts) {
    var s = this.src, lit = '';
    while (true) {
      if (this.i >= s.length) throw new Incomplete('"');
      var c = s[this.i];
      if (c === '"') { this.i++; break; }
      if (c === '\\') {
        var n = s[this.i + 1];
        if (n === undefined) throw new Incomplete('"');
        if (n === '\n') { this.i += 2; continue; }
        if ('$`"\\'.indexOf(n) >= 0) { lit += n; this.i += 2; continue; }
        lit += '\\'; this.i++; continue;
      }
      if (c === '`') {
        if (lit) { parts.push({ t: 'lit', v: lit, q: true }); lit = ''; }
        parts.push({ t: 'cmd', src: this.readBacktick(), q: true });
        continue;
      }
      if (c === '$') {
        var p = this.readDollar(true, false);
        if (p) {
          if (lit) { parts.push({ t: 'lit', v: lit, q: true }); lit = ''; }
          parts.push(p);
          continue;
        }
      }
      lit += c;
      this.i++;
    }
    parts.push({ t: 'lit', v: lit, q: true });
  };
  Lexer.prototype.readBacktick = function () {
    var s = this.src, j = this.i + 1, out = '';
    while (j < s.length && s[j] !== '`') {
      if (s[j] === '\\' && '`$\\'.indexOf(s[j + 1]) >= 0) { out += s[j + 1]; j += 2; continue; }
      out += s[j];
      j++;
    }
    if (j >= s.length) throw new Incomplete('`');
    this.i = j + 1;
    return out;
  };
  Lexer.prototype.readDollar = function (quoted, ansi) {
    var s = this.src, i = this.i, n = s[i + 1];
    if (n === '(' && s[i + 2] === '(') {
      var ae = this.findArithEnd(i + 3);
      if (ae >= 0) { this.i = ae + 2; return { t: 'arith', src: s.slice(i + 3, ae), q: quoted }; }
    }
    if (n === '(') {
      var e = this.findClose(i + 2);
      if (e < 0) throw new Incomplete('$(');
      this.i = e + 1;
      return { t: 'cmd', src: s.slice(i + 2, e), q: quoted };
    }
    if (n === '{') {
      var be = this.findBrace(i + 2);
      if (be < 0) throw new Incomplete('${');
      this.i = be + 1;
      return parseBraceParam(s.slice(i + 2, be), quoted);
    }
    if (n === "'" && ansi) {
      var r = readAnsiC(s, i + 2);
      if (!r) throw new Incomplete("$'");
      this.i = r.end;
      return { t: 'lit', v: r.text, q: true };
    }
    var m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]|[?$!#@*\-])/.exec(s.slice(i + 1, i + 200));
    if (m) { this.i = i + 1 + m[1].length; return { t: 'var', name: m[1], q: quoted }; }
    return null;
  };
  function skipQuoted(s, j) {
    var q = s[j];
    if (q === "'") { var e = s.indexOf("'", j + 1); return e < 0 ? -1 : e; }
    for (var k = j + 1; k < s.length; k++) {
      if (s[k] === '\\') { k++; continue; }
      if (s[k] === q) return k;
    }
    return -1;
  }
  Lexer.prototype.findClose = function (from) {
    var s = this.src, depth = 1;
    for (var j = from; j < s.length; j++) {
      var c = s[j];
      if (c === '\\') { j++; continue; }
      if (c === "'" || c === '"' || c === '`') { j = skipQuoted(s, j); if (j < 0) return -1; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (!depth) return j; }
    }
    return -1;
  };
  Lexer.prototype.findBrace = function (from) {
    var s = this.src, depth = 1;
    for (var j = from; j < s.length; j++) {
      var c = s[j];
      if (c === '\\') { j++; continue; }
      if (c === "'" || c === '"') { j = skipQuoted(s, j); if (j < 0) return -1; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (!depth) return j; }
    }
    return -1;
  };
  Lexer.prototype.findArithEnd = function (from) {
    var s = this.src, depth = 0;
    for (var j = from; j < s.length; j++) {
      if (s[j] === '(') depth++;
      else if (s[j] === ')') {
        if (!depth) return s[j + 1] === ')' ? j : -1;
        depth--;
      }
    }
    return -1;
  };
  function readAnsiC(s, from) {
    var out = '', map = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', E: '\x1b', '\\': '\\', "'": "'", '"': '"', '?': '?' };
    for (var j = from; j < s.length; j++) {
      var c = s[j];
      if (c === "'") return { text: out, end: j + 1 };
      if (c !== '\\') { out += c; continue; }
      var n = s[j + 1];
      if (map[n] !== undefined) { out += map[n]; j++; continue; }
      var hx = /^x([0-9a-fA-F]{1,2})/.exec(s.slice(j + 1, j + 4));
      if (hx) { out += String.fromCharCode(parseInt(hx[1], 16)); j += hx[0].length; continue; }
      var oc = /^0?([0-7]{1,3})/.exec(s.slice(j + 1, j + 5));
      if (oc) { out += String.fromCharCode(parseInt(oc[1], 8)); j += oc[0].length; continue; }
      var uc = /^u([0-9a-fA-F]{1,4})/.exec(s.slice(j + 1, j + 6));
      if (uc) { out += String.fromCharCode(parseInt(uc[1], 16)); j += uc[0].length; continue; }
      out += '\\';
    }
    return null;
  }
  function parseBraceParam(inner, q) {
    if (/^#([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?#@*])$/.test(inner)) return { t: 'var', name: inner.slice(1), op: 'len', q: q };
    var m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?$!#@*\-])([\s\S]*)$/.exec(inner);
    if (!m) return { t: 'var', name: '', op: 'bad', raw: inner, q: q };
    var name = m[1], rest = m[2];
    if (!rest) return { t: 'var', name: name, q: q };
    var om = /^(:-|:=|:\+|:\?|-|=|\+|\?|##|#|%%|%|\/\/|\/|:)/.exec(rest);
    if (!om) return { t: 'var', name: name, op: 'bad', raw: inner, q: q };
    var op = om[1], arg = rest.slice(op.length), node = { t: 'var', name: name, op: op, arg: arg, q: q };
    if (op === '/' || op === '//') {
      var k = 0;
      for (; k < arg.length; k++) { if (arg[k] === '\\') { k++; continue; } if (arg[k] === '/') break; }
      node.pat = arg.slice(0, k);
      node.rep = k < arg.length ? arg.slice(k + 1) : '';
    }
    return node;
  }

  /* ------------------------------------------------------------------ parser */

  function tokDisplay(tok) {
    if (tok.k === 'nl') return 'newline';
    if (tok.k === 'op') return tok.v;
    if (tok.k === 'redir') return tok.op;
    if (tok.k === 'eof') return 'end of file';
    return tok.raw;
  }
  function isAssignment(word) {
    var p = word.parts[0];
    return !!p && p.t === 'lit' && !p.q && /^[A-Za-z_][A-Za-z0-9_]*=/.test(p.v);
  }
  function splitAssignment(word) {
    var first = word.parts[0], eq = first.v.indexOf('='), rest = first.v.slice(eq + 1);
    var parts = [];
    if (rest[0] === '~' && (rest.length === 1 || rest[1] === '/')) { parts.push({ t: 'tilde', user: '' }); rest = rest.slice(1); }
    if (rest) parts.push({ t: 'lit', v: rest, q: false });
    return { name: first.v.slice(0, eq), value: { parts: parts.concat(word.parts.slice(1)), plain: null } };
  }

  function Parser(tokens, src, opts) {
    this.t = tokens;
    this.p = 0;
    this.src = src;
    this.aliases = (opts && opts.aliases) || {};
  }
  Parser.prototype.peek = function () { return this.t[this.p]; };
  Parser.prototype.next = function () { return this.t[this.p++]; };
  Parser.prototype.lastEnd = function () { return this.p > 0 ? this.t[this.p - 1].end : 0; };
  Parser.prototype.isWord = function (tok, w) { return tok.k === 'word' && tok.word.plain === w; };
  Parser.prototype.skipNl = function () { while (this.peek().k === 'nl') this.p++; };
  Parser.prototype.fail = function (tok) {
    if (tok.k === 'eof') throw new Incomplete('eof');
    throw new SyntaxErr(tokDisplay(tok));
  };
  Parser.prototype.expectWord = function (w) {
    var tok = this.peek();
    if (this.isWord(tok, w)) { this.p++; return; }
    this.fail(tok);
  };
  Parser.prototype.parseProgram = function () {
    var list = this.parseList({});
    var tok = this.peek();
    if (tok.k !== 'eof') this.fail(tok);
    return list;
  };
  Parser.prototype.parseList = function (stops, needOne) {
    var items = [];
    this.skipNl();
    while (true) {
      var tok = this.peek();
      if (tok.k === 'eof') break;
      if (tok.k === 'op' && tok.v === ')') break;
      if (tok.k === 'word' && tok.word.plain && stops[tok.word.plain]) break;
      var node = this.parseAndOr(), sep = this.peek();
      if (sep.k === 'op' && (sep.v === '&' || sep.v === ';')) { this.p++; items.push({ node: node, bg: sep.v === '&' }); }
      else if (sep.k === 'nl') { this.p++; items.push({ node: node, bg: false }); }
      else { items.push({ node: node, bg: false }); break; }
      this.skipNl();
    }
    if (needOne && !items.length) this.fail(this.peek());
    return { type: 'list', items: items };
  };
  Parser.prototype.parseAndOr = function () {
    var startTok = this.peek(), first = this.parsePipeline(), rest = [];
    while (true) {
      var tok = this.peek();
      if (tok.k !== 'op' || (tok.v !== '&&' && tok.v !== '||')) break;
      this.p++;
      this.skipNl();
      rest.push({ op: tok.v, node: this.parsePipeline() });
    }
    return { type: 'andor', first: first, rest: rest, src: this.src.slice(startTok.start, this.lastEnd()) };
  };
  Parser.prototype.parsePipeline = function () {
    var negate = false;
    if (this.isWord(this.peek(), '!')) { this.p++; negate = true; }
    var cmds = [this.parseCommand()];
    while (true) {
      var tok = this.peek();
      if (tok.k !== 'op' || (tok.v !== '|' && tok.v !== '|&')) break;
      this.p++;
      if (tok.v === '|&') cmds[cmds.length - 1].pipeErr = true;
      this.skipNl();
      cmds.push(this.parseCommand());
    }
    return { type: 'pipeline', negate: negate, commands: cmds };
  };
  var NOT_A_COMMAND = { do: 1, done: 1, then: 1, else: 1, elif: 1, fi: 1, '}': 1, esac: 1 };
  Parser.prototype.parseCommand = function () {
    var tok = this.peek(), node = null;
    if (tok.k === 'word' && tok.word.plain && !tok.fromAlias) {
      var w = tok.word.plain;
      if (w === 'for') node = this.parseFor();
      else if (w === 'while' || w === 'until') node = this.parseWhile();
      else if (w === 'if') node = this.parseIf();
      else if (w === '{') node = this.parseGroup();
      else if (NOT_A_COMMAND[w]) this.fail(tok);
    }
    if (!node && tok.k === 'op' && tok.v === '(') node = this.parseSubshell();
    if (!node) {
      if (tok.k === 'eof' || tok.k === 'op' || tok.k === 'nl') this.fail(tok);
      return this.parseSimple();
    }
    node.redirs = [];
    while (this.peek().k === 'redir') node.redirs.push(this.parseRedir());
    return node;
  };
  Parser.prototype.parseSimple = function () {
    var startTok = this.peek(), assigns = [], words = [], redirs = [];
    while (true) {
      var tok = this.peek();
      if (tok.k === 'redir') { redirs.push(this.parseRedir()); continue; }
      if (tok.k !== 'word') break;
      if (!words.length && isAssignment(tok.word)) { assigns.push(splitAssignment(tok.word)); this.p++; continue; }
      if (!words.length && tok.word.plain && this.aliases[tok.word.plain] != null &&
          !(tok.fromAlias && tok.fromAlias.indexOf(tok.word.plain) >= 0)) {
        this.expandAlias(tok);
        continue;
      }
      words.push(tok.word);
      this.p++;
    }
    if (!assigns.length && !words.length && !redirs.length) this.fail(this.peek());
    return { type: 'simple', assigns: assigns, words: words, redirs: redirs, src: this.src.slice(startTok.start, this.lastEnd()) };
  };
  Parser.prototype.expandAlias = function (tok) {
    var name = tok.word.plain, sub = new Lexer(this.aliases[name], {}).run();
    sub.pop();
    var chain = (tok.fromAlias || []).concat([name]);
    sub.forEach(function (t) { t.start = tok.start; t.end = tok.end; t.fromAlias = chain; });
    Array.prototype.splice.apply(this.t, [this.p, 1].concat(sub));
  };
  Parser.prototype.parseRedir = function () {
    var tok = this.next();
    if (tok.heredoc) return { op: tok.op, fd: tok.fd, heredoc: tok.heredoc };
    var target = this.peek();
    if (target.k !== 'word') this.fail(target);
    this.p++;
    return { op: tok.op, fd: tok.fd, target: target.word, raw: target.raw };
  };
  Parser.prototype.parseFor = function () {
    this.p++;
    var nameTok = this.next();
    if (nameTok.k !== 'word' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameTok.word.plain || '')) this.fail(nameTok);
    this.skipNl();
    var words = null, tok = this.peek();
    if (this.isWord(tok, 'in')) {
      this.p++;
      words = [];
      while (this.peek().k === 'word') words.push(this.next().word);
      var sep = this.peek();
      if ((sep.k === 'op' && sep.v === ';') || sep.k === 'nl') this.p++;
      else this.fail(sep);
    } else if (tok.k === 'op' && tok.v === ';') this.p++;
    this.skipNl();
    this.expectWord('do');
    var body = this.parseList({ done: 1 }, true);
    this.expectWord('done');
    return { type: 'for', name: nameTok.word.plain, words: words, body: body };
  };
  Parser.prototype.parseWhile = function () {
    var kw = this.next().word.plain;
    var cond = this.parseList({ do: 1 }, true);
    this.expectWord('do');
    var body = this.parseList({ done: 1 }, true);
    this.expectWord('done');
    return { type: 'while', until: kw === 'until', cond: cond, body: body };
  };
  Parser.prototype.parseIf = function () {
    this.p++;
    var clauses = [], elseBody = null;
    var cond = this.parseList({ then: 1 }, true);
    this.expectWord('then');
    clauses.push({ cond: cond, body: this.parseList({ elif: 1, else: 1, fi: 1 }, true) });
    while (true) {
      var tok = this.peek();
      if (this.isWord(tok, 'elif')) {
        this.p++;
        var c = this.parseList({ then: 1 }, true);
        this.expectWord('then');
        clauses.push({ cond: c, body: this.parseList({ elif: 1, else: 1, fi: 1 }, true) });
        continue;
      }
      if (this.isWord(tok, 'else')) { this.p++; elseBody = this.parseList({ fi: 1 }, true); }
      break;
    }
    this.expectWord('fi');
    return { type: 'if', clauses: clauses, elseBody: elseBody };
  };
  Parser.prototype.parseGroup = function () {
    this.p++;
    var body = this.parseList({ '}': 1 }, true);
    this.expectWord('}');
    return { type: 'group', body: body };
  };
  Parser.prototype.parseSubshell = function () {
    this.p++;
    var body = this.parseList({}, true), tok = this.peek();
    if (tok.k === 'op' && tok.v === ')') this.p++;
    else this.fail(tok);
    return { type: 'subshell', body: body };
  };

  function parse(src, opts) {
    opts = opts || {};
    var lx = new Lexer(src, { check: !!opts.check });
    var tokens = lx.run();
    var ast = new Parser(tokens, String(src), opts).parseProgram();
    ast.warnings = lx.warnings;
    return ast;
  }
  function isComplete(src) {
    try { parse(src, { check: true }); return true; } catch (e) { return !(e && e.incomplete); }
  }
  function lexParts(text, mode) {
    var lx = new Lexer(String(text), {});
    return lx.readWord(mode).parts;
  }

  /* ------------------------------------------------------------------ sinks */

  function TermSink(term, stream, proc) {
    this.term = term;
    this.stream = stream || 'out';
    this.proc = proc || null;
    this.pending = '';
    this.isTTY = true;
  }
  TermSink.prototype.writeRaw = function (text) {
    var s = this.pending + String(text), idx;
    while ((idx = s.indexOf('\n')) >= 0) { this.term.emitLine(s.slice(0, idx), this.stream, this.proc); s = s.slice(idx + 1); }
    this.pending = s;
  };
  TermSink.prototype.writeLine = function (line) {
    if (this.pending) { this.term.emitLine(this.pending, this.stream, this.proc); this.pending = ''; }
    this.term.emitLine(line, this.stream, this.proc);
  };
  TermSink.prototype.flush = function () {
    if (this.pending) { this.term.emitLine(this.pending, this.stream, this.proc); this.pending = ''; }
  };

  function BufferSink() { this.chunks = []; this.isTTY = false; }
  BufferSink.prototype.writeRaw = function (t) { this.chunks.push(String(t)); };
  BufferSink.prototype.writeLine = function (l) { this.chunks.push(toText(l) + '\n'); };
  BufferSink.prototype.flush = function () {};
  BufferSink.prototype.text = function () { return this.chunks.join(''); };

  function FileSink(view, path) { this.view = view; this.path = path; this.isTTY = false; }
  FileSink.prototype.writeRaw = function (t) { if (t) this.view.writeFile(this.path, String(t), { append: true }); };
  FileSink.prototype.writeLine = function (l) { this.writeRaw(toText(l) + '\n'); };
  FileSink.prototype.flush = function () {};

  var NULL_SINK = { isTTY: false, writeRaw: function () {}, writeLine: function () {}, flush: function () {} };

  /* ctx.out semantics: a string is one or more lines ("a\nb" -> 2 lines, a single trailing newline
   * is dropped); a segment array is one line, flattened when the sink is not a terminal. */
  function emitTo(sink, x) {
    if (!sink) return;
    if (x == null) x = '';
    if (Array.isArray(x) || (typeof x === 'object' && x.t != null)) {
      var line = Array.isArray(x) ? x : [x], text = toText(line);
      if (sink.isTTY && text.indexOf('\n') < 0) sink.writeLine(line);
      else sink.writeRaw(text.endsWith('\n') ? text : text + '\n');
      return;
    }
    var s = String(x);
    sink.writeRaw(s.endsWith('\n') ? s : s + '\n');
  }

  /* ------------------------------------------------------------------ frames */

  var PATH_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
  var BINARY_MARK = '\x7fELF';

  function Frame(o) {
    o = o || {};
    this.kind = o.kind || 'host';
    this.fs = o.fs;
    this.cwd = o.cwd || '/';
    this.home = o.home || '/';
    this.user = o.user || { uid: 0, gid: 0, name: 'root' };
    this.hostname = o.hostname || 'localhost';
    this.env = Object.assign({}, o.env || {});
    this.locals = Object.assign({}, o.locals || {});
    this.aliases = Object.assign({}, o.aliases || {});
    this.shell = o.shell || 'bash';
    this.userland = o.userland || 'gnu';
    this.source = o.source || { kind: 'host' };
    this.view = o.view || null;
    this.commands = o.commands || null;
    this.tools = o.tools || null;
    this.status = 0;
    this.args = o.args || [];
    this.argv0 = o.argv0 || (this.shell === 'bash' ? 'bash' : 'sh');
    this.pid = o.pid || 1;
    this.lastBg = null;
    this.lineNo = 0;
    this.promptFn = (Object.prototype.hasOwnProperty.call(o, 'prompt') ? o.prompt : o.promptFn) || null;
    this.tty = !!o.tty;
    this.colorPrompt = !!o.colorPrompt;
    this.interactive = !!o.interactive;
    this.onExec = o.onExec || null;
    this.meta = o.meta || {};
    this.parent = o.parent || null;
    this.dirStack = [];
  }
  Frame.prototype.fork = function (over) {
    var f = new Frame(this);
    f.parent = this;
    f.fs = this.fs;
    f.status = this.status;
    f.lastBg = this.lastBg;
    f.lineNo = this.lineNo;
    f.interactive = false;
    f.meta = this.meta;
    return Object.assign(f, over || {});
  };
  Frame.prototype.fsView = function () { return new FsView(this.fs, this.cwd, this.home, this.user); };
  Frame.prototype.getVar = function (name) {
    if (Object.prototype.hasOwnProperty.call(this.locals, name)) return this.locals[name];
    if (Object.prototype.hasOwnProperty.call(this.env, name)) return this.env[name];
    return undefined;
  };
  Frame.prototype.setVar = function (name, value, exported) {
    value = String(value);
    if (exported || Object.prototype.hasOwnProperty.call(this.env, name)) { this.env[name] = value; delete this.locals[name]; }
    else this.locals[name] = value;
  };
  Frame.prototype.unsetVar = function (name) { delete this.locals[name]; delete this.env[name]; };
  Frame.prototype.prefix = function () {
    if (this.shell === 'bash') return 'bash: ';
    if (this.shell === 'dash') return 'sh: ' + Math.max(1, this.lineNo) + ': ';
    return 'sh: ';
  };
  Frame.prototype.prompt = function () {
    if (this.promptFn) return typeof this.promptFn === 'function' ? this.promptFn(this) : this.promptFn;
    var root = this.user.uid === 0, cwd = displayPath(this.cwd, this.home);
    if (this.shell === 'bash') {
      var who = (this.user.name || 'I have no name!') + '@' + this.hostname;
      if (this.colorPrompt) return [seg(who, 'green bold'), seg(':'), seg(cwd, 'blue bold'), seg((root ? '#' : '$') + ' ')];
      return who + ':' + cwd + (root ? '# ' : '$ ');
    }
    if (this.shell === 'ash') return cwd + (root ? ' # ' : ' $ ');
    return root ? '# ' : '$ ';
  };
  Frame.prototype.allows = function (name, meta) {
    if (meta.shellBuiltin) return true;
    if (this.commands && Array.isArray(this.commands) && this.commands.indexOf(name) >= 0) return true;
    if (this.kind === 'host') return !meta.containerOnly;
    if (this.tools) return this.tools.has(name) && !meta.hostOnly;
    if (this.kind === 'node') return !!meta.builtin && !meta.containerOnly;
    return !meta.hostOnly;
  };
  Frame.prototype.custom = function (name) {
    if (!this.commands || Array.isArray(this.commands) || !Object.prototype.hasOwnProperty.call(this.commands, name)) return null;
    var c = this.commands[name];
    if (typeof c === 'function') return { handler: c, meta: {}, name: name };
    if (c && typeof c.handler === 'function') return { handler: c.handler, meta: c.meta || c, name: name };
    return null;
  };
  Frame.prototype.resolve = function (name) {
    if (!name) return { notFound: true };
    if (name.indexOf('/') >= 0) return this.resolvePath(name);
    var custom = this.custom(name);
    if (custom) return custom;
    var handler = KS.commands && KS.commands.get(name);
    if (handler) {
      var meta = KS.commands.meta(name) || {};
      if (this.allows(name, meta)) return { handler: handler, meta: meta, name: name };
    }
    return this.binaryOnPath(name) || { notFound: true };
  };
  Frame.prototype.binaryOnPath = function (name) {
    if (this.kind === 'host') return null;
    for (var i = 0; i < PATH_DIRS.length; i++) {
      var r = this.fromBinary(PATH_DIRS[i] + '/' + name);
      if (r) return r;
    }
    return null;
  };
  Frame.prototype.fromBinary = function (path) {
    var st = this.fs.stat(path);
    if (!st || st.type === 'dir') return null;
    var data = this.fs.readFile(path, null);
    var target = st.binary || (data.ok && data.data.indexOf(BINARY_MARK + ':') === 0 ? data.data.slice(BINARY_MARK.length + 1).split('\n')[0].trim() : null);
    if (!target) return null;
    var handler = KS.commands && KS.commands.get(target);
    if (!handler) return null;
    return { handler: handler, meta: KS.commands.meta(target) || {}, name: target, path: path, dropped: !PATH_DIRS.some(function (d) { return dirname(path) === d; }) || !!st.binary };
  };
  Frame.prototype.resolvePath = function (name) {
    var p = resolvePath(this.cwd, name, this.home), base = basename(p), dir = dirname(p);
    var st = this.fs.stat(p);
    if (!st && PATH_DIRS.indexOf(dir) >= 0) {
      var r = this.resolve(base);
      if (!r.notFound && !r.path) return r;
    }
    if (!st) return { error: 'ENOENT', path: name };
    if (st.type === 'dir') return { error: 'EISDIR', path: name };
    var bin = this.fromBinary(p);
    if (bin) return bin;
    if (PATH_DIRS.indexOf(dir) >= 0 && st.type !== 'dir') {
      var r2 = this.resolve(base);
      if (!r2.notFound && !r2.path) return r2;
    }
    if (!(st.mode & 0o111)) return { error: 'EACCES', path: name };
    return { script: p };
  };

  /* ------------------------------------------------------------------ expansion */

  function writeErr(ex, msg) { emitTo(ex.fds[2], msg); }

  function getParam(name, ex) {
    var f = ex.frame;
    switch (name) {
      case '?': return String(f.status);
      case '$': return String(f.pid);
      case '!': return f.lastBg != null ? String(f.lastBg) : '';
      case '#': return String(f.args.length);
      case '@': case '*': return f.args.join(' ');
      case '0': return f.argv0;
      case '-': return f.interactive ? 'himBHs' : 'hB';
      case 'RANDOM': return String(ex.term && ex.term.world && ex.term.world.random ? ex.term.world.random(32768) : 4242);
      case 'PWD': return f.getVar('PWD') != null ? f.getVar('PWD') : f.cwd;
    }
    if (/^[0-9]+$/.test(name)) return f.args[+name - 1];
    return f.getVar(name);
  }
  function trimPattern(value, pat, op) {
    var src = globSource(pat), i;
    if (op === '#' || op === '##') {
      var re1 = new RegExp('^(?:' + src + ')$');
      if (op === '#') { for (i = 0; i <= value.length; i++) if (re1.test(value.slice(0, i))) return value.slice(i); }
      else { for (i = value.length; i >= 0; i--) if (re1.test(value.slice(0, i))) return value.slice(i); }
      return value;
    }
    var re2 = new RegExp('^(?:' + src + ')$');
    if (op === '%') { for (i = value.length; i >= 0; i--) if (re2.test(value.slice(i))) return value.slice(0, i); }
    else { for (i = 0; i <= value.length; i++) if (re2.test(value.slice(i))) return value.slice(0, i); }
    return value;
  }
  async function paramValue(p, ex) {
    if (p.op === 'bad') throw new ShellError('${' + p.raw + '}: bad substitution');
    var v = getParam(p.name, ex), empty = v == null || v === '';
    switch (p.op) {
      case undefined: return v == null ? '' : v;
      case 'len': return String((v || '').length);
      case ':-': return empty ? await expandString(p.arg, ex) : v;
      case '-': return v == null ? await expandString(p.arg, ex) : v;
      case ':=': case '=':
        if (p.op === ':=' ? empty : v == null) { v = await expandString(p.arg, ex); ex.frame.setVar(p.name, v); }
        return v;
      case ':+': return empty ? '' : await expandString(p.arg, ex);
      case '+': return v == null ? '' : await expandString(p.arg, ex);
      case ':?': case '?':
        if (p.op === ':?' ? empty : v == null) throw new ShellError(p.name + ': ' + (p.arg ? await expandString(p.arg, ex) : 'parameter null or not set'));
        return v;
      case '#': case '##': case '%': case '%%': return trimPattern(v || '', await expandString(p.arg, ex), p.op);
      case '/': case '//': {
        var pat = await expandString(p.pat, ex), rep = await expandString(p.rep, ex);
        if (!pat) return v || '';
        var re = new RegExp(globSource(pat), p.op === '//' ? 'g' : '');
        return (v || '').replace(re, function () { return rep; });
      }
      case ':': {
        var m = /^\s*(-?\d+)\s*(?::\s*(-?\d+))?\s*$/.exec(p.arg), s = v || '';
        if (!m) return s;
        var off = +m[1];
        if (off < 0) off = Math.max(0, s.length + off);
        var len = m[2] != null ? +m[2] : s.length - off;
        return len < 0 ? s.slice(off, s.length + len) : s.substr(off, len);
      }
    }
    return v == null ? '' : v;
  }
  function tildeValue(user, ex) {
    if (!user) return ex.frame.getVar('HOME') || ex.frame.home;
    if (user === 'root') return '/root';
    return '/home/' + user;
  }
  async function expandParts(parts, ex) {
    var segs = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      switch (p.t) {
        case 'lit': segs.push({ text: p.v, q: p.q, split: false }); break;
        case 'tilde': segs.push({ text: tildeValue(p.user, ex), q: true, split: false }); break;
        case 'var': segs.push({ text: await paramValue(p, ex), q: p.q, split: !p.q }); break;
        case 'cmd': segs.push({ text: await commandSubst(p.src, ex), q: p.q, split: !p.q }); break;
        case 'arith': segs.push({ text: String(evalArith(await expandString(p.src, ex), ex)), q: p.q, split: !p.q }); break;
        case 'proc': segs.push({ text: await procSubst(p, ex), q: true, split: false }); break;
      }
    }
    return segs;
  }
  function splitFields(segs) {
    var fields = [], cur = [], has = false;
    segs.forEach(function (s) {
      if (!s.split) { cur.push({ text: s.text, q: s.q }); if (s.q || s.text) has = true; return; }
      s.text.split(/[ \t\n]+/).forEach(function (piece, k) {
        if (k > 0) { if (has) fields.push(cur); cur = []; has = false; }
        if (piece) { cur.push({ text: piece, q: false, exp: true }); has = true; }
      });
    });
    if (has) fields.push(cur);
    return fields;
  }
  /* Brace expansion ({a,b}, {1..3}, {a..c}) on unquoted literal text of an already split field. */
  function braceChars(chars) {
    for (var i = 0; i < chars.length; i++) {
      if (chars[i].p || chars[i].ch !== '{') continue;
      var depth = 0, commas = [], j;
      for (j = i; j < chars.length; j++) {
        var c = chars[j];
        if (c.p) continue;
        if (c.ch === '{') depth++;
        else if (c.ch === '}') { depth--; if (!depth) break; }
        else if (c.ch === ',' && depth === 1) commas.push(j);
      }
      if (j >= chars.length) return null;
      var pre = chars.slice(0, i), post = chars.slice(j + 1), alts = [];
      if (commas.length) {
        var start = i + 1;
        commas.concat([j]).forEach(function (k) { alts.push(chars.slice(start, k)); start = k + 1; });
      } else {
        var inner = chars.slice(i + 1, j), text = inner.map(function (c2) { return c2.ch; }).join('');
        var m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(text), lm = /^([a-zA-Z])\.\.([a-zA-Z])$/.exec(text);
        if (inner.some(function (c2) { return c2.p; }) || (!m && !lm)) continue;
        var from = m ? +m[1] : lm[1].charCodeAt(0), to = m ? +m[2] : lm[2].charCodeAt(0), step = Math.abs(m && m[3] ? +m[3] : 1) || 1;
        var width = m && /^-?0\d/.test(m[1] + '|' + m[2]) ? Math.max(m[1].length, m[2].length) : 0;
        for (var v = from, n = 0; (from <= to ? v <= to : v >= to) && n < 10000; v += from <= to ? step : -step, n++) {
          var str = m ? String(v) : String.fromCharCode(v);
          if (width) while (str.length < width) str = '0' + str;
          alts.push(str.split('').map(function (ch) { return { ch: ch, q: true, p: true }; }));
        }
      }
      var out = [];
      alts.forEach(function (a) { var combined = pre.concat(a, post), sub = braceChars(combined); Array.prototype.push.apply(out, sub || [combined]); });
      return out;
    }
    return null;
  }
  function braceFields(field) {
    if (!field.some(function (s) { return !s.q && !s.exp && s.text.indexOf('{') >= 0; })) return [field];
    var chars = [];
    field.forEach(function (s) { for (var i = 0; i < s.text.length; i++) chars.push({ ch: s.text[i], q: s.q, p: s.q || s.exp }); });
    var res = braceChars(chars);
    if (!res) return [field];
    return res.map(function (cs) { return cs.length ? cs.map(function (c) { return { text: c.ch, q: c.q }; }) : [{ text: '', q: true }]; })
      .filter(function (f) { return f.some(function (s) { return s.q || s.text; }); });
  }
  function globField(field, ex) {
    if (!field.some(function (s) { return !s.q && /[*?[]/.test(s.text); })) return null;
    var pat = field.map(function (s) { return s.q ? s.text.replace(/[*?[\]\\]/g, '\\$&') : s.text; }).join('');
    var matches = globPaths(pat, ex.frame.fsView());
    return matches.length ? matches : null;
  }
  async function expandWord(word, ex, opts) {
    var fields = [].concat.apply([], splitFields(await expandParts(word.parts, ex)).map(braceFields)), out = [];
    fields.forEach(function (field) {
      var g = opts && opts.noGlob ? null : globField(field, ex);
      if (g) Array.prototype.push.apply(out, g);
      else out.push(field.map(function (s) { return s.text; }).join(''));
    });
    return out;
  }
  async function expandToString(word, ex) {
    var segs = await expandParts(word.parts, ex);
    return segs.map(function (s) { return s.text; }).join('');
  }
  async function expandString(text, ex) {
    if (!text) return '';
    return expandToString({ parts: lexParts(text, 'loose') }, ex);
  }
  async function expandHeredoc(body, ex) {
    if (!body) return '';
    return expandToString({ parts: lexParts(body, 'heredoc') }, ex);
  }

  /* ------------------------------------------------------------------ arithmetic */

  var BIN_PREC = { '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5, '==': 6, '!=': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '**': 11 };
  function evalArith(source, ex) {
    var s = String(source), toks = [], re = /\s*(0[xX][0-9a-fA-F]+|\d+|[A-Za-z_][A-Za-z0-9_]*|\*\*|<=|>=|==|!=|&&|\|\||<<|>>|[-+*\/%()<>!~?:&|^])\s*/y, pos = 0;
    while (pos < s.length) {
      if (/^\s*$/.test(s.slice(pos))) break;
      re.lastIndex = pos;
      var m = re.exec(s);
      if (!m) throw new ShellError(s.trim() + ': syntax error: invalid arithmetic operator (error token is "' + s.slice(pos).trim() + '")');
      toks.push(m[1]);
      pos = re.lastIndex;
    }
    var i = 0;
    function fail(tok) { throw new ShellError(s.trim() + ': syntax error: operand expected (error token is "' + (tok || '') + '")'); }
    function unary() {
      var t = toks[i];
      if (t === '-') { i++; return -unary(); }
      if (t === '+') { i++; return +unary(); }
      if (t === '!') { i++; return unary() ? 0 : 1; }
      if (t === '~') { i++; return ~unary(); }
      if (t === '(') { i++; var v = expr(0); if (toks[i++] !== ')') fail(toks[i - 1]); return v; }
      i++;
      if (t === undefined) fail('');
      if (/^0[xX]/.test(t)) return parseInt(t, 16);
      if (/^\d+$/.test(t)) return t.length > 1 && t[0] === '0' ? parseInt(t, 8) : parseInt(t, 10);
      if (/^[A-Za-z_]/.test(t)) { var vv = ex.frame.getVar(t); return vv ? (parseInt(vv, 10) || 0) : 0; }
      fail(t);
    }
    function apply(op, a, b) {
      switch (op) {
        case '+': return a + b; case '-': return a - b; case '*': return a * b;
        case '/': case '%':
          if (b === 0) throw new ShellError(s.trim() + ': division by 0 (error token is "' + toks[i - 1] + '")');
          return op === '/' ? Math.trunc(a / b) : a % b;
        case '**': return Math.pow(a, b);
        case '<': return +(a < b); case '>': return +(a > b); case '<=': return +(a <= b); case '>=': return +(a >= b);
        case '==': return +(a === b); case '!=': return +(a !== b);
        case '&&': return +(a && b); case '||': return +(a || b);
        case '&': return a & b; case '|': return a | b; case '^': return a ^ b; case '<<': return a << b; case '>>': return a >> b;
      }
      return 0;
    }
    function expr(minPrec) {
      var left = unary();
      while (i < toks.length) {
        var op = toks[i];
        if (op === '?' && minPrec === 0) {
          i++;
          var a = expr(0);
          if (toks[i++] !== ':') fail(toks[i - 1]);
          var b = expr(0);
          left = left ? a : b;
          continue;
        }
        var prec = BIN_PREC[op];
        if (!prec || prec < minPrec) break;
        i++;
        left = apply(op, left, expr(op === '**' ? prec : prec + 1));
      }
      return left;
    }
    if (!toks.length) return 0;
    var result = expr(0);
    if (i < toks.length) fail(toks[i]);
    return Math.trunc(result);
  }

  /* ------------------------------------------------------------------ executor */

  function syntaxMessage(frame, e) {
    if (frame.shell === 'bash') return e.incomplete ? 'bash: syntax error: unexpected end of file' : 'bash: ' + e.message;
    if (frame.shell === 'dash') return frame.prefix() + 'Syntax error: ' + (e.incomplete ? 'end of file unexpected' : '"' + e.token + '" unexpected');
    return 'sh: syntax error: ' + (e.incomplete ? 'unexpected end of file' : 'unexpected "' + e.token + '"');
  }
  function parseFor(src, ex) {
    try { return { ast: parse(src, { aliases: ex.frame.aliases }) }; }
    catch (e) {
      if (e && (e.syntax || e.incomplete)) { writeErr(ex, syntaxMessage(ex.frame, e)); return { code: 2 }; }
      throw e;
    }
  }
  async function runSource(src, ex, opts) {
    var r = parseFor(src, ex);
    if (!r.ast) return r.code;
    (r.ast.warnings || []).forEach(function (w) { writeErr(ex, ex.frame.prefix() + 'warning: ' + w); });
    try { return await execList(r.ast, ex); }
    catch (e) {
      if (opts && opts.catchExit && e && e.exitSignal) return e.code;
      if (e && e.loopSignal) return 0;
      throw e;
    }
  }
  async function commandSubst(src, ex) {
    var sink = new BufferSink();
    var child = Object.assign({}, ex, { frame: ex.frame.fork(), fds: { 1: sink, 2: ex.fds[2] }, stdin: null });
    var code = await runSource(src, child, { catchExit: true });
    ex.frame.status = code;
    ex.substStatus = code;
    return sink.text().replace(/\n+$/, '');
  }
  async function runCaptured(cmdline, ex, opts) {
    var sink = new BufferSink(), errSink = opts && opts.captureErr ? sink : ex.fds[2];
    var child = Object.assign({}, ex, { frame: ex.frame.fork(), fds: { 1: sink, 2: errSink }, stdin: opts && opts.stdin != null ? opts.stdin : null });
    var code = await runSource(String(cmdline), child, { catchExit: true });
    return { code: code, stdout: sink.text() };
  }
  var procCounter = 62;
  async function procSubst(p, ex) {
    var r = await runCaptured(p.src, ex);
    procCounter = procCounter >= 99 ? 63 : procCounter + 1;
    var path = '/dev/fd/' + procCounter;
    ex.frame.fs.makeDir('/dev/fd', { parents: true, user: null });
    ex.frame.fs.writeFile(path, r.stdout, { user: null, mode: 0o666 });
    return path;
  }

  async function execList(list, ex) {
    var code = ex.frame.status;
    for (var i = 0; i < list.items.length; i++) {
      if (ex.proc.interrupted) return 130;
      var item = list.items[i];
      if (item.bg) code = ex.term.startJob(item.node, ex);
      else code = await execAndOr(item.node, ex);
      ex.frame.status = code;
    }
    return code;
  }
  async function execAndOr(node, ex) {
    var code = await execPipeline(node.first, ex);
    ex.frame.status = code;
    for (var i = 0; i < node.rest.length; i++) {
      if (ex.proc.interrupted) return 130;
      var r = node.rest[i];
      if ((r.op === '&&' && code !== 0) || (r.op === '||' && code === 0)) continue;
      code = await execPipeline(r.node, ex);
      ex.frame.status = code;
    }
    return code;
  }
  async function execPipeline(node, ex) {
    var cmds = node.commands, code;
    if (cmds.length === 1) code = await execCommand(cmds[0], ex);
    else {
      var input = ex.stdin;
      for (var i = 0; i < cmds.length; i++) {
        var last = i === cmds.length - 1, pipe = last ? null : new BufferSink();
        var sub = Object.assign({}, ex, { stdin: input, stdinCursor: i === 0 ? ex.stdinCursor : { pos: 0 }, fds: { 1: last ? ex.fds[1] : pipe, 2: cmds[i].pipeErr ? pipe : ex.fds[2] } });
        if (!last) sub.frame = ex.frame.fork();
        code = await execCommand(cmds[i], sub);
        input = pipe ? pipe.text() : null;
      }
    }
    if (ex.proc.interrupted) return 130;
    return node.negate ? (code === 0 ? 1 : 0) : code;
  }
  async function execCommand(cmd, ex) {
    if (cmd.type === 'simple') return execSimple(cmd, ex);
    var r = await applyRedirs(cmd.redirs, ex);
    if (!r.ok) return 1;
    try {
      switch (cmd.type) {
        case 'for': return await execFor(cmd, r.ex);
        case 'while': return await execWhile(cmd, r.ex);
        case 'if': return await execIf(cmd, r.ex);
        case 'group': return await execList(cmd.body, r.ex);
        case 'subshell': {
          var sub = Object.assign({}, r.ex, { frame: r.ex.frame.fork() });
          try { return await execList(cmd.body, sub); } catch (e) { if (e && e.exitSignal) return e.code; throw e; }
        }
      }
      return 0;
    } finally { closeRedirs(r); }
  }
  async function execFor(node, ex) {
    var items = [];
    if (node.words) { for (var w = 0; w < node.words.length; w++) Array.prototype.push.apply(items, await expandWord(node.words[w], ex)); }
    else items = ex.frame.args.slice();
    var code = 0;
    for (var i = 0; i < items.length; i++) {
      if (ex.proc.interrupted) return 130;
      ex.frame.setVar(node.name, items[i]);
      try { code = await execList(node.body, ex); }
      catch (e) {
        if (!e || !e.loopSignal) throw e;
        if (e.n > 1) { e.n--; throw e; }
        if (e.kind === 'break') break;
      }
      if (i % 20 === 19) await ex.term.yieldTurn();
    }
    return code;
  }
  var HEADLESS_LOOP_LIMIT = 500;
  async function execWhile(node, ex) {
    var code = 0;
    for (var n = 1; ; n++) {
      if (ex.proc.interrupted) return 130;
      if (n > HEADLESS_LOOP_LIMIT && !ex.term.realtime) return code;
      if (n % 20 === 0) await ex.term.yieldTurn();
      var c = await execList(node.cond, ex);
      if (ex.proc.interrupted) return 130;
      if ((c === 0) === !!node.until) break;
      try { code = await execList(node.body, ex); }
      catch (e) {
        if (!e || !e.loopSignal) throw e;
        if (e.n > 1) { e.n--; throw e; }
        if (e.kind === 'break') break;
      }
    }
    return code;
  }
  async function execIf(node, ex) {
    for (var i = 0; i < node.clauses.length; i++) {
      var c = await execList(node.clauses[i].cond, ex);
      if (ex.proc.interrupted) return 130;
      if (c === 0) return execList(node.clauses[i].body, ex);
    }
    return node.elseBody ? execList(node.elseBody, ex) : 0;
  }
  async function execSimple(node, ex) {
    var f = ex.frame, argv = [], assigns = [];
    ex.substStatus = null;
    try {
      for (var i = 0; i < node.words.length; i++) Array.prototype.push.apply(argv, await expandWord(node.words[i], ex));
      for (var j = 0; j < node.assigns.length; j++) assigns.push([node.assigns[j].name, await expandToString(node.assigns[j].value, ex)]);
    } catch (e) {
      if (e && e.shellError) { writeErr(ex, f.prefix() + e.message); return e.code; }
      throw e;
    }
    if (ex.proc.interrupted) return 130;
    if (!argv.length) {
      assigns.forEach(function (a) { f.setVar(a[0], a[1]); });
      var r0 = await applyRedirs(node.redirs, ex);
      if (!r0.ok) return 1;
      closeRedirs(r0);
      return ex.substStatus != null ? ex.substStatus : 0;
    }
    var r = await applyRedirs(node.redirs, ex);
    if (!r.ok) return 1;
    try { return await dispatch(argv, r.ex, { assigns: assigns, src: node.src }); }
    finally { closeRedirs(r); }
  }

  function redirError(f, target, code, input) {
    var msg = ERRNO[code] || code;
    if (f.shell === 'bash') return 'bash: ' + target + ': ' + msg;
    if (f.shell === 'dash') {
      if (input) return f.prefix() + 'cannot open ' + target + ': ' + (code === 'ENOENT' ? 'No such file' : msg);
      return f.prefix() + 'cannot create ' + target + ': ' + (code === 'ENOENT' ? 'Directory nonexistent' : msg);
    }
    return input ? "sh: can't open '" + target + "': " + msg : "sh: can't create " + target + ': ' + msg;
  }
  function openSink(target, append, ex) {
    if (target === '/dev/null') return { sink: NULL_SINK };
    if (target === '/dev/stdout') return { sink: ex.fds[1] };
    if (target === '/dev/stderr') return { sink: ex.fds[2] };
    var view = ex.frame.fsView(), res;
    if (append) res = view.exists(target) ? (view.isDir(target) ? { ok: false, code: 'EISDIR' } : { ok: true }) : view.writeFile(target, '', {});
    else res = view.writeFile(target, '', {});
    if (!res.ok) return { error: res.code };
    return { sink: new FileSink(view, view.resolve(target)), file: true };
  }
  async function applyRedirs(redirs, ex) {
    if (!redirs || !redirs.length) return { ok: true, ex: ex, opened: [] };
    var f = ex.frame, fds = { 1: ex.fds[1], 2: ex.fds[2] }, stdin = ex.stdin, opened = [], stdinChanged = false;
    for (var i = 0; i < redirs.length; i++) {
      var r = redirs[i], op = r.op;
      try {
        if (op === '<<' || op === '<<-') { stdin = r.heredoc.expand ? await expandHeredoc(r.heredoc.body, ex) : r.heredoc.body; stdinChanged = true; continue; }
        var fields = await expandWord(r.target, ex);
        if (fields.length !== 1) { writeErr(ex, f.prefix() + r.raw + ': ambiguous redirect'); return { ok: false }; }
        var target = fields[0];
        if (op === '<<<') { stdin = target + '\n'; stdinChanged = true; continue; }
        if (op === '<') {
          stdinChanged = true;
          if (target === '/dev/null') { stdin = ''; continue; }
          var rd = f.fsView().readFile(target);
          if (!rd.ok) { writeErr(ex, redirError(f, target, rd.code, true)); return { ok: false }; }
          stdin = rd.data;
          continue;
        }
        if (op === '<&' || op === '<>') continue;
        var fd = r.fd != null ? r.fd : 1;
        if (op === '>&' && /^\d+$/.test(target)) { if (fds[+target]) fds[fd] = fds[+target]; continue; }
        if (op === '>&' && target === '-') { fds[fd] = NULL_SINK; continue; }
        var both = op === '&>' || op === '&>>' || (op === '>&' && r.fd == null);
        var opened1 = openSink(target, op === '>>' || op === '&>>', ex);
        if (opened1.error) { writeErr(ex, redirError(f, target, opened1.error, false)); return { ok: false }; }
        opened.push(opened1.sink);
        if (both) { fds[1] = opened1.sink; fds[2] = opened1.sink; }
        else if (fd === 1 || fd === 2) fds[fd] = opened1.sink;
      } catch (e) {
        if (e && e.shellError) { writeErr(ex, f.prefix() + e.message); return { ok: false }; }
        throw e;
      }
    }
    var next = Object.assign({}, ex, { fds: fds, stdin: stdin });
    if (stdinChanged) next.stdinCursor = { pos: 0 };
    return { ok: true, ex: next, opened: opened };
  }
  function closeRedirs(r) { if (r && r.opened) r.opened.forEach(function (s) { if (s.flush) s.flush(); }); }

  function notFoundMessage(f, name) {
    if (f.shell === 'bash') return 'bash: ' + name + ': command not found';
    if (f.shell === 'dash') return f.prefix() + name + ': not found';
    return 'sh: ' + name + ': not found';
  }
  function pathErrorMessage(f, name, code) {
    return f.prefix() + name + ': ' + (ERRNO[code] || code);
  }

  async function dispatch(argv, ex, info) {
    var f = ex.frame, name = argv[0];
    info = info || {};
    var res = f.resolve(name);
    if (res.notFound) {
      writeErr(ex, notFoundMessage(f, name));
      ex.term.logCommand({ argv: argv, src: info.src, code: 127, frame: f });
      return 127;
    }
    if (res.error) {
      writeErr(ex, pathErrorMessage(f, name, res.error));
      var ecode = res.error === 'ENOENT' ? 127 : 126;
      ex.term.logCommand({ argv: argv, src: info.src, code: ecode, frame: f });
      return ecode;
    }
    if (f.onExec) f.onExec(argv, ex, res);
    var code;
    if (res.script) code = await runScriptFile(res.script, argv, ex);
    else {
      var cargv = res.path ? [res.name].concat(argv.slice(1)) : argv;
      var ctx = makeCtx(cargv, ex, info);
      try { code = await res.handler(ctx); }
      catch (e) {
        if (e && (e.exitSignal || e.loopSignal)) throw e;
        if (e && e.shellError) { writeErr(ex, f.prefix() + e.message); code = e.code; }
        else if (e && e.kubectl && typeof e.text === 'string') { writeErr(ex, e.text); code = typeof e.code === 'number' ? e.code : 1; }
        else {
          writeErr(ex, name + ': internal error: ' + ((e && e.message) || e));
          if (ex.term.world) ex.term.world.lastError = e;
          code = 1;
        }
      }
    }
    code = normalizeCode(code);
    ex.term.logCommand({ argv: argv, src: info.src, code: code, frame: f });
    return code;
  }
  function normalizeCode(code) {
    if (code == null) return 0;
    if (typeof code === 'boolean') return code ? 0 : 1;
    var n = Number(code);
    return isNaN(n) ? 1 : ((n % 256) + 256) % 256;
  }
  async function runScriptFile(path, argv, ex) {
    var rd = ex.frame.fsView().readFile(path);
    if (!rd.ok) { writeErr(ex, pathErrorMessage(ex.frame, argv[0], rd.code)); return 126; }
    var child = ex.frame.fork({ args: argv.slice(1), argv0: argv[0] });
    return runSource(rd.data.replace(/^#![^\n]*\n?/, ''), Object.assign({}, ex, { frame: child }), { catchExit: true });
  }

  function makeCtx(argv, ex, info) {
    var f = ex.frame, term = ex.term, world = term.world, proc = ex.proc;
    var out = ex.fds[1], err = ex.fds[2];
    var env = Object.assign({}, f.env);
    (info.assigns || []).forEach(function (a) { env[a[0]] = a[1]; });
    var ctx = {
      argv: argv.slice(),
      args: argv.slice(1),
      stdin: ex.stdin == null ? null : ex.stdinCursor ? ex.stdin.slice(ex.stdinCursor.pos) : ex.stdin,
      out: function (x) { if (!proc.dead) emitTo(out, x); },
      err: function (x) { if (!proc.dead) emitTo(err, x); },
      write: function (t) { if (!proc.dead && t != null && t !== '') out.writeRaw(String(t)); },
      writeErr: function (t) { if (!proc.dead && t != null && t !== '') err.writeRaw(String(t)); },
      world: world,
      cluster: world ? world.cluster : null,
      fs: f.fsView(),
      env: env,
      cwd: f.cwd,
      session: term.sessionFor(ex),
      isTTY: !!out.isTTY,
      sleep: function (ms) { return proc.sleep(ms); },
      waitForInterrupt: function () { return proc.waitForInterrupt(); },
      edit: function (o) { return term.edit(o, ex); },
      read: function (p, o) { return term.read(p, o, ex); },
      live: function () { return term.live(ex); },
      run: function (cmdline, o) { return runCaptured(cmdline, ex, o); },
      source: f.source,
      user: f.user,
      hostname: f.hostname,
      home: f.home,
      inContainer: f.kind === 'container',
      view: f.view,
      flavor: f.userland,
      shellName: f.shell,
      src: info.src || argv.join(' '),
      shell: {
        ex: ex, frame: f, term: term, proc: proc, assigns: info.assigns || [],
        exec: function (av, o) { return execArgv(av, ex, o); },
        run: function (src, o) { return runIn(src, ex, o); },
        prefix: function () { return f.prefix(); },
      },
    };
    Object.defineProperty(ctx, 'interrupted', { get: function () { return proc.interrupted; }, enumerable: true });
    return ctx;
  }
  /* Run an argv directly (no parsing): xargs, sudo, env, watch, timeout. o = { stdin, frame, fds, env } */
  async function execArgv(argv, ex, o) {
    o = o || {};
    var sub = Object.assign({}, ex, {
      stdin: o.stdin !== undefined ? o.stdin : ex.stdin,
      frame: o.frame || ex.frame,
      fds: o.fds || ex.fds,
      proc: o.proc || ex.proc,
    });
    var assigns = o.env ? Object.keys(o.env).map(function (k) { return [k, o.env[k]]; }) : [];
    return dispatch(argv, sub, { assigns: assigns, src: argv.join(' ') });
  }
  /* Run shell source in the current frame (source, eval) or a forked one. o = { fork, stdin, fds, frame, catchExit } */
  async function runIn(src, ex, o) {
    o = o || {};
    var sub = Object.assign({}, ex, {
      frame: o.frame || (o.fork ? ex.frame.fork(o.frameOver) : ex.frame),
      stdin: o.stdin !== undefined ? o.stdin : ex.stdin,
      fds: o.fds || ex.fds,
    });
    return runSource(String(src), sub, { catchExit: o.catchExit !== false });
  }

  KS.shell = {
    toText: toText, seg: seg, splitLines: splitLines, escapeRe: escapeRe, byteLength: byteLength,
    normalizePath: normalizePath, resolvePath: resolvePath, expandHome: expandHome, dirname: dirname, basename: basename, displayPath: displayPath,
    b64encode: b64encode, b64decode: b64decode, utf8Bytes: utf8Bytes, utf8Decode: utf8Decode,
    ERRNO: ERRNO, fsErr: fsErr, errCodeFromMessage: errCodeFromMessage,
    FS: FS, RawFs: RawFs, FsView: FsView, globRegex: globRegex, globSource: globSource, globPaths: globPaths, hasGlob: hasGlob,
    Lexer: Lexer, parse: parse, isComplete: isComplete, lexParts: lexParts,
    Incomplete: Incomplete, SyntaxErr: SyntaxErr, ShellError: ShellError, ExitSignal: ExitSignal, LoopSignal: LoopSignal,
    TermSink: TermSink, BufferSink: BufferSink, FileSink: FileSink, NULL_SINK: NULL_SINK, emitTo: emitTo,
    Frame: Frame, PATH_DIRS: PATH_DIRS, BINARY_MARK: BINARY_MARK,
    runSource: runSource, runCaptured: runCaptured, execArgv: execArgv, dispatch: dispatch, makeCtx: makeCtx,
    execList: execList, execAndOr: execAndOr, applyRedirs: applyRedirs,
    expandString: expandString, expandWord: expandWord, evalArith: evalArith, syntaxMessage: syntaxMessage,
    notFoundMessage: notFoundMessage, normalizeCode: normalizeCode, HEADLESS_LOOP_LIMIT: HEADLESS_LOOP_LIMIT,
  };
})();
