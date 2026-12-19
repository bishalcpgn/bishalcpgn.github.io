/* builtins.js: owner shell. Host and in-container commands: shell built-ins, coreutils-style file
 * and text tools, sed/awk/jq subsets, system info, editors, network clients (curl, wget, nc,
 * nslookup, dig, ping), package managers and redis-cli. Host output follows Ubuntu 24.04 (GNU);
 * Alpine/BusyBox containers get BusyBox output. See docs/authoring.md §5. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var SH = KS.shell;
  var seg = SH.seg, toText = SH.toText;

  /* ------------------------------------------------------------------ registration and helpers */

  var USAGE = {};
  function reg(name, handler, meta) {
    meta = Object.assign({ builtin: true, owner: 'shell' }, meta || {});
    if (meta.usage) USAGE[name] = meta.usage;
    KS.commands.register(name, function (ctx) {
      if (ctx.args[0] === '--help' && meta.usage && !meta.ownHelp) {
        ctx.out('Usage: ' + meta.usage);
        if (meta.summary) ctx.out(meta.summary + '.');
        return 0;
      }
      return handler(ctx);
    }, meta);
  }
  function builtin(name, handler, summary, extra) {
    reg(name, handler, Object.assign({ shellBuiltin: true, summary: summary }, extra || {}));
  }
  function isBB(ctx) { return ctx.flavor === 'busybox'; }
  function P(ctx) { return ctx.shell.prefix(); }
  function ERR(code) { return SH.ERRNO[code] || code; }
  function padL(s, n) { s = String(s); while (s.length < n) s = ' ' + s; return s; }
  function padR(s, n) { s = String(s); while (s.length < n) s += ' '; return s; }
  function toLines(text) {
    if (!text) return [];
    var l = String(text).split('\n');
    if (l[l.length - 1] === '') l.pop();
    return l;
  }
  function joinLines(lines) { return lines.length ? lines.join('\n') + '\n' : ''; }
  function flushMicrotasks(n) {
    var p = Promise.resolve();
    for (var i = 0; i < (n || 20); i++) p = p.then(function () {});
    return p;
  }
  function now(ctx) { return ctx.cluster && typeof ctx.cluster.now === 'function' ? ctx.cluster.now() : 0; }

  var GNU_FILE_ERR = {
    open: function (c, p, m) { return c + ': ' + p + ': ' + m; },
    read: function (c, p, m) { return c + ": cannot open '" + p + "' for reading: " + m; },
    access: function (c, p, m) { return c + ": cannot access '" + p + "': " + m; },
    remove: function (c, p, m) { return c + ": cannot remove '" + p + "': " + m; },
    rmdir: function (c, p, m) { return c + ": failed to remove '" + p + "': " + m; },
    mkdir: function (c, p, m) { return c + ': cannot create directory \u2018' + p + '\u2019: ' + m; },
    stat: function (c, p, m) { return c + ": cannot stat '" + p + "': " + m; },
    create: function (c, p, m) { return c + ": cannot create regular file '" + p + "': " + m; },
    touch: function (c, p, m) { return c + ": cannot touch '" + p + "': " + m; },
    sortread: function (c, p, m) { return c + ': cannot read: ' + p + ': ' + m; },
    sed: function (c, p, m) { return c + ": can't read " + p + ': ' + m; },
    opendir: function (c, p, m) { return c + ": cannot open directory '" + p + "': " + m; },
  };
  var BB_FILE_ERR = {
    open: function (c, p, m) { return c + ": can't open '" + p + "': " + m; },
    access: function (c, p, m) { return c + ': ' + p + ': ' + m; },
    remove: function (c, p, m) { return c + ": can't remove '" + p + "': " + m; },
    rmdir: function (c, p, m) { return c + ": '" + p + "': " + m; },
    mkdir: function (c, p, m) { return c + ": can't create directory '" + p + "': " + m; },
    stat: function (c, p, m) { return c + ": can't stat '" + p + "': " + m; },
    create: function (c, p, m) { return c + ": can't create '" + p + "': " + m; },
    touch: function (c, p, m) { return c + ': ' + p + ': ' + m; },
    opendir: function (c, p, m) { return c + ': ' + p + ': ' + m; },
  };
  function ferr(ctx, cmd, kind, path, code) {
    var table = isBB(ctx) ? BB_FILE_ERR : GNU_FILE_ERR;
    return (table[kind] || table.open)(cmd, path, ERR(code));
  }
  function usageError(ctx, cmd, msg, code) {
    ctx.err(cmd + ': ' + msg);
    if (isBB(ctx)) ctx.err('BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: ' + cmd + (USAGE[cmd] ? ' ' + USAGE[cmd].replace(/^\S+\s*/, '') : ' [OPTIONS]'));
    else ctx.err("Try '" + cmd + " --help' for more information.");
    return code == null ? 1 : code;
  }

  /* GNU-style option parsing. spec: { short, arg, long: { name: 'flag'|'arg'|'optional' }, alias, multi, stopAtFirst, numeric } */
  function getopt(ctx, cmd, args, spec, exitCode) {
    var opts = {}, rest = [], shortFlags = spec.short || '', shortArgs = spec.arg || '', longs = spec.long || {}, alias = spec.alias || {};
    var bb = isBB(ctx);
    function set(key, v) {
      key = alias[key] || key;
      if (spec.multi && spec.multi.indexOf(key) >= 0) (opts[key] = opts[key] || []).push(v);
      else opts[key] = v;
    }
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '--') { rest = rest.concat(args.slice(i + 1)); break; }
      if (a.length > 2 && a.slice(0, 2) === '--') {
        var eq = a.indexOf('='), name = eq > 0 ? a.slice(2, eq) : a.slice(2), val = eq > 0 ? a.slice(eq + 1) : undefined;
        var kind = longs[name];
        if (kind === undefined) {
          var cands = Object.keys(longs).filter(function (k) { return k.indexOf(name) === 0; });
          if (cands.length === 1) { name = cands[0]; kind = longs[name]; }
        }
        if (kind === undefined) return { error: usageError(ctx, cmd, bb ? 'unrecognized option: ' + a.slice(2) : "unrecognized option '" + a + "'", exitCode) };
        if (kind === 'arg' && val === undefined) {
          if (i + 1 >= args.length) return { error: usageError(ctx, cmd, "option '--" + name + "' requires an argument", exitCode) };
          val = args[++i];
        } else if (kind === 'flag' && val !== undefined) return { error: usageError(ctx, cmd, "option '--" + name + "' doesn't allow an argument", exitCode) };
        set(name, kind === 'flag' ? true : val === undefined ? true : val);
        continue;
      }
      if (a.length > 1 && a[0] === '-' && !(spec.numeric && /^-\d/.test(a))) {
        for (var j = 1; j < a.length; j++) {
          var c = a[j];
          if (shortArgs.indexOf(c) >= 0) {
            var v = a.slice(j + 1);
            if (!v) {
              if (i + 1 >= args.length) return { error: usageError(ctx, cmd, bb ? 'option requires an argument: ' + c : "option requires an argument -- '" + c + "'", exitCode) };
              v = args[++i];
            }
            set(c, v);
            break;
          }
          if (shortFlags.indexOf(c) >= 0) { set(c, true); continue; }
          return { error: usageError(ctx, cmd, bb ? 'unrecognized option: ' + c : "invalid option -- '" + c + "'", exitCode) };
        }
        continue;
      }
      rest.push(a);
      if (spec.stopAtFirst) { rest = rest.concat(args.slice(i + 1)); break; }
    }
    return { opts: opts, rest: rest };
  }
  function readArg(ctx, file, cmd, kind) {
    if (file === '-') return { ok: true, data: ctx.stdin || '' };
    var r = ctx.fs.readFile(file);
    if (!r.ok) { ctx.err(ferr(ctx, cmd, kind || 'open', file, r.code)); return null; }
    return r;
  }
  function interpretEscapes(s, echoMode) {
    var out = '', map = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', E: '\x1b', '\\': '\\' };
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (c !== '\\' || i + 1 >= s.length) { out += c; continue; }
      var n = s[i + 1];
      if (n === 'c') return { text: out, stop: true };
      if (map[n] !== undefined) { out += map[n]; i++; continue; }
      if (n === '0' && echoMode) {
        var m0 = /^[0-7]{0,3}/.exec(s.slice(i + 2));
        out += String.fromCharCode(parseInt(m0[0] || '0', 8)); i += 1 + m0[0].length; continue;
      }
      if (/[0-7]/.test(n) && !echoMode) {
        var m1 = /^[0-7]{1,3}/.exec(s.slice(i + 1));
        out += String.fromCharCode(parseInt(m1[0], 8)); i += m1[0].length; continue;
      }
      if (n === 'x') {
        var mx = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2));
        if (mx) { out += String.fromCharCode(parseInt(mx[0], 16)); i += 1 + mx[0].length; continue; }
      }
      out += c;
    }
    return { text: out };
  }
  function canExec(st, user) {
    if (!user || user.uid === 0) return st.type === 'dir' || !!(st.mode & 0o111);
    if (st.uid === user.uid) return !!(st.mode & 0o100);
    if (st.gid === user.gid || (user.groups || []).indexOf(st.gid) >= 0) return !!(st.mode & 0o010);
    return !!(st.mode & 0o001);
  }
  function quoteShell(v) { return "'" + String(v).replace(/'/g, "'\\''") + "'"; }

  /* ------------------------------------------------------------------ shell built-ins */

  var SHELL_ONLY = { cd: 1, export: 1, unset: 1, alias: 1, unalias: 1, exit: 1, logout: 1, jobs: 1, fg: 1, bg: 1, wait: 1, source: 1, '.': 1,
    type: 1, set: 1, shopt: 1, eval: 1, history: 1, read: 1, ':': 1, break: 1, continue: 1, complete: 1, command: 1, umask: 1, hash: 1,
    ulimit: 1, times: 1, return: 1, declare: 1, local: 1, builtin: 1, exec: 1, pushd: 1, popd: 1, dirs: 1, disown: 1, compgen: 1 };
  var BASH_BUILTINS = Object.assign({ echo: 1, printf: 1, pwd: 1, kill: 1, test: 1, '[': 1, true: 1, false: 1, help: 1 }, SHELL_ONLY);
  var KEYWORDS = { if: 1, then: 1, else: 1, elif: 1, fi: 1, for: 1, while: 1, until: 1, do: 1, done: 1, in: 1, case: 1, esac: 1, '{': 1, '}': 1, '!': 1, time: 1, '[[': 1, ']]': 1, function: 1, select: 1 };

  function cdError(ctx, target, code) {
    if (ctx.shellName === 'bash') ctx.err('bash: cd: ' + target + ': ' + ERR(code));
    else if (ctx.shellName === 'dash') ctx.err(P(ctx) + "cd: can't cd to " + target);
    else ctx.err("sh: cd: can't cd to " + target + ': ' + ERR(code));
    return ctx.shellName === 'dash' ? 2 : 1;
  }
  function changeDir(ctx, target) {
    var f = ctx.shell.frame, abs = ctx.fs.resolve(target), st = ctx.fs.stat(abs);
    if (!st) return cdError(ctx, target, 'ENOENT');
    if (st.type !== 'dir') return cdError(ctx, target, 'ENOTDIR');
    if (!canExec(st, ctx.user)) return cdError(ctx, target, 'EACCES');
    var old = f.cwd;
    f.cwd = abs;
    f.setVar('OLDPWD', old, true);
    f.setVar('PWD', abs, true);
    return 0;
  }
  builtin('cd', function (ctx) {
    var f = ctx.shell.frame, args = ctx.args.filter(function (a) { return a !== '-L' && a !== '-P' && a !== '--'; });
    if (args.length > 1 && ctx.shellName === 'bash') { ctx.err('bash: cd: too many arguments'); return 1; }
    var target = args[0];
    if (target === undefined) target = f.getVar('HOME') || f.home;
    if (target === '') return 0;
    if (target === '-') {
      var old = f.getVar('OLDPWD');
      if (!old) { ctx.err(P(ctx) + 'cd: OLDPWD not set'); return 1; }
      var c = changeDir(ctx, old);
      if (!c) ctx.out(f.cwd);
      return c;
    }
    return changeDir(ctx, target);
  }, 'Change the current directory', { usage: 'cd [-L|[-P [-e]] [-@]] [dir]' });
  builtin('pushd', function (ctx) {
    var f = ctx.shell.frame, prev = f.cwd, target = ctx.args[0] || prev;
    var c = changeDir(ctx, target);
    if (c) return c;
    f.dirStack.unshift(prev);
    ctx.out([f.cwd].concat(f.dirStack).map(function (d) { return SH.displayPath(d, f.home); }).join(' '));
    return 0;
  }, 'Add a directory to the directory stack');
  builtin('popd', function (ctx) {
    var f = ctx.shell.frame;
    if (!f.dirStack.length) { ctx.err(P(ctx) + 'popd: directory stack empty'); return 1; }
    var c = changeDir(ctx, f.dirStack.shift());
    if (!c) ctx.out([f.cwd].concat(f.dirStack).map(function (d) { return SH.displayPath(d, f.home); }).join(' '));
    return c;
  }, 'Remove a directory from the directory stack');
  builtin('pwd', function (ctx) { ctx.out(ctx.shell.frame.cwd); return 0; }, 'Print the current directory', { usage: 'pwd [-LP]' });

  builtin('echo', function (ctx) {
    var args = ctx.args.slice(), newline = true, escapes = ctx.shellName === 'dash';
    while (args.length && /^-[neE]+$/.test(args[0])) {
      if (ctx.shellName === 'dash' && args[0] !== '-n') break;
      var fl = args.shift();
      for (var i = 1; i < fl.length; i++) {
        if (fl[i] === 'n') newline = false;
        else if (fl[i] === 'e') escapes = true;
        else if (fl[i] === 'E') escapes = false;
      }
    }
    var text = args.join(' ');
    if (escapes) { var r = interpretEscapes(text, true); text = r.text; if (r.stop) newline = false; }
    ctx.write(text + (newline ? '\n' : ''));
    return 0;
  }, 'Print arguments', { usage: 'echo [-neE] [arg ...]', ownHelp: true });

  /* printf formatting shared by printf, awk and jq @sh-free paths */
  function parseIntArg(a, onError) {
    if (a === undefined || a === '') return 0;
    var s = String(a).trim();
    if (/^['"]./.test(s)) return s.charCodeAt(1);
    var m = /^[-+]?(0[xX][0-9a-fA-F]+|0[0-7]*|\d+)/.exec(s);
    if (!m) { onError(a); return 0; }
    if (m[0].length !== s.length) onError(a);
    var t = m[0], sign = 1;
    if (t[0] === '-' || t[0] === '+') { if (t[0] === '-') sign = -1; t = t.slice(1); }
    return sign * (/^0[xX]/.test(t) ? parseInt(t, 16) : /^0\d/.test(t) ? parseInt(t, 8) : parseInt(t, 10));
  }
  function parseFloatArg(a, onError) {
    if (a === undefined || a === '') return 0;
    var n = Number(String(a).trim());
    if (isNaN(n)) { var m = /^[-+]?\d*\.?\d+(e[-+]?\d+)?/i.exec(String(a).trim()); onError(a); return m ? Number(m[0]) : 0; }
    return n;
  }
  function fmtG(n, prec) {
    if (prec === 0) prec = 1;
    if (n === 0) return '0';
    var exp = Math.floor(Math.log10(Math.abs(n)));
    if (exp < -4 || exp >= prec) {
      var s = n.toExponential(prec - 1).replace(/\.?0+e/, 'e');
      return s.replace(/e([+-])(\d)$/, 'e$10$2');
    }
    return n.toFixed(Math.max(0, prec - 1 - exp)).replace(/\.?0+$/, '').replace(/^-0$/, '0');
  }
  function formatOne(conv, flags, width, prec, arg, onError) {
    var s, num, neg;
    switch (conv) {
      case 's': s = arg === undefined ? '' : String(arg); if (prec != null) s = s.slice(0, prec); break;
      case 'b': s = interpretEscapes(arg === undefined ? '' : String(arg), true).text; break;
      case 'c': s = arg === undefined ? '' : String(arg).charAt(0); break;
      case 'd': case 'i': case 'u':
        num = Math.trunc(parseIntArg(arg, onError));
        neg = num < 0;
        s = String(Math.abs(num));
        if (prec != null) while (s.length < prec) s = '0' + s;
        s = (neg ? '-' : flags.indexOf('+') >= 0 ? '+' : flags.indexOf(' ') >= 0 ? ' ' : '') + s;
        break;
      case 'o': case 'x': case 'X':
        num = Math.trunc(parseIntArg(arg, onError));
        s = (num >>> 0).toString(conv === 'o' ? 8 : 16);
        if (conv === 'X') s = s.toUpperCase();
        if (flags.indexOf('#') >= 0 && num) s = (conv === 'o' ? '0' : conv === 'x' ? '0x' : '0X') + s;
        break;
      case 'f': case 'F': case 'e': case 'E': case 'g': case 'G':
        num = parseFloatArg(arg, onError);
        var p = prec == null ? 6 : prec;
        s = conv === 'f' || conv === 'F' ? num.toFixed(p) : conv === 'e' || conv === 'E' ? num.toExponential(p).replace(/e([+-])(\d)$/, 'e$10$2') : fmtG(num, p);
        if (conv === 'E' || conv === 'G') s = s.toUpperCase();
        if (num >= 0 && flags.indexOf('+') >= 0) s = '+' + s;
        break;
      default: s = '';
    }
    if (width != null && s.length < width) {
      if (flags.indexOf('-') >= 0) s = padR(s, width);
      else if (flags.indexOf('0') >= 0 && /[diuoxXfFeEgG]/.test(conv)) {
        var sign = /^[-+ ]/.test(s) ? s[0] : '';
        s = sign + padL(s.slice(sign.length), width - sign.length).replace(/ /g, '0');
      } else s = padL(s, width);
    }
    return s;
  }
  function formatPrintf(fmt, args, onError) {
    var out = '', ai = 0;
    onError = onError || function () {};
    for (var pass = 0; pass < 10000; pass++) {
      var used = false;
      for (var i = 0; i < fmt.length; i++) {
        var c = fmt[i];
        if (c === '\\') {
          var e = interpretEscapes(fmt.slice(i, i + 5), false);
          var m0 = /^\\(?:[0-7]{1,3}|x[0-9a-fA-F]{1,2}|.)/.exec(fmt.slice(i));
          if (m0) {
            var r = interpretEscapes(m0[0], false);
            if (r.stop) return { text: out, stop: true };
            out += r.text;
            i += m0[0].length - 1;
            continue;
          }
          out += e.text;
          continue;
        }
        if (c !== '%') { out += c; continue; }
        var m = /^%([-+ 0#]*)(\*|\d+)?(?:\.(\*|\d*))?([sbcdiuoxXfFeEgG%])/.exec(fmt.slice(i));
        if (!m) { out += c; continue; }
        i += m[0].length - 1;
        if (m[4] === '%') { out += '%'; continue; }
        var width = m[2] === '*' ? parseIntArg(args[ai++], onError) : m[2] ? +m[2] : null;
        var prec = m[3] === '*' ? parseIntArg(args[ai++], onError) : m[3] != null ? (m[3] === '' ? 0 : +m[3]) : null;
        var arg = args[ai];
        if (ai < args.length) { ai++; used = true; }
        out += formatOne(m[4], m[1], width, prec, arg, onError);
      }
      if (!used || ai >= args.length) break;
    }
    return { text: out };
  }
  builtin('printf', function (ctx) {
    var args = ctx.args.slice(), varName = null, code = 0;
    if (args[0] === '-v') { varName = args[1]; args = args.slice(2); }
    if (args[0] === '--') args.shift();
    if (!args.length) { ctx.err(P(ctx) + 'printf: usage: printf [-v var] format [arguments]'); return 2; }
    var res = formatPrintf(args[0], args.slice(1), function (a) {
      ctx.err(P(ctx) + 'printf: ' + a + ': invalid number');
      code = 1;
    });
    if (varName) ctx.shell.frame.setVar(varName, res.text);
    else ctx.write(res.text);
    return code;
  }, 'Format and print data', { usage: 'printf [-v var] format [arguments]', ownHelp: true });

  function listExports(ctx) {
    var env = ctx.shell.frame.env;
    Object.keys(env).sort().forEach(function (k) {
      var v = env[k];
      if (ctx.shellName === 'bash') ctx.out('declare -x ' + k + '="' + String(v).replace(/(["\\$`])/g, '\\$1') + '"');
      else ctx.out('export ' + k + '=' + quoteShell(v));
    });
  }
  builtin('export', function (ctx) {
    var f = ctx.shell.frame, code = 0, unexport = false;
    if (!ctx.args.length || (ctx.args.length === 1 && ctx.args[0] === '-p')) { listExports(ctx); return 0; }
    ctx.args.forEach(function (a) {
      if (a === '-n') { unexport = true; return; }
      if (a === '-p' || a === '-f' || a === '--') return;
      var m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=([\s\S]*))?$/.exec(a);
      if (!m) { ctx.err(P(ctx) + 'export: `' + a + "': not a valid identifier"); code = 1; return; }
      if (unexport) { var v = f.env[m[1]]; delete f.env[m[1]]; if (v !== undefined) f.locals[m[1]] = v; return; }
      var value = m[2] !== undefined ? m[2] : f.getVar(m[1]);
      if (value !== undefined) f.setVar(m[1], value, true);
    });
    return code;
  }, 'Set environment variables for commands you run');
  builtin('unset', function (ctx) {
    var code = 0;
    ctx.args.forEach(function (a) {
      if (a === '-v' || a === '-f') return;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) { ctx.err(P(ctx) + 'unset: `' + a + "': not a valid identifier"); code = 1; return; }
      ctx.shell.frame.unsetVar(a);
    });
    return code;
  }, 'Remove a variable');
  function fmtAlias(ctx, k, v) { return (ctx.shellName === 'bash' ? 'alias ' : '') + k + '=' + quoteShell(v); }
  builtin('alias', function (ctx) {
    var f = ctx.shell.frame, code = 0, args = ctx.args.filter(function (a) { return a !== '-p'; });
    if (!args.length) { Object.keys(f.aliases).sort().forEach(function (k) { ctx.out(fmtAlias(ctx, k, f.aliases[k])); }); return 0; }
    args.forEach(function (a) {
      var eq = a.indexOf('=');
      if (eq > 0) { f.aliases[a.slice(0, eq)] = a.slice(eq + 1); return; }
      if (f.aliases[a] != null) ctx.out(fmtAlias(ctx, a, f.aliases[a]));
      else { ctx.err(P(ctx) + 'alias: ' + a + ': not found'); code = 1; }
    });
    return code;
  }, 'Define or list command aliases (alias k=kubectl)');
  builtin('unalias', function (ctx) {
    var f = ctx.shell.frame, code = 0;
    if (!ctx.args.length) { ctx.err(P(ctx) + 'unalias: usage: unalias [-a] name [name ...]'); return 2; }
    ctx.args.forEach(function (a) {
      if (a === '-a') { Object.keys(f.aliases).forEach(function (k) { delete f.aliases[k]; }); return; }
      if (f.aliases[a] == null) { ctx.err(P(ctx) + 'unalias: ' + a + ': not found'); code = 1; return; }
      delete f.aliases[a];
    });
    return code;
  }, 'Remove an alias');
  builtin('exit', function (ctx) {
    var a = ctx.args[0], code = ctx.shell.frame.status;
    if (a !== undefined) {
      if (!/^[-+]?\d+$/.test(a)) { ctx.err(P(ctx) + 'exit: ' + a + ': numeric argument required'); code = 2; }
      else code = ((+a % 256) + 256) % 256;
    }
    throw new SH.ExitSignal(code);
  }, 'Leave the current shell (container shells return to the host)');
  builtin('logout', function (ctx) {
    if (ctx.shell.term.frames.length > 1) throw new SH.ExitSignal(ctx.shell.frame.status);
    ctx.err(P(ctx) + "logout: not login shell: use `exit'");
    return 1;
  }, 'Leave a login shell');
  builtin('jobs', function (ctx) {
    var term = ctx.shell.term, l = ctx.args.indexOf('-l') >= 0, p = ctx.args.indexOf('-p') >= 0;
    term.jobs.forEach(function (j) { ctx.out(p ? String(j.pid) : term.jobLine(j, { amp: true, pid: l })); });
    term.jobs = term.jobs.filter(function (j) { return !j.notify; });
    return 0;
  }, 'List background jobs');
  var SIGNAL_NAMES = { HUP: 1, INT: 2, QUIT: 3, KILL: 9, USR1: 10, USR2: 12, TERM: 15, CONT: 18, STOP: 19 };
  function normSignal(s) {
    if (s == null) return null;
    s = String(s).toUpperCase().replace(/^SIG/, '');
    if (/^\d+$/.test(s)) { for (var k in SIGNAL_NAMES) if (SIGNAL_NAMES[k] === +s) return k; return null; }
    return SIGNAL_NAMES[s] ? s : null;
  }
  builtin('kill', async function (ctx) {
    var args = ctx.args.slice(), sig = 'TERM', term = ctx.shell.term, code = 0;
    if (!args.length) { ctx.err(P(ctx) + 'kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]'); return 2; }
    if (args[0] === '-l' || args[0] === '-L') {
      ctx.out(' 1) SIGHUP\t 2) SIGINT\t 3) SIGQUIT\t 4) SIGILL\t 5) SIGTRAP\n 6) SIGABRT\t 7) SIGBUS\t 8) SIGFPE\t 9) SIGKILL\t10) SIGUSR1\n11) SIGSEGV\t12) SIGUSR2\t13) SIGPIPE\t14) SIGALRM\t15) SIGTERM\n16) SIGSTKFLT\t17) SIGCHLD\t18) SIGCONT\t19) SIGSTOP\t20) SIGTSTP');
      return 0;
    }
    if (args[0] === '-s' || args[0] === '-n') { sig = normSignal(args[1]); args = args.slice(2); }
    else if (/^-./.test(args[0]) && args[0] !== '--') { sig = normSignal(args[0].slice(1)); args.shift(); }
    if (!sig) { ctx.err(P(ctx) + 'kill: ' + (ctx.args[1] || ctx.args[0]).replace(/^-/, '') + ': invalid signal specification'); return 1; }
    var killed = [];
    args.forEach(function (spec) {
      var job = term.findJob(spec);
      if (job && !job.finished) {
        job.proc.interrupt(sig === 'INT' ? 'INT' : sig === 'KILL' ? 'KILL' : 'TERM');
        job.proc.dead = true;
        killed.push(job.promise);
        return;
      }
      if (spec[0] === '%') { ctx.err(P(ctx) + 'kill: ' + spec + ': no such job'); code = 1; return; }
      if (!/^\d+$/.test(spec)) { ctx.err(P(ctx) + 'kill: ' + spec + ': arguments must be process or job IDs'); code = 1; return; }
      var view = ctx.view, procs = view && typeof view.processes === 'function' ? view.processes() : [];
      if (procs.some(function (p) { return +p.pid === +spec; })) {
        if (ctx.cluster && ctx.cluster.emit) ctx.cluster.emit('runtime', { type: 'signal', namespace: ctx.source.namespace, pod: ctx.source.pod, container: view.containerName, pid: +spec, signal: sig, user: ctx.user.name, command: 'kill ' + spec });
        return;
      }
      if (ctx.shellName === 'bash') ctx.err('bash: kill: (' + spec + ') - No such process');
      else ctx.err("sh: can't kill pid " + spec + ': No such process');
      code = 1;
    });
    if (killed.length) await Promise.race([Promise.all(killed), flushMicrotasks(100)]);
    return code;
  }, 'Send a signal to a job or process (kill %1)');
  builtin('fg', async function (ctx) {
    var term = ctx.shell.term, spec = ctx.args[0], job = term.findJob(spec || '%+');
    if (!job || job.finished) { ctx.err(P(ctx) + 'fg: ' + (spec || 'current') + ': no such job'); return 1; }
    ctx.out(job.cmd);
    var off = ctx.shell.proc.onInterrupt(function () { job.proc.interrupt('INT'); });
    if (!ctx.world.realtime) {
      job.proc.background = false;
      await Promise.race([job.promise, flushMicrotasks(200)]);
      if (!job.finished) job.proc.interrupt('INT');
    }
    var code = await job.promise;
    off();
    term.jobs = term.jobs.filter(function (j) { return j !== job; });
    return code;
  }, 'Bring a background job to the foreground');
  builtin('bg', function (ctx) {
    var job = ctx.shell.term.findJob(ctx.args[0] || '%+');
    if (!job) { ctx.err(P(ctx) + 'bg: ' + (ctx.args[0] || 'current') + ': no such job'); return 1; }
    ctx.err(P(ctx) + 'bg: job ' + job.id + ' already in background');
    return 0;
  }, 'Resume a job in the background');
  builtin('wait', async function (ctx) {
    var term = ctx.shell.term, world = ctx.world;
    var jobs = ctx.args.length ? ctx.args.map(function (a) { return term.findJob(a); }).filter(Boolean) : term.jobs.slice();
    if (!world.realtime) {
      for (var n = 0; n < 1000; n++) {
        await flushMicrotasks(50);
        if (jobs.every(function (j) { return j.finished; })) break;
        var t = world._nextTimer();
        if (!t) break;
        if (!(await ctx.sleep(Math.max(1, t.at - now(ctx))))) return 130;
      }
    } else await Promise.race([Promise.all(jobs.map(function (j) { return j.promise; })), ctx.waitForInterrupt()]);
    var last = jobs[jobs.length - 1];
    return last && last.finished ? last.code : 0;
  }, 'Wait for background jobs to finish');
  function looksLikeCompletion(text) { return /\bcomplete\s+-[A-Za-z]|__start_\w+|_init_completion|\bcompdef\b/.test(text); }
  async function sourceCmd(ctx) {
    var file = ctx.args[0], name = ctx.argv[0];
    if (!file) {
      ctx.err(P(ctx) + name + ': filename argument required');
      ctx.err(name + ': usage: ' + name + ' filename [arguments]');
      return 2;
    }
    var r = ctx.fs.readFile(file);
    if (!r.ok) { ctx.err(P(ctx) + file + ': ' + ERR(r.code)); return 1; }
    if (looksLikeCompletion(r.data)) return 0;
    var f = ctx.shell.frame, saved = f.args;
    if (ctx.args.length > 1) f.args = ctx.args.slice(1);
    try { return await ctx.shell.run(r.data, { frame: f, catchExit: false }); }
    finally { f.args = saved; }
  }
  builtin('source', sourceCmd, 'Run commands from a file in the current shell');
  builtin('.', sourceCmd, 'Run commands from a file in the current shell');

  var BIN_DIRS = { kubectl: '/usr/local/bin', minikube: '/usr/local/bin', helm: '/usr/local/bin', trivy: '/usr/bin', cosign: '/usr/local/bin',
    kyverno: '/usr/local/bin', argocd: '/usr/local/bin', docker: '/usr/bin', git: '/usr/bin', crictl: '/usr/bin', falco: '/usr/bin' };
  function commandPath(ctx, name) {
    var meta = KS.commands.meta(name) || {};
    if (ctx.inContainer || ctx.shell.frame.kind !== 'host') {
      if (ctx.flavor === 'busybox') return (/^(wget|nc|nslookup|free|top|watch|which|less|diff|unzip|xargs|tee|tr|cut|sort|uniq|wc|head|tail|seq|base64|expr|timeout|nproc|realpath|readlink|basename|dirname|du|find|awk)$/.test(name) ? '/usr/bin/' : '/bin/') + name;
      if (/^(redis-cli|redis-server|curl|wget|apt|apt-get|dpkg|nslookup|dig|jq)$/.test(name)) return '/usr/bin/' + name;
      return '/usr/bin/' + name;
    }
    if (BIN_DIRS[name]) return BIN_DIRS[name] + '/' + name;
    if (!meta.builtin) return '/usr/local/bin/' + name;
    return '/usr/bin/' + name;
  }
  function describeCommand(ctx, n, mode) {
    var f = ctx.shell.frame;
    if (f.aliases[n] != null) return { kind: 'alias', text: mode === 'v' ? 'alias ' + n + '=' + quoteShell(f.aliases[n]) : n + ' is aliased to `' + f.aliases[n] + "'" };
    if (KEYWORDS[n]) return { kind: 'keyword', text: mode === 'v' ? n : n + ' is a shell keyword' };
    var meta = KS.commands.meta(n);
    if (meta && meta.shellBuiltin && (SHELL_ONLY[n] || BASH_BUILTINS[n])) return { kind: 'builtin', text: mode === 'v' ? n : n + ' is a shell builtin' };
    var r = f.resolve(n);
    if (!r.notFound && !r.error) { var p = r.path || commandPath(ctx, n); return { kind: 'file', text: mode === 'v' ? p : n + ' is ' + p }; }
    return null;
  }
  builtin('type', function (ctx) {
    var code = 0, t = ctx.args.indexOf('-t') >= 0;
    ctx.args.filter(function (a) { return a[0] !== '-'; }).forEach(function (n) {
      var d = describeCommand(ctx, n);
      if (d) ctx.out(t ? d.kind : d.text);
      else { if (!t) ctx.err(P(ctx) + 'type: ' + n + ': not found'); code = 1; }
    });
    return code;
  }, 'Show how a command name is interpreted');
  builtin('command', async function (ctx) {
    var args = ctx.args.slice();
    if (args[0] === '-v' || args[0] === '-V') {
      var mode = args.shift() === '-v' ? 'v' : 'V', code = 0;
      args.forEach(function (n) { var d = describeCommand(ctx, n, mode === 'v' ? 'v' : null); if (d) ctx.out(d.text); else code = 1; });
      return code;
    }
    if (args[0] === '-p') args.shift();
    if (!args.length) return 0;
    return ctx.shell.exec(args);
  }, 'Run a command, bypassing aliases (command -v NAME locates it)');
  builtin('set', function (ctx) {
    var f = ctx.shell.frame;
    if (!ctx.args.length) {
      var all = Object.assign({}, f.env, f.locals);
      Object.keys(all).sort().forEach(function (k) { ctx.out(k + '=' + (/[^A-Za-z0-9_\/.:,@%+=-]/.test(all[k]) ? quoteShell(all[k]) : all[k])); });
      return 0;
    }
    if (ctx.args[0] === '--') { f.args = ctx.args.slice(1); return 0; }
    ctx.args.forEach(function (a) { if (/^[-+]/.test(a)) f.meta['set' + a] = true; });
    return 0;
  }, 'Set shell options (set -e) or list variables');
  ['shopt', 'complete', 'compgen', 'hash', 'disown', 'builtin', 'declare', 'local'].forEach(function (n) {
    builtin(n, function (ctx) {
      if (n === 'hash' && !ctx.args.length) { ctx.out('hash: hash table empty'); return 0; }
      if ((n === 'declare' || n === 'local') && ctx.args.length) {
        ctx.args.forEach(function (a) { var m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a); if (m) ctx.shell.frame.setVar(m[1], m[2], false); });
      }
      if (n === 'builtin' && ctx.args.length) return ctx.shell.exec(ctx.args);
      return 0;
    }, 'Shell option and completion settings', { hidden: true });
  });
  builtin('umask', function (ctx) { ctx.out(ctx.user.uid === 0 ? '0022' : '0002'); return 0; }, 'Show the file creation mask', { hidden: true });
  builtin('ulimit', function (ctx) { ctx.out(ctx.args.indexOf('-n') >= 0 ? '1048576' : 'unlimited'); return 0; }, 'Show resource limits', { hidden: true });
  builtin('eval', function (ctx) {
    return ctx.shell.run(ctx.args.join(' '), { frame: ctx.shell.frame, catchExit: false });
  }, 'Run arguments as a shell command');
  builtin('exec', function (ctx) {
    if (!ctx.args.length) return 0;
    return ctx.shell.exec(ctx.args);
  }, 'Run a command in place of the shell', { hidden: true });
  builtin('history', function (ctx) {
    var h = ctx.shell.term.history;
    if (ctx.args[0] === '-c') { h.length = 0; return 0; }
    var n = /^\d+$/.test(ctx.args[0] || '') ? +ctx.args[0] : h.length;
    for (var i = Math.max(0, h.length - n); i < h.length; i++) ctx.out(padL(i + 1, 5) + '  ' + h[i]);
    return 0;
  }, 'Show command history (!! repeats the last command)');
  builtin('read', async function (ctx) {
    var args = ctx.args.slice(), raw = false, prompt = '', secret = false, names = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-r') raw = true;
      else if (a === '-s') secret = true;
      else if (a === '-p') prompt = args[++i] || '';
      else if (a === '-t' || a === '-n' || a === '-d' || a === '-u') i++;
      else if (/^-[rs]+$/.test(a)) { raw = raw || a.indexOf('r') >= 0; secret = secret || a.indexOf('s') >= 0; }
      else names.push(a);
    }
    var ex = ctx.shell.ex, line;
    if (ex.stdin != null) {
      var cur = ex.stdinCursor || (ex.stdinCursor = { pos: 0 });
      var rest = ex.stdin.slice(cur.pos);
      if (!rest.length) return 1;
      var nl = rest.indexOf('\n');
      line = nl >= 0 ? rest.slice(0, nl) : rest;
      cur.pos += nl >= 0 ? nl + 1 : rest.length;
    } else {
      if (!ctx.world.realtime) return 1;
      line = await ctx.read(prompt, { secret: secret });
    }
    if (!raw) line = line.replace(/\\(.)/g, '$1');
    if (!names.length) names = ['REPLY'];
    var parts = names.length === 1 ? [line.replace(/^[ \t]+|[ \t]+$/g, '')] : line.trim().split(/[ \t]+/);
    names.forEach(function (n, k) { ctx.shell.frame.setVar(n, k === names.length - 1 ? parts.slice(k).join(' ') : (parts[k] || '')); });
    return 0;
  }, 'Read a line into a variable');
  builtin('true', function () { return 0; }, 'Do nothing, successfully');
  builtin(':', function () { return 0; }, 'Do nothing, successfully', { hidden: true });
  builtin('false', function () { return 1; }, 'Do nothing, unsuccessfully');
  builtin('break', function (ctx) { throw new SH.LoopSignal('break', +(ctx.args[0] || 1)); }, 'Exit a loop', { hidden: true });
  builtin('continue', function (ctx) { throw new SH.LoopSignal('continue', +(ctx.args[0] || 1)); }, 'Next loop iteration', { hidden: true });

  /* test / [ */
  function testEval(ctx, args, name) {
    var i = 0;
    function intOf(s) {
      if (!/^\s*[-+]?\d+\s*$/.test(s)) throw new SH.ShellError(name + ': ' + s + ': integer expression expected', 2);
      return parseInt(s, 10);
    }
    function unary(op, a) {
      if (op === '-z') return a === '';
      if (op === '-n') return a !== '';
      if (op === '-t') return false;
      var st = ctx.fs.stat(a);
      switch (op) {
        case '-e': case '-a': return !!st;
        case '-f': return !!st && st.type === 'file';
        case '-d': return !!st && st.type === 'dir';
        case '-s': return !!st && st.size > 0;
        case '-r': return !!st;
        case '-w': return !!st && (ctx.user.uid === 0 || st.uid === ctx.user.uid);
        case '-x': return !!st && canExec(st, ctx.user);
        case '-L': case '-h': return !!st && st.type === 'link';
        case '-b': case '-c': case '-p': case '-S': return false;
      }
      return null;
    }
    var BIN = { '=': 1, '==': 1, '!=': 1, '<': 1, '>': 1, '-eq': 1, '-ne': 1, '-lt': 1, '-le': 1, '-gt': 1, '-ge': 1, '-nt': 1, '-ot': 1 };
    function binary(a, op, b) {
      switch (op) {
        case '=': case '==': return a === b;
        case '!=': return a !== b;
        case '<': return a < b;
        case '>': return a > b;
        case '-eq': return intOf(a) === intOf(b);
        case '-ne': return intOf(a) !== intOf(b);
        case '-lt': return intOf(a) < intOf(b);
        case '-le': return intOf(a) <= intOf(b);
        case '-gt': return intOf(a) > intOf(b);
        case '-ge': return intOf(a) >= intOf(b);
        case '-nt': case '-ot': return false;
      }
      return false;
    }
    function primary() {
      var a = args[i];
      if (a === '!') { i++; return !primary(); }
      if (a === '(') { i++; var v = orExpr(); if (args[i] === ')') i++; return v; }
      if (i + 2 < args.length + 0 && BIN[args[i + 1]] && i + 2 <= args.length - 1) { i += 3; return binary(a, args[i - 2], args[i - 1]); }
      if (/^-[a-zA-Z]$/.test(a) && i + 1 < args.length) { var u = unary(a, args[i + 1]); if (u !== null) { i += 2; return u; } }
      if (/^-[a-zA-Z]$/.test(a) && i + 1 >= args.length && args.length > 1) throw new SH.ShellError(name + ': ' + a + ': unary operator expected', 2);
      i++;
      return a !== undefined && a !== '';
    }
    function andExpr() { var v = primary(); while (args[i] === '-a') { i++; var r = primary(); v = v && r; } return v; }
    function orExpr() { var v = andExpr(); while (args[i] === '-o') { i++; var r = andExpr(); v = v || r; } return v; }
    if (!args.length) return false;
    var result = orExpr();
    if (i < args.length) throw new SH.ShellError(name + ': too many arguments', 2);
    return result;
  }
  function testCmd(ctx) {
    var name = ctx.argv[0], args = ctx.args.slice();
    if (name === '[') {
      if (args[args.length - 1] !== ']') { ctx.err(P(ctx) + "[: missing `]'"); return 2; }
      args.pop();
    }
    try { return testEval(ctx, args, name) ? 0 : 1; }
    catch (e) { if (e && e.shellError) { ctx.err(P(ctx) + e.message); return 2; } throw e; }
  }
  builtin('test', testCmd, 'Evaluate a conditional expression', { hidden: true });
  builtin('[', testCmd, 'Evaluate a conditional expression', { hidden: true });

  /* sh / bash: -c scripts, script files, piped scripts and interactive nested shells */
  async function shellCmd(ctx) {
    var name = SH.basename(ctx.argv[0]), f = ctx.shell.frame;
    var flavor = name === 'bash' ? 'bash' : name === 'ash' || f.userland === 'busybox' ? 'ash' : 'dash';
    var args = ctx.args.slice(), script = null, hasScript = false, file = null, pos = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '--') { i++; break; }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) { hasScript = true; script = args[i + 1]; pos = args.slice(i + 2); i = args.length; break; }
      if (a === '-o' || a === '+o') { i++; continue; }
      if (/^[-+][a-zA-Z]+$/.test(a) || a === '--login' || a === '--norc' || a === '--noprofile') continue;
      break;
    }
    if (!hasScript && i < args.length) { file = args[i]; pos = args.slice(i + 1); }
    var child = f.fork({ shell: flavor, argv0: hasScript ? (pos[0] || name) : (file || name), args: hasScript ? pos.slice(1) : pos });
    if (hasScript) {
      if (script === undefined) { ctx.err(name + ': -c: option requires an argument'); return 2; }
      return ctx.shell.run(script, { frame: child, catchExit: true });
    }
    if (file) {
      var r = ctx.fs.readFile(file);
      if (!r.ok) {
        if (flavor === 'dash') ctx.err('sh: 0: cannot open ' + file + ': No such file');
        else ctx.err(name + ': ' + file + ': ' + ERR(r.code));
        return flavor === 'dash' ? 2 : 127;
      }
      return ctx.shell.run(r.data.replace(/^#![^\n]*\n?/, ''), { frame: child, catchExit: true });
    }
    if (ctx.stdin != null) return ctx.shell.run(ctx.stdin, { frame: child, catchExit: true, stdin: '' });
    child.interactive = true;
    child.tty = f.tty;
    child.lineNo = 0;
    child.env.SHLVL = String((+f.env.SHLVL || 1) + 1);
    if (flavor !== f.shell) child.colorPrompt = false;
    return ctx.shell.term.pushFrame(child);
  }
  ['sh', 'bash', 'ash', 'dash'].forEach(function (n) { reg(n, shellCmd, { summary: n === 'bash' ? 'Start a nested bash shell, or run a script (bash -c)' : 'Run a POSIX shell (sh -c "commands")', hidden: n === 'ash' || n === 'dash' }); });

  /* ------------------------------------------------------------------ files */

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function joinPath(dir, name) { return dir === '/' ? '/' + name : String(dir).replace(/\/+$/, '') + '/' + name; }
  function cmpName(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
  function modeString(st) {
    var t = st.type === 'dir' ? 'd' : st.type === 'link' ? 'l' : '-', m = st.mode, chars = 'rwxrwxrwx', s = '';
    for (var i = 0; i < 9; i++) s += (m & (1 << (8 - i))) ? chars[i] : '-';
    if (m & 0o4000) s = s.slice(0, 2) + (s[2] === 'x' ? 's' : 'S') + s.slice(3);
    if (m & 0o2000) s = s.slice(0, 5) + (s[5] === 'x' ? 's' : 'S') + s.slice(6);
    if (m & 0o1000) s = s.slice(0, 8) + (s[8] === 'x' ? 't' : 'T');
    return t + s;
  }
  function lsDate(ms, nowMs) {
    var d = new Date(ms), recent = Math.abs(nowMs - ms) < 15778476000;
    return MONTHS[d.getUTCMonth()] + ' ' + padL(d.getUTCDate(), 2) + ' ' + (recent ? pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) : ' ' + d.getUTCFullYear());
  }
  function humanSize(n) {
    if (n < 1024) return String(n);
    var units = ['K', 'M', 'G', 'T'], v = n, u = -1;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
    if (v < 10) { var r = Math.ceil(v * 10) / 10; return (r >= 10 ? String(Math.ceil(v)) : r.toFixed(1)) + units[u]; }
    return String(Math.ceil(v)) + units[u];
  }
  function lsClass(name, st) {
    if (st.type === 'dir') return 'blue bold';
    if (st.type === 'link') return 'cyan bold';
    if (st.mode & 0o111) return 'green bold';
    if (/\.(tar|tgz|gz|zip|bz2|xz|deb|rpm|7z)$/.test(name)) return 'red bold';
    return null;
  }
  function columnize(items, width) {
    var n = items.length, best = null;
    if (!n) return [];
    for (var cols = Math.min(n, Math.max(1, Math.floor(width / 3))); cols >= 1; cols--) {
      var rows = Math.ceil(n / cols), real = Math.ceil(n / rows), widths = [];
      for (var c = 0; c < real; c++) {
        var w = 0;
        for (var r = 0; r < rows; r++) { var k = c * rows + r; if (k < n) w = Math.max(w, items[k].len); }
        widths.push(w);
      }
      var total = widths.reduce(function (a, b) { return a + b; }, 0) + 2 * (real - 1);
      if (total <= width || cols === 1) { best = { rows: rows, cols: real, widths: widths }; break; }
    }
    var lines = [];
    for (var row = 0; row < best.rows; row++) {
      var line = [];
      for (var col = 0; col < best.cols; col++) {
        var idx = col * best.rows + row;
        if (idx >= n) continue;
        line = line.concat(items[idx].segs);
        if (col < best.cols - 1 && (col + 1) * best.rows + row < n) line.push(seg(new Array(best.widths[col] - items[idx].len + 3).join(' ')));
      }
      lines.push(line);
    }
    return lines;
  }
  reg('ls', function (ctx) {
    var g = getopt(ctx, 'ls', ctx.args, {
      short: 'aAlhrtS1dRFpngGCxiU',
      long: { all: 'flag', 'almost-all': 'flag', color: 'optional', colour: 'optional', 'human-readable': 'flag', reverse: 'flag', recursive: 'flag',
        directory: 'flag', classify: 'optional', 'group-directories-first': 'flag', 'full-time': 'flag', 'numeric-uid-gid': 'flag' },
      alias: { all: 'a', 'almost-all': 'A', 'human-readable': 'h', reverse: 'r', recursive: 'R', directory: 'd', classify: 'F', colour: 'color', 'numeric-uid-gid': 'n' },
    }, 2);
    if (g.error != null) return g.error;
    var o = g.opts, bb = isBB(ctx), nowMs = now(ctx), code = 0, blocks = [];
    var cm = o.color === true ? 'always' : (o.color || 'never');
    var color = !bb && (cm === 'always' || ((cm === 'auto' || cm === 'tty' || cm === 'if-tty') && ctx.isTTY));
    var long = o.l || o.n || o.g, oneCol = o['1'] || (!ctx.isTTY && !o.C);
    var targets = g.rest.length ? g.rest : ['.'], files = [], dirs = [];
    targets.forEach(function (t) {
      var st = ctx.fs.stat(t);
      if (!st) { ctx.err(ferr(ctx, 'ls', 'access', t, 'ENOENT')); code = 2; return; }
      if (st.type === 'dir' && !o.d) dirs.push({ name: t, path: t, st: st }); else files.push({ name: t, path: t, st: st });
    });
    function sorted(list) {
      if (o.U) return list;
      list.sort(function (a, b) {
        if (o.t) return (b.st.mtime - a.st.mtime) || cmpName(a.name, b.name);
        if (o.S) return (b.st.size - a.st.size) || cmpName(a.name, b.name);
        return cmpName(a.name, b.name);
      });
      if (o.r) list.reverse();
      return list;
    }
    function decorate(e) {
      var suffix = '';
      if (o.F || o.p) { if (e.st.type === 'dir') suffix = '/'; else if (o.F && (e.st.mode & 0o111)) suffix = '*'; }
      var cls = color ? lsClass(e.name, e.st) : null;
      return { segs: cls ? [seg(e.name, cls)].concat(suffix ? [seg(suffix)] : []) : [seg(e.name + suffix)], len: e.name.length + suffix.length };
    }
    function longLines(list) {
      var rows = list.map(function (e) {
        return { e: e, mode: modeString(e.st), nlink: String(e.st.nlink), owner: o.n ? String(e.st.uid) : e.st.owner,
          group: o.n ? String(e.st.gid) : e.st.group, size: o.h ? humanSize(e.st.size) : String(e.st.size), date: lsDate(e.st.mtime, nowMs) };
      });
      var w = { n: 1, o: 1, g: 1, s: 1 };
      rows.forEach(function (r) { w.n = Math.max(w.n, r.nlink.length); w.o = Math.max(w.o, r.owner.length); w.g = Math.max(w.g, r.group.length); w.s = Math.max(w.s, r.size.length); });
      return rows.map(function (r) {
        var head = bb ? padR(r.mode, 10) + ' ' + padL(r.nlink, 4) + ' ' + padR(r.owner, 8) + ' ' + padR(r.group, 8) + ' ' + padL(r.size, 9) + ' ' + r.date + ' '
          : r.mode + ' ' + padL(r.nlink, w.n) + ' ' + (o.g ? '' : padR(r.owner, w.o) + ' ') + (o.G ? '' : padR(r.group, w.g) + ' ') + padL(r.size, w.s) + ' ' + r.date + ' ';
        return [seg(head)].concat(decorate(r.e).segs);
      });
    }
    function render(list, withTotal) {
      if (long) {
        var out = [];
        if (withTotal) {
          var kb = list.reduce(function (s, e) { return s + (e.st.type === 'dir' ? 4 : Math.ceil(e.st.size / 4096) * 4); }, 0);
          out.push('total ' + (o.h ? humanSize(kb * 1024) : kb));
        }
        return out.concat(longLines(list));
      }
      if (oneCol) return list.map(function (e) { return decorate(e).segs; });
      return columnize(list.map(decorate), ctx.cols || 80);
    }
    function listDir(path) {
      var r = ctx.fs.readdir(path);
      if (!r.ok) { ctx.err(ferr(ctx, 'ls', 'opendir', path, r.code)); code = 2; return null; }
      var list = r.entries.filter(function (n) { return o.a || o.A || n[0] !== '.'; }).map(function (n) {
        var p = joinPath(path, n);
        return { name: n, path: p, st: ctx.fs.stat(p) || { type: 'file', size: 0, mode: 0o644, nlink: 1, owner: 'root', group: 'root', uid: 0, gid: 0, mtime: 0 } };
      });
      if (o.a) list.push({ name: '.', path: path, st: ctx.fs.stat(path) }, { name: '..', path: path + '/..', st: ctx.fs.stat(path + '/..') || ctx.fs.stat(path) });
      return sorted(list);
    }
    if (files.length) blocks.push({ lines: render(sorted(files), false) });
    var headers = targets.length > 1 || !!o.R || files.length > 0;
    var queue = sorted(dirs);
    while (queue.length) {
      var d = queue.shift(), list = listDir(d.path);
      if (!list) continue;
      blocks.push({ header: headers ? d.name + ':' : null, lines: render(list, true) });
      if (o.R) {
        var subs = list.filter(function (e) { return e.st.type === 'dir' && e.name !== '.' && e.name !== '..'; })
          .map(function (e) { return { name: d.name === '/' ? '/' + e.name : d.name.replace(/\/$/, '') + '/' + e.name, path: e.path, st: e.st }; });
        queue = subs.concat(queue);
      }
    }
    blocks.forEach(function (b, i) {
      if (i) ctx.out('');
      if (b.header) ctx.out(b.header);
      b.lines.forEach(function (l) { ctx.out(l); });
    });
    return code;
  }, { summary: 'List directory contents', usage: 'ls [OPTION]... [FILE]...' });

  reg('cat', function (ctx) {
    var g = getopt(ctx, 'cat', ctx.args, { short: 'nbEAsTvu', long: { number: 'flag', 'number-nonblank': 'flag', 'show-ends': 'flag', 'show-all': 'flag', 'squeeze-blank': 'flag', 'show-tabs': 'flag' },
      alias: { number: 'n', 'number-nonblank': 'b', 'show-ends': 'E', 'show-all': 'A', 'squeeze-blank': 's', 'show-tabs': 'T' } });
    if (g.error != null) return g.error;
    var o = g.opts, code = 0, n = 0;
    (g.rest.length ? g.rest : ['-']).forEach(function (f) {
      if (f !== '-' && ctx.fs.isDir(f)) { ctx.err(isBB(ctx) ? 'cat: read error: Is a directory' : 'cat: ' + f + ': Is a directory'); code = 1; return; }
      var r = readArg(ctx, f, 'cat');
      if (!r) { code = 1; return; }
      var data = r.data;
      if (o.n || o.b || o.E || o.A || o.T || o.s) {
        var lines = data.split('\n'), endNl = data.endsWith('\n'), out = [], prevBlank = false;
        if (endNl) lines.pop();
        lines.forEach(function (l) {
          if (o.s && l === '' && prevBlank) return;
          prevBlank = l === '';
          var blank = l === '';
          if (o.T || o.A) l = l.replace(/\t/g, '^I');
          if (o.E || o.A) l += '$';
          if (o.b ? !blank : o.n) l = padL(++n, 6) + '\t' + l;
          out.push(l);
        });
        data = out.join('\n') + (endNl ? '\n' : '');
      }
      ctx.write(data);
    });
    return code;
  }, { summary: 'Print files', usage: 'cat [OPTION]... [FILE]...' });
  ['less', 'more'].forEach(function (n) {
    reg(n, function (ctx) {
      var files = ctx.args.filter(function (a) { return a[0] !== '-' && a[0] !== '+'; }), code = 0;
      if (!files.length) { if (ctx.stdin != null) ctx.write(ctx.stdin); else { ctx.err('Missing filename ("' + n + ' --help" for help)'); return 1; } }
      files.forEach(function (f) {
        if (ctx.fs.isDir(f)) { ctx.err(f + ' is a directory'); code = 1; return; }
        var r = ctx.fs.readFile(f);
        if (!r.ok) { ctx.err(f + ': ' + ERR(r.code)); code = 1; return; }
        ctx.write(r.data);
      });
      return code;
    }, { summary: 'View a file (prints it in this terminal)' });
  });
  reg('touch', function (ctx) {
    var g = getopt(ctx, 'touch', ctx.args, { short: 'acmh', arg: 'dtr', long: { 'no-create': 'flag', date: 'arg' }, alias: { 'no-create': 'c', date: 'd' } });
    if (g.error != null) return g.error;
    if (!g.rest.length) return usageError(ctx, 'touch', 'missing file operand', 1);
    var code = 0;
    g.rest.forEach(function (f) {
      if (ctx.fs.stat(f)) { ctx.fs.touch(f); return; }
      if (g.opts.c) return;
      var r = ctx.fs.writeFile(f, '', { append: true });
      if (!r.ok) { ctx.err(ferr(ctx, 'touch', 'touch', f, r.code)); code = 1; }
    });
    return code;
  }, { summary: 'Create an empty file or update its time', usage: 'touch [OPTION]... FILE...' });
  reg('mkdir', function (ctx) {
    var g = getopt(ctx, 'mkdir', ctx.args, { short: 'pv', arg: 'm', long: { parents: 'flag', verbose: 'flag', mode: 'arg' }, alias: { parents: 'p', verbose: 'v', mode: 'm' } });
    if (g.error != null) return g.error;
    if (!g.rest.length) return usageError(ctx, 'mkdir', 'missing operand', 1);
    var code = 0, mode = g.opts.m && /^[0-7]+$/.test(g.opts.m) ? parseInt(g.opts.m, 8) : undefined;
    g.rest.forEach(function (d) {
      if (g.opts.p && g.opts.v) {
        var parts = d.split('/').filter(Boolean), cur = d[0] === '/' ? '' : '';
        parts.forEach(function (p, i) {
          cur = (i === 0 ? (d[0] === '/' ? '/' : '') : cur + '/') + p;
          if (!ctx.fs.exists(cur)) { var r1 = ctx.fs.makeDir(cur, { mode: mode }); if (r1.ok) ctx.out("mkdir: created directory '" + cur + "'"); }
        });
        if (!ctx.fs.isDir(d)) { ctx.err(ferr(ctx, 'mkdir', 'mkdir', d, 'EACCES')); code = 1; }
        return;
      }
      var r = ctx.fs.makeDir(d, { parents: !!g.opts.p, mode: mode });
      if (!r.ok) { ctx.err(ferr(ctx, 'mkdir', 'mkdir', d, r.code)); code = 1; return; }
      if (g.opts.v) ctx.out("mkdir: created directory '" + d + "'");
    });
    return code;
  }, { summary: 'Create directories (-p creates parents)', usage: 'mkdir [OPTION]... DIRECTORY...' });
  reg('rm', async function (ctx) {
    var g = getopt(ctx, 'rm', ctx.args, { short: 'rRfivdI', long: { recursive: 'flag', force: 'flag', interactive: 'optional', verbose: 'flag', dir: 'flag', 'no-preserve-root': 'flag', 'preserve-root': 'optional' },
      alias: { recursive: 'r', force: 'f', verbose: 'v', dir: 'd' } });
    if (g.error != null) return g.error;
    var o = g.opts, rec = o.r || o.R, code = 0;
    if (!g.rest.length) { if (o.f) return 0; return usageError(ctx, 'rm', 'missing operand', 1); }
    for (var i = 0; i < g.rest.length; i++) {
      var t = g.rest[i], abs = ctx.fs.resolve(t);
      if (abs === '/' && rec && !o['no-preserve-root']) {
        ctx.err("rm: it is dangerous to operate recursively on '/'");
        ctx.err('rm: use --no-preserve-root to override this failsafe');
        code = 1; continue;
      }
      if (/(^|\/)\.\.?\/?$/.test(t)) { ctx.err("rm: refusing to remove '.' or '..' directory: skipping '" + t + "'"); code = 1; continue; }
      var st = ctx.fs.stat(t);
      if (!st) { if (!o.f) { ctx.err(ferr(ctx, 'rm', 'remove', t, 'ENOENT')); code = 1; } continue; }
      if (st.type === 'dir' && !rec && !o.d) {
        ctx.err(isBB(ctx) ? "rm: '" + t + "' is a directory" : "rm: cannot remove '" + t + "': Is a directory");
        code = 1; continue;
      }
      if (o.i) {
        var ans = await ctx.read('rm: remove ' + (st.type === 'dir' ? 'directory' : st.size ? 'regular file' : 'regular empty file') + " '" + t + "'? ");
        if (!/^y/i.test(ans)) continue;
      }
      var r = ctx.fs.rm(t, { recursive: rec, dir: o.d && !rec });
      if (!r.ok) { ctx.err(ferr(ctx, 'rm', 'remove', t, r.code)); code = 1; continue; }
      if (o.v) ctx.out(st.type === 'dir' ? "removed directory '" + t + "'" : "removed '" + t + "'");
    }
    return code;
  }, { summary: 'Remove files or directories (-r for directories)', usage: 'rm [OPTION]... [FILE]...' });
  reg('rmdir', function (ctx) {
    var args = ctx.args.filter(function (a) { return a[0] !== '-'; }), code = 0;
    if (!args.length) return usageError(ctx, 'rmdir', 'missing operand', 1);
    args.forEach(function (d) {
      var r = ctx.fs.rm(d, { dir: true });
      if (!r.ok) { ctx.err(ferr(ctx, 'rmdir', 'rmdir', d, r.code)); code = 1; }
    });
    return code;
  }, { summary: 'Remove empty directories', usage: 'rmdir [OPTION]... DIRECTORY...' });

  function virtualBinary(ctx, path) {
    var abs = ctx.fs.resolve(path), dir = SH.dirname(abs), base = SH.basename(abs);
    if (SH.PATH_DIRS.indexOf(dir) < 0) return null;
    var r = ctx.shell.frame.resolve(base);
    if (r.notFound || r.error || r.path) return null;
    return SH.BINARY_MARK + ':' + base + '\n';
  }
  function copyTree(ctx, src, dst, cmd) {
    var mk = ctx.fs.makeDir(dst, {});
    if (!mk.ok && mk.code !== 'EEXIST') { ctx.err(ferr(ctx, cmd, 'mkdir', dst, mk.code)); return 1; }
    var ls = ctx.fs.readdir(src), code = 0;
    if (!ls.ok) return 1;
    ls.entries.forEach(function (n) {
      var s = joinPath(src, n), d = joinPath(dst, n), st = ctx.fs.stat(s);
      if (st && st.type === 'dir') code = copyTree(ctx, s, d, cmd) || code;
      else code = copyFile(ctx, s, d, cmd, st) || code;
    });
    return code;
  }
  function copyFile(ctx, src, dst, cmd, st) {
    var r = ctx.fs.readFile(src), data;
    if (r.ok) data = r.data;
    else { data = virtualBinary(ctx, src); if (data == null) { ctx.err(ferr(ctx, cmd, 'open', src, r.code)); return 1; } }
    var w = ctx.fs.writeFile(dst, data, {});
    if (!w.ok) { ctx.err(ferr(ctx, cmd, 'create', dst, w.code)); return 1; }
    var mode = st ? st.mode : (data.indexOf(SH.BINARY_MARK) === 0 ? 0o755 : null);
    if (mode != null && (mode & 0o111)) ctx.fs.chmod(dst, mode);
    return 0;
  }
  function copyOrMove(ctx, move) {
    var cmd = move ? 'mv' : 'cp';
    var g = getopt(ctx, cmd, ctx.args, { short: 'rRafinvpTu', long: { recursive: 'flag', force: 'flag', interactive: 'flag', 'no-clobber': 'flag', verbose: 'flag', archive: 'flag', 'no-target-directory': 'flag' },
      alias: { recursive: 'r', force: 'f', interactive: 'i', 'no-clobber': 'n', verbose: 'v', archive: 'a', 'no-target-directory': 'T' } });
    if (g.error != null) return g.error;
    var o = g.opts, args = g.rest, code = 0, rec = o.r || o.R || o.a || move;
    if (!args.length) return usageError(ctx, cmd, 'missing file operand', 1);
    if (args.length === 1) return usageError(ctx, cmd, "missing destination file operand after '" + args[0] + "'", 1);
    var dest = args[args.length - 1], srcs = args.slice(0, -1), dst = ctx.fs.stat(dest);
    var intoDir = dst && dst.type === 'dir' && !o.T;
    if (srcs.length > 1 && !intoDir) { ctx.err(cmd + ": target '" + dest + "' is not a directory"); return 1; }
    srcs.forEach(function (src) {
      var st = ctx.fs.stat(src);
      var target = intoDir ? joinPath(dest, SH.basename(src)) : dest;
      if (!st) {
        var vb = !move ? virtualBinary(ctx, src) : null;
        if (vb != null) { var w0 = ctx.fs.writeFile(target, vb, {}); if (w0.ok) ctx.fs.chmod(target, 0o755); else { ctx.err(ferr(ctx, cmd, 'create', target, w0.code)); code = 1; } return; }
        ctx.err(ferr(ctx, cmd, 'stat', src, 'ENOENT')); code = 1; return;
      }
      var a = ctx.fs.resolve(src), b = ctx.fs.resolve(target);
      if (a === b) { ctx.err(cmd + ": '" + src + "' and '" + target + "' are the same file"); code = 1; return; }
      if (st.type === 'dir' && (b + '/').indexOf(a + '/') === 0) {
        ctx.err(move ? 'mv: cannot move \'' + src + "' to a subdirectory of itself, '" + target + "'" : "cp: cannot copy a directory, '" + src + "', into itself, '" + target + "'");
        code = 1; return;
      }
      if (o.n && ctx.fs.exists(target)) return;
      if (move) {
        var r = ctx.fs.rename(src, target);
        if (!r.ok) { ctx.err('mv: cannot move \'' + src + "' to '" + target + "': " + ERR(r.code)); code = 1; return; }
        if (o.v) ctx.out("renamed '" + src + "' -> '" + target + "'");
        return;
      }
      if (st.type === 'dir') {
        if (!rec) { ctx.err(isBB(ctx) ? "cp: omitting directory '" + src + "'" : "cp: -r not specified; omitting directory '" + src + "'"); code = 1; return; }
        code = copyTree(ctx, src, target, cmd) || code;
      } else code = copyFile(ctx, src, target, cmd, st) || code;
      if (o.v) ctx.out("'" + src + "' -> '" + target + "'");
    });
    return code;
  }
  reg('cp', function (ctx) { return copyOrMove(ctx, false); }, { summary: 'Copy files (-r for directories)', usage: 'cp [OPTION]... SOURCE... DEST' });
  reg('mv', function (ctx) { return copyOrMove(ctx, true); }, { summary: 'Move or rename files', usage: 'mv [OPTION]... SOURCE... DEST' });
  function applyMode(spec, mode, isDir) {
    if (/^[0-7]{1,4}$/.test(spec)) return parseInt(spec, 8);
    var m = mode, clauses = spec.split(',');
    for (var i = 0; i < clauses.length; i++) {
      var mm = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(clauses[i]);
      if (!mm) return null;
      var who = mm[1] || 'a', bits = 0, mask = 0;
      if (/[ua]/.test(who)) mask |= 0o4700;
      if (/[ga]/.test(who)) mask |= 0o2070;
      if (/[oa]/.test(who)) mask |= 0o1007;
      mm[3].split('').forEach(function (p) {
        if (p === 'r') bits |= 0o444; else if (p === 'w') bits |= 0o222; else if (p === 'x') bits |= 0o111;
        else if (p === 'X') { if (isDir || (m & 0o111)) bits |= 0o111; } else if (p === 's') bits |= 0o6000; else if (p === 't') bits |= 0o1000;
      });
      bits &= mask;
      if (mm[2] === '+') m |= bits; else if (mm[2] === '-') m &= ~bits; else m = (m & ~mask) | bits;
    }
    return m;
  }
  reg('chmod', function (ctx) {
    var rec = ctx.args.indexOf('-R') >= 0, args = ctx.args.filter(function (a) { return !/^-[Rvfc]+$/.test(a); }), code = 0;
    if (args.length < 2) return usageError(ctx, 'chmod', args.length ? "missing operand after '" + args[0] + "'" : 'missing operand', 1);
    var spec = args[0];
    function apply(f) {
      var st = ctx.fs.stat(f);
      if (!st) { ctx.err(isBB(ctx) ? 'chmod: ' + f + ': No such file or directory' : "chmod: cannot access '" + f + "': No such file or directory"); code = 1; return; }
      var mode = applyMode(spec, st.mode, st.type === 'dir');
      if (mode == null) { ctx.err("chmod: invalid mode: '" + spec + "'"); code = 1; return; }
      var r = ctx.fs.chmod(f, mode);
      if (!r.ok) { ctx.err("chmod: changing permissions of '" + f + "': " + ERR(r.code)); code = 1; return; }
      if (rec && st.type === 'dir') { var ls = ctx.fs.readdir(f); if (ls.ok) ls.entries.forEach(function (n) { apply(joinPath(f, n)); }); }
    }
    args.slice(1).forEach(apply);
    return code;
  }, { summary: 'Change file permissions (chmod +x script.sh)', usage: 'chmod [OPTION]... MODE[,MODE]... FILE...' });
  reg('chown', function (ctx) {
    var args = ctx.args.filter(function (a) { return a[0] !== '-'; });
    if (args.length < 2) return usageError(ctx, 'chown', 'missing operand', 1);
    if (ctx.user.uid !== 0) { args.slice(1).forEach(function (f) { ctx.err("chown: changing ownership of '" + f + "': Operation not permitted"); }); return 1; }
    return 0;
  }, { summary: 'Change file owner', usage: 'chown [OPTION]... OWNER[:GROUP] FILE...' });

  function headTail(ctx, which) {
    var args = ctx.args.map(function (a) { return /^-\d+$/.test(a) ? '-n' + a.slice(1) : a; });
    if (which === 'tail' && args.length && /^\+\d+$/.test(args[0])) args[0] = '-n' + args[0];
    var g = getopt(ctx, which, args, { short: 'qvfF', arg: 'nc', long: { lines: 'arg', bytes: 'arg', quiet: 'flag', silent: 'flag', verbose: 'flag', follow: 'optional' },
      alias: { lines: 'n', bytes: 'c', quiet: 'q', silent: 'q', verbose: 'v', follow: 'f' } });
    if (g.error != null) return g.error;
    var o = g.opts, files = g.rest.length ? g.rest : ['-'], code = 0, bytes = o.c != null;
    var spec = String(bytes ? o.c : o.n != null ? o.n : '10');
    var m = /^([-+]?)(\d+)$/.exec(spec);
    if (!m) {
      ctx.err(isBB(ctx) ? which + ": invalid number '" + spec + "'" : which + ': invalid number of ' + (bytes ? 'bytes' : 'lines') + ': ‘' + spec + '’');
      return 1;
    }
    var count = +m[2], from = m[1] === '+', allBut = m[1] === '-' && which === 'head';
    if (which === 'tail' && m[1] === '-') from = false;
    function cut(data) {
      if (bytes) {
        if (which === 'head') return allBut ? data.slice(0, Math.max(0, data.length - count)) : data.slice(0, count);
        return from ? data.slice(Math.max(0, count - 1)) : data.slice(Math.max(0, data.length - count));
      }
      var endNl = data.endsWith('\n'), lines = data.split('\n');
      if (endNl) lines.pop();
      var sel, includesLast;
      if (which === 'head') {
        sel = allBut ? lines.slice(0, Math.max(0, lines.length - count)) : lines.slice(0, count);
        includesLast = sel.length === lines.length;
      } else {
        sel = from ? lines.slice(Math.max(0, count - 1)) : count ? lines.slice(-count) : [];
        includesLast = true;
      }
      if (!sel.length) return '';
      return sel.join('\n') + (includesLast && !endNl ? '' : '\n');
    }
    var headers = (files.length > 1 && !o.q) || o.v;
    files.forEach(function (f, i) {
      var r = readArg(ctx, f, which, isBB(ctx) ? 'open' : 'read');
      if (!r) { code = 1; return; }
      if (headers) ctx.out((i ? '\n' : '') + '==> ' + (f === '-' ? 'standard input' : f) + ' <==');
      ctx.write(cut(r.data));
    });
    if (which === 'tail' && o.f && files.length === 1 && files[0] !== '-' && !code) {
      return (async function () {
        var last = (ctx.fs.read(files[0]) || '').length;
        if (!ctx.world.realtime) return 0;
        while (await ctx.sleep(1000)) {
          var cur = ctx.fs.read(files[0]);
          if (cur == null) continue;
          if (cur.length > last) ctx.write(cur.slice(last));
          last = cur.length;
        }
        return 130;
      })();
    }
    return code;
  }
  reg('head', function (ctx) { return headTail(ctx, 'head'); }, { summary: 'Print the first lines of a file', usage: 'head [OPTION]... [FILE]...' });
  reg('tail', function (ctx) { return headTail(ctx, 'tail'); }, { summary: 'Print the last lines of a file (-f follows it)', usage: 'tail [OPTION]... [FILE]...' });
  reg('wc', function (ctx) {
    var g = getopt(ctx, 'wc', ctx.args, { short: 'lwcmL', long: { lines: 'flag', words: 'flag', bytes: 'flag', chars: 'flag', 'max-line-length': 'flag' },
      alias: { lines: 'l', words: 'w', bytes: 'c', chars: 'm', 'max-line-length': 'L' } });
    if (g.error != null) return g.error;
    var o = g.opts, sel = ['l', 'w', 'm', 'c', 'L'].filter(function (k) { return o[k]; });
    if (!sel.length) sel = ['l', 'w', 'c'];
    var files = g.rest.length ? g.rest : ['-'], rows = [], tot = { l: 0, w: 0, c: 0, m: 0, L: 0 }, code = 0, stdinUsed = false, size = 0;
    files.forEach(function (f) {
      if (f !== '-' && ctx.fs.isDir(f)) { ctx.err('wc: ' + f + ': Is a directory'); rows.push({ name: f, c: { l: 0, w: 0, c: 0, m: 0, L: 0 } }); code = 1; return; }
      var r = readArg(ctx, f, 'wc');
      if (!r) { code = 1; return; }
      var d = r.data, b = SH.byteLength(d);
      if (f === '-') stdinUsed = true; else size += b;
      var c = { l: (d.match(/\n/g) || []).length, w: (d.match(/\S+/g) || []).length, c: b, m: d.length, L: d.split('\n').reduce(function (mx, x) { return Math.max(mx, x.length); }, 0) };
      ['l', 'w', 'c', 'm'].forEach(function (k) { tot[k] += c[k]; });
      tot.L = Math.max(tot.L, c.L);
      rows.push({ name: f === '-' && !g.rest.length ? null : f, c: c });
    });
    if (rows.length > 1) rows.push({ name: 'total', c: tot });
    var width = 1;
    if (!(sel.length === 1 && rows.length === 1)) width = Math.max(stdinUsed ? 7 : 1, String(size).length);
    rows.forEach(function (r) { ctx.out(sel.map(function (k) { return padL(r.c[k], width); }).join(' ') + (r.name ? ' ' + r.name : '')); });
    return code;
  }, { summary: 'Count lines, words and bytes', usage: 'wc [OPTION]... [FILE]...' });
  reg('tree', function (ctx) {
    var g = getopt(ctx, 'tree', ctx.args, { short: 'adfCn', arg: 'LIP', long: { noreport: 'flag', dirsfirst: 'flag' } });
    if (g.error != null) return g.error;
    var o = g.opts, dirsN = 0, filesN = 0, color = ctx.isTTY && !o.n;
    function walk(dir, prefix, depth) {
      if (o.L && depth > +o.L) return;
      var r = ctx.fs.readdir(dir);
      if (!r.ok) return;
      var names = r.entries.filter(function (n) { return o.a || n[0] !== '.'; });
      if (o.d) names = names.filter(function (n) { return ctx.fs.isDir(joinPath(dir, n)); });
      if (o.I) { var ire = SH.globRegex(o.I); names = names.filter(function (n) { return !ire.test(n); }); }
      names.forEach(function (n, i) {
        var last = i === names.length - 1, p = joinPath(dir, n), st = ctx.fs.stat(p), isDir = !!st && st.type === 'dir';
        if (isDir) dirsN++; else filesN++;
        var branch = prefix + (last ? '└── ' : '├── '), label = o.f ? p : n;
        var cls = color && st ? lsClass(n, st) : null;
        ctx.out(cls ? [seg(branch), seg(label, cls)] : branch + label);
        if (isDir) walk(p, prefix + (last ? '    ' : '│   '), depth + 1);
      });
    }
    (g.rest.length ? g.rest : ['.']).forEach(function (root) {
      var st = ctx.fs.stat(root);
      if (!st) { ctx.out(root + '  [error opening dir]'); return; }
      ctx.out(color && st.type === 'dir' ? [seg(root, 'blue bold')] : root);
      if (st.type === 'dir') walk(root, '', 1);
    });
    if (!o.noreport) {
      ctx.out('');
      ctx.out(dirsN + (dirsN === 1 ? ' directory' : ' directories') + (o.d ? '' : ', ' + filesN + (filesN === 1 ? ' file' : ' files')));
    }
    return 0;
  }, { summary: 'Show a directory tree', usage: 'tree [-adfL level] [directory ...]' });
  reg('find', function (ctx) {
    var args = ctx.args.slice(), paths = [], code = 0;
    while (args.length && !/^[-!(]/.test(args[0])) paths.push(args.shift());
    if (!paths.length) paths = ['.'];
    var tests = [], maxDepth = Infinity, minDepth = 0, neg = false, del = false;
    for (var i = 0; i < args.length; i++) {
      var a = args[i], v = args[i + 1];
      if (a === '!' || a === '-not') { neg = true; continue; }
      if (a === '-maxdepth') { maxDepth = +v; i++; continue; }
      if (a === '-mindepth') { minDepth = +v; i++; continue; }
      if (a === '-print' || a === '-a' || a === '-and') continue;
      if (a === '-delete') { del = true; continue; }
      var t = null;
      if (a === '-name' || a === '-iname') { var re = SH.globRegex(v || '', a === '-iname' ? 'i' : ''); t = function (e) { return re.test(e.name); }; i++; }
      else if (a === '-path' || a === '-wholename') { var pre = SH.globRegex(v || ''); t = function (e) { return pre.test(e.path); }; i++; }
      else if (a === '-type') { var ty = v; t = function (e) { return ty === 'd' ? e.st.type === 'dir' : ty === 'f' ? e.st.type === 'file' : ty === 'l' ? e.st.type === 'link' : false; }; i++; }
      else if (a === '-empty') t = function (e) { return e.st.type === 'dir' ? !(ctx.fs.list(e.path) || []).length : e.st.size === 0; };
      else if (a === '-size') { var sm = /^([-+]?)(\d+)([ckMG]?)$/.exec(v || ''); var mult = { c: 1, k: 1024, M: 1048576, G: 1073741824, '': 512 }; i++; if (sm) t = (function (sign, n, u) { return function (e) { var s = Math.ceil(e.st.size / mult[u]); return sign === '+' ? s > n : sign === '-' ? s < n : s === n; }; })(sm[1], +sm[2], sm[3]); }
      else { ctx.err("find: unknown predicate `" + a + "'"); return 1; }
      tests.push(neg ? (function (fn) { return function (e) { return !fn(e); }; })(t) : t);
      neg = false;
    }
    function visit(path, name, depth) {
      var st = ctx.fs.stat(path);
      if (!st) return;
      var e = { path: path, name: name, st: st };
      if (depth >= minDepth && tests.every(function (fn) { return fn(e); })) { if (del) ctx.fs.rm(path, { recursive: true }); else ctx.out(path); }
      if (st.type === 'dir' && depth < maxDepth) {
        var ls = ctx.fs.readdir(path);
        if (!ls.ok) { ctx.err("find: ‘" + path + "’: " + ERR(ls.code)); code = 1; return; }
        ls.entries.forEach(function (n) { visit(path === '/' ? '/' + n : path.replace(/\/$/, '') + '/' + n, n, depth + 1); });
      }
    }
    paths.forEach(function (p) {
      if (!ctx.fs.stat(p)) { ctx.err("find: ‘" + p + "’: No such file or directory"); code = 1; return; }
      visit(p, SH.basename(p), 0);
    });
    return code;
  }, { summary: 'Search for files (find . -name "*.yaml")', usage: 'find [path...] [expression]' });
  reg('basename', function (ctx) {
    var a = ctx.args.filter(function (x) { return x !== '-a'; });
    if (!a.length) return usageError(ctx, 'basename', 'missing operand', 1);
    if (ctx.args[0] === '-a') { a.forEach(function (x) { ctx.out(SH.basename(x)); }); return 0; }
    var b = SH.basename(a[0]);
    if (a[1] && b.endsWith(a[1]) && b !== a[1]) b = b.slice(0, -a[1].length);
    ctx.out(b);
    return 0;
  }, { summary: 'Strip directory from a path', usage: 'basename NAME [SUFFIX]' });
  reg('dirname', function (ctx) {
    if (!ctx.args.length) return usageError(ctx, 'dirname', 'missing operand', 1);
    ctx.args.forEach(function (p) {
      var s = String(p).replace(/\/+$/, '');
      var i = s.lastIndexOf('/');
      ctx.out(i < 0 ? '.' : i === 0 ? '/' : s.slice(0, i).replace(/\/+$/, '') || '/');
    });
    return 0;
  }, { summary: 'Strip the last component from a path', usage: 'dirname NAME...' });
  function realpathCmd(ctx) {
    var args = ctx.args.filter(function (a) { return a[0] !== '-'; }), code = 0;
    if (!args.length) return usageError(ctx, ctx.argv[0], 'missing operand', 1);
    args.forEach(function (p) {
      var abs = ctx.fs.resolve(p);
      if (!ctx.fs.exists(abs) && ctx.args.indexOf('-m') < 0) { if (ctx.argv[0] === 'realpath') ctx.err('realpath: ' + p + ': No such file or directory'); code = 1; return; }
      ctx.out(abs);
    });
    return code;
  }
  reg('realpath', realpathCmd, { summary: 'Print the absolute path', usage: 'realpath [OPTION]... FILE...' });
  reg('readlink', realpathCmd, { summary: 'Print the resolved path (readlink -f)', usage: 'readlink [OPTION]... FILE...' });
  reg('stat', function (ctx) {
    var code = 0;
    ctx.args.filter(function (a) { return a[0] !== '-'; }).forEach(function (f) {
      var st = ctx.fs.stat(f);
      if (!st) { ctx.err("stat: cannot statx '" + f + "': No such file or directory"); code = 1; return; }
      var d = new Date(st.mtime).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '.000000000 +0000');
      ctx.out('  File: ' + f);
      ctx.out('  Size: ' + padR(st.size, 15) + 'Blocks: ' + padR(st.type === 'dir' ? 8 : Math.ceil(st.size / 4096) * 8, 10) + 'IO Block: 4096   ' + (st.type === 'dir' ? 'directory' : st.size ? 'regular file' : 'regular empty file'));
      ctx.out('Access: (' + ('0' + (st.mode & 0o7777).toString(8)).slice(-4) + '/' + modeString(st) + ')  Uid: (' + padL(st.uid, 5) + '/' + padL(st.owner, 8) + ')   Gid: (' + padL(st.gid, 5) + '/' + padL(st.group, 8) + ')');
      ctx.out('Modify: ' + d);
    });
    return code;
  }, { summary: 'Show file details', usage: 'stat FILE...' });

  /* ------------------------------------------------------------------ regex helpers (POSIX BRE/ERE -> JS) */

  var POSIX_CLASS = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
    punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f' };
  function bracketEnd(p, i) {
    var j = i + 1;
    if (p[j] === '^' || p[j] === '!') j++;
    if (p[j] === ']') j++;
    while (j < p.length && p[j] !== ']') {
      if (p[j] === '[' && p[j + 1] === ':') { var e = p.indexOf(':]', j + 2); if (e > 0) { j = e + 2; continue; } }
      j++;
    }
    return j < p.length ? j : -1;
  }
  function convertBracket(s) {
    var inner = s.slice(1, -1), neg = false, out = '';
    if (inner[0] === '^') { neg = true; inner = inner.slice(1); }
    for (var i = 0; i < inner.length; i++) {
      var c = inner[i];
      if (c === '[' && inner[i + 1] === ':') { var e = inner.indexOf(':]', i + 2); if (e > 0) { out += POSIX_CLASS[inner.slice(i + 2, e)] || ''; i = e + 1; continue; } }
      if (c === '\\') { out += '\\\\'; continue; }
      if (c === ']' || c === '[') { out += '\\' + c; continue; }
      out += c;
    }
    return '[' + (neg ? '^' : '') + out + ']';
  }
  function posixRegex(p, extended) {
    var out = '', i = 0;
    while (i < p.length) {
      var c = p[i];
      if (c === '\\' && i + 1 < p.length) {
        var n = p[i + 1];
        if (!extended && '(){}|+?'.indexOf(n) >= 0) { out += n; i += 2; continue; }
        if (n === '<' || n === '>') { out += '\\b'; i += 2; continue; }
        if (/[1-9wWsSbBdD]/.test(n)) { out += '\\' + n; i += 2; continue; }
        if (n === 'n') { out += '\\n'; i += 2; continue; }
        if (n === 't') { out += '\\t'; i += 2; continue; }
        out += SH.escapeRe(n); i += 2; continue;
      }
      if (c === '[') {
        var j = bracketEnd(p, i);
        if (j > 0) { out += convertBracket(p.slice(i, j + 1)); i = j + 1; continue; }
        out += '\\['; i++; continue;
      }
      if (!extended && '(){}|+?'.indexOf(c) >= 0) { out += '\\' + c; i++; continue; }
      if (c === '*' && (i === 0 || (p[i - 1] === '^' && i === 1) || (!extended && p[i - 1] === '(' && p[i - 2] === '\\'))) { out += '\\*'; i++; continue; }
      if (extended && c === '{' && !/^\{\d*(,\d*)?\}/.test(p.slice(i))) { out += '\\{'; i++; continue; }
      if (c === '/') { out += '\\/'; i++; continue; }
      out += c; i++;
    }
    return out;
  }

  /* ------------------------------------------------------------------ grep */

  function grepCmd(ctx, forced) {
    var name = ctx.argv[0];
    if (forced && !isBB(ctx)) ctx.err(name + ': warning: ' + name + ' is obsolescent; using grep ' + (forced === 'E' ? '-E' : '-F'));
    var g = getopt(ctx, 'grep', ctx.args, {
      short: 'ivcnolLhHrREFGwxqsUaIz', arg: 'eABCm', multi: ['e'],
      long: { 'ignore-case': 'flag', 'invert-match': 'flag', count: 'flag', 'line-number': 'flag', 'only-matching': 'flag', 'files-with-matches': 'flag',
        'files-without-match': 'flag', 'no-filename': 'flag', 'with-filename': 'flag', recursive: 'flag', 'extended-regexp': 'flag', 'fixed-strings': 'flag',
        'basic-regexp': 'flag', 'word-regexp': 'flag', 'line-regexp': 'flag', quiet: 'flag', silent: 'flag', 'no-messages': 'flag', color: 'optional', colour: 'optional',
        regexp: 'arg', 'after-context': 'arg', 'before-context': 'arg', context: 'arg', 'max-count': 'arg', include: 'arg', exclude: 'arg' },
      alias: { 'ignore-case': 'i', 'invert-match': 'v', count: 'c', 'line-number': 'n', 'only-matching': 'o', 'files-with-matches': 'l', 'files-without-match': 'L',
        'no-filename': 'h', 'with-filename': 'H', recursive: 'r', 'extended-regexp': 'E', 'fixed-strings': 'F', 'basic-regexp': 'G', 'word-regexp': 'w', 'line-regexp': 'x',
        quiet: 'q', silent: 'q', 'no-messages': 's', colour: 'color', regexp: 'e', 'after-context': 'A', 'before-context': 'B', context: 'C', 'max-count': 'm' },
    }, 2);
    if (g.error != null) return g.error;
    var o = g.opts, rest = g.rest.slice();
    if (forced) o[forced] = true;
    var patterns = o.e ? o.e.slice() : rest.length ? [rest.shift()] : null;
    if (!patterns) {
      if (isBB(ctx)) ctx.err('BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: grep [-HhnlLoqvsrRiwFE] [-m N] [-A|B|C N] { PATTERN | -e PATTERN... | -f FILE... } [FILE]...');
      else { ctx.err('Usage: grep [OPTION]... PATTERNS [FILE]...'); ctx.err("Try 'grep --help' for more information."); }
      return 2;
    }
    patterns = [].concat.apply([], patterns.map(function (p) { return String(p).split('\n'); }));
    var re;
    try {
      var srcs = patterns.map(function (p) { return o.F ? SH.escapeRe(p) : posixRegex(p, !!o.E); });
      var src = srcs.length === 1 ? srcs[0] : srcs.map(function (s) { return '(?:' + s + ')'; }).join('|');
      if (o.w) src = '(?<![A-Za-z0-9_])(?:' + src + ')(?![A-Za-z0-9_])';
      if (o.x) src = '^(?:' + src + ')$';
      re = new RegExp(src, 'g' + (o.i ? 'i' : ''));
    } catch (e) {
      ctx.err('grep: ' + (/\(/.test(patterns[0]) ? 'Unmatched ( or \\(' : /\[/.test(patterns[0]) ? 'Unmatched [, [^, [:, [., or [=' : 'Invalid regular expression'));
      return 2;
    }
    var cm = o.color === true ? 'always' : (o.color || 'never');
    var color = !isBB(ctx) && (cm === 'always' || (cm === 'auto' && ctx.isTTY));
    var recursive = o.r || o.R, files = rest.length ? rest : [recursive ? '.' : '-'], list = [], errors = false;
    function walk(dir) {
      var ls = ctx.fs.readdir(dir);
      if (!ls.ok) return;
      ls.entries.forEach(function (n) {
        var p = joinPath(dir === '.' ? '.' : dir, n), st = ctx.fs.stat(p);
        if (!st) return;
        if (st.type === 'dir') walk(p);
        else if (!o.include || SH.globRegex(o.include).test(n)) list.push(p.replace(/^\.\//, rest.length ? './' : ''));
      });
    }
    files.forEach(function (f) {
      if (f === '-') { list.push(f); return; }
      var st = ctx.fs.stat(f);
      if (!st) { if (!o.s) ctx.err('grep: ' + f + ': No such file or directory'); errors = true; return; }
      if (st.type === 'dir') {
        if (!recursive) { if (!o.s) ctx.err('grep: ' + f + ': Is a directory'); errors = true; return; }
        walk(f);
        return;
      }
      list.push(f);
    });
    var showName = o.H || (!o.h && (list.length > 1 || recursive));
    var maxCount = o.m != null ? +o.m : Infinity, A = +(o.A || o.C || 0), B = +(o.B || o.C || 0), code = 1;
    // GNU grep prints "--" between non-adjacent groups (also across files, and even for -A0); busybox only with real context
    var ctxOn = isBB(ctx) ? !!(A || B) : o.A != null || o.B != null || o.C != null, used = false;
    function prefix(file, lineNo, sep) {
      var segs = [];
      if (showName) segs.push(seg(file, color ? 'magenta' : null), seg(sep, color ? 'cyan' : null));
      if (o.n) segs.push(seg(String(lineNo), color ? 'green' : null), seg(sep, color ? 'cyan' : null));
      return segs;
    }
    function highlighted(line) {
      if (!color || o.v) return [seg(line)];
      var segs = [], last = 0, m;
      re.lastIndex = 0;
      while ((m = re.exec(line))) {
        if (!m[0].length) { re.lastIndex++; continue; }
        if (m.index > last) segs.push(seg(line.slice(last, m.index)));
        segs.push(seg(m[0], 'red bold'));
        last = m.index + m[0].length;
      }
      if (last < line.length) segs.push(seg(line.slice(last)));
      return segs;
    }
    function emit(segs) { ctx.out(segs.map(function (s) { return s.c ? s : { t: s.t }; })); }
    for (var fi = 0; fi < list.length; fi++) {
      var f = list[fi], r = f === '-' ? { ok: true, data: ctx.stdin || '' } : ctx.fs.readFile(f);
      if (!r.ok) { if (!o.s) ctx.err('grep: ' + f + ': ' + ERR(r.code)); errors = true; continue; }
      var display = f === '-' ? '(standard input)' : f, lines = toLines(r.data), matches = 0, lastShown = -1, after = 0;
      var contextLine = function (n) { if (!o.o) emit(prefix(display, n + 1, '-').concat([seg(lines[n])])); lastShown = n; };
      for (var li = 0; li < lines.length; li++) {
        re.lastIndex = 0;
        var line = lines[li], hit = re.test(line) !== !!o.v;
        if (matches >= maxCount) {
          // -m NUM: still print the trailing context of the last match (busybox stops at the next selected line)
          if (after <= 0 || o.l || o.L || o.c || (hit && isBB(ctx))) break;
          hit = false;
        }
        if (hit) {
          matches++;
          if (o.q) return 0;
          if (o.l || o.L || o.c) continue;
          if (ctxOn) {
            var from = Math.max(lastShown + 1, li - B);
            if (used && (lastShown < 0 || from > lastShown + 1)) emit([seg('--', color ? 'cyan' : null)]);
            for (var b = from; b < li; b++) contextLine(b);
          }
          if (o.o && !o.v) {
            var mm;
            re.lastIndex = 0;
            while ((mm = re.exec(line))) {
              if (!mm[0].length) { re.lastIndex++; continue; }
              emit(prefix(display, li + 1, ':').concat([seg(mm[0], color ? 'red bold' : null)]));
            }
          } else emit(prefix(display, li + 1, ':').concat(highlighted(line)));
          used = true;
          lastShown = li;
          after = A;
        } else if (after > 0) { contextLine(li); after--; }
      }
      if (o.c) ctx.out(showName ? [seg(display, color ? 'magenta' : null), seg(':', color ? 'cyan' : null), seg(String(matches))] : String(matches));
      if (o.l && matches) ctx.out(color ? [seg(display, 'magenta')] : display);
      if (o.L && !matches) ctx.out(display);
      if (matches) code = 0;
    }
    if (o.L) code = list.length && code === 1 ? 0 : code;
    return errors && !(o.q && code === 0) ? 2 : code;
  }
  reg('grep', function (ctx) { return grepCmd(ctx, null); }, { summary: 'Print lines that match a pattern (-i -v -E -c -n -o -r)', usage: 'grep [OPTION]... PATTERNS [FILE]...' });
  reg('egrep', function (ctx) { return grepCmd(ctx, 'E'); }, { summary: 'grep -E', hidden: true });
  reg('fgrep', function (ctx) { return grepCmd(ctx, 'F'); }, { summary: 'grep -F', hidden: true });

  /* ------------------------------------------------------------------ sort, uniq, cut, tr, tee, xargs, base64, seq, rev */

  function readInputs(ctx, files, cmd, kind) {
    var text = '', ok = true;
    (files.length ? files : ['-']).forEach(function (f) {
      var r = readArg(ctx, f, cmd, kind);
      if (!r) { ok = false; return; }
      text += r.data && !r.data.endsWith('\n') ? r.data + '\n' : r.data;
    });
    return { text: text, ok: ok };
  }
  function humanNum(s) {
    var m = /^\s*([-+]?\d*\.?\d+)\s*([KMGTPE]?)/i.exec(s);
    if (!m) return 0;
    return parseFloat(m[1]) * Math.pow(1024, ' KMGTPE'.indexOf((m[2] || ' ').toUpperCase()));
  }
  function versionCmp(a, b) {
    var ra = a.match(/\d+|\D+/g) || [], rb = b.match(/\d+|\D+/g) || [];
    for (var i = 0; i < Math.max(ra.length, rb.length); i++) {
      var x = ra[i], y = rb[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      if (/^\d/.test(x) && /^\d/.test(y)) { var d = +x - +y; if (d) return d; }
      else if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }
  reg('sort', function (ctx) {
    var g = getopt(ctx, 'sort', ctx.args, { short: 'nrufbhVgsMcz', arg: 'ktoS', multi: ['k'],
      long: { 'numeric-sort': 'flag', reverse: 'flag', unique: 'flag', 'ignore-case': 'flag', 'human-numeric-sort': 'flag', 'version-sort': 'flag', key: 'arg', 'field-separator': 'arg', output: 'arg', stable: 'flag', 'general-numeric-sort': 'flag' },
      alias: { 'numeric-sort': 'n', reverse: 'r', unique: 'u', 'ignore-case': 'f', 'human-numeric-sort': 'h', 'version-sort': 'V', key: 'k', 'field-separator': 't', output: 'o', stable: 's', 'general-numeric-sort': 'g' } });
    if (g.error != null) return g.error;
    var o = g.opts, input = readInputs(ctx, g.rest, 'sort', isBB(ctx) ? 'open' : 'sortread');
    if (!input.ok) return 2;
    var lines = toLines(input.text), sep = o.t != null ? String(o.t) : null;
    var keys = (o.k || []).map(function (k) {
      var m = /^(\d+)(?:\.\d+)?([a-zA-Z]*)(?:,(\d+)(?:\.\d+)?([a-zA-Z]*))?$/.exec(k);
      if (!m) return null;
      return { start: +m[1], end: m[3] ? +m[3] : null, flags: (m[2] || '') + (m[4] || '') };
    }).filter(Boolean);
    function fields(line) { return sep != null ? line.split(sep) : line.replace(/^\s+/, '').split(/\s+/); }
    function keyText(line, k) { var f = fields(line); return f.slice(k.start - 1, k.end ? k.end : undefined).join(sep != null ? sep : ' '); }
    function cmpBy(a, b, flags) {
      var numeric = flags.indexOf('n') >= 0 || o.n || o.g, human = flags.indexOf('h') >= 0 || o.h, version = flags.indexOf('V') >= 0 || o.V, fold = flags.indexOf('f') >= 0 || o.f;
      if (human) return humanNum(a) - humanNum(b);
      if (numeric) { var x = parseFloat(a), y = parseFloat(b); return (isNaN(x) ? 0 : x) - (isNaN(y) ? 0 : y); }
      if (version) return versionCmp(a, b);
      if (fold) { a = a.toUpperCase(); b = b.toUpperCase(); }
      return a < b ? -1 : a > b ? 1 : 0;
    }
    var decorated = lines.map(function (l, i) { return { l: l, i: i }; });
    decorated.sort(function (A, B) {
      var r = 0;
      if (keys.length) {
        for (var k = 0; k < keys.length && !r; k++) {
          r = cmpBy(keyText(A.l, keys[k]), keyText(B.l, keys[k]), keys[k].flags);
          if (keys[k].flags.indexOf('r') >= 0) r = -r;
        }
      } else r = cmpBy(A.l, B.l, '');
      if (!r && !o.s && !o.u) r = A.l < B.l ? -1 : A.l > B.l ? 1 : 0;
      if (o.r) r = -r;
      return r || A.i - B.i;
    });
    var out = decorated.map(function (d) { return d.l; });
    if (o.u) out = out.filter(function (l, i) { return i === 0 || cmpBy(l, out[i - 1], keys.length ? keys[0].flags : '') !== 0; });
    if (o.o) { var w = ctx.fs.writeFile(o.o, joinLines(out)); if (!w.ok) { ctx.err('sort: open failed: ' + o.o + ': ' + ERR(w.code)); return 2; } return 0; }
    ctx.write(joinLines(out));
    return 0;
  }, { summary: 'Sort lines (-n numeric, -r reverse, -k field)', usage: 'sort [OPTION]... [FILE]...' });
  reg('uniq', function (ctx) {
    var g = getopt(ctx, 'uniq', ctx.args, { short: 'cdui', arg: 'fs', long: { count: 'flag', repeated: 'flag', unique: 'flag', 'ignore-case': 'flag' }, alias: { count: 'c', repeated: 'd', unique: 'u', 'ignore-case': 'i' } });
    if (g.error != null) return g.error;
    var o = g.opts, r = readArg(ctx, g.rest[0] || '-', 'uniq');
    if (!r) return 1;
    var lines = toLines(r.data), groups = [];
    function key(l) { var k = l; if (o.f) k = k.replace(/^\s+/, '').split(/\s+/).slice(+o.f).join(' '); if (o.s) k = k.slice(+o.s); return o.i ? k.toLowerCase() : k; }
    lines.forEach(function (l) {
      var last = groups[groups.length - 1];
      if (last && key(last.line) === key(l)) last.n++;
      else groups.push({ line: l, n: 1 });
    });
    var out = groups.filter(function (gr) { return o.d ? gr.n > 1 : o.u ? gr.n === 1 : true; })
      .map(function (gr) { return o.c ? padL(gr.n, 7) + ' ' + gr.line : gr.line; });
    if (g.rest[1]) ctx.fs.writeFile(g.rest[1], joinLines(out));
    else ctx.write(joinLines(out));
    return 0;
  }, { summary: 'Collapse repeated adjacent lines (-c counts)', usage: 'uniq [OPTION]... [INPUT [OUTPUT]]' });
  function parseList(spec) {
    var ranges = [];
    String(spec).split(',').forEach(function (part) {
      var m = /^(\d*)(-?)(\d*)$/.exec(part);
      if (!m || (!m[1] && !m[3])) { ranges = null; return; }
      if (ranges === null) return;
      var a = m[1] ? +m[1] : 1, b = m[2] ? (m[3] ? +m[3] : Infinity) : a;
      ranges.push([a, b]);
    });
    return ranges;
  }
  function inList(ranges, n) { return ranges.some(function (r) { return n >= r[0] && n <= r[1]; }); }
  reg('cut', function (ctx) {
    var g = getopt(ctx, 'cut', ctx.args, { short: 'snz', arg: 'dfcb', long: { delimiter: 'arg', fields: 'arg', characters: 'arg', bytes: 'arg', 'only-delimited': 'flag', complement: 'flag', 'output-delimiter': 'arg' },
      alias: { delimiter: 'd', fields: 'f', characters: 'c', bytes: 'b', 'only-delimited': 's' } });
    if (g.error != null) return g.error;
    var o = g.opts, spec = o.f || o.c || o.b;
    if (!spec) return usageError(ctx, 'cut', 'you must specify a list of bytes, characters, or fields', 1);
    var ranges = parseList(spec);
    if (!ranges) { ctx.err("cut: invalid field value '" + spec + "'"); return 1; }
    var delim = o.d != null ? String(o.d) : '\t';
    if (delim.length > 1) return usageError(ctx, 'cut', 'the delimiter must be a single character', 1);
    var outDelim = o['output-delimiter'] != null ? o['output-delimiter'] : delim, code = 0, out = [];
    (g.rest.length ? g.rest : ['-']).forEach(function (f) {
      var r = readArg(ctx, f, 'cut');
      if (!r) { code = 1; return; }
      toLines(r.data).forEach(function (line) {
        if (o.f) {
          if (line.indexOf(delim) < 0) { if (!o.s) out.push(line); return; }
          var parts = line.split(delim);
          out.push(parts.filter(function (p, i) { return inList(ranges, i + 1) !== !!o.complement; }).join(outDelim));
        } else out.push(line.split('').filter(function (ch, i) { return inList(ranges, i + 1) !== !!o.complement; }).join(''));
      });
    });
    ctx.write(joinLines(out));
    return code;
  }, { summary: 'Select columns (-d delimiter -f fields)', usage: 'cut OPTION... [FILE]...' });
  function expandTrSet(s) {
    var out = [], i = 0;
    s = s.replace(/\[:(\w+):\]/g, function (m, n) { return '\x00' + n + '\x00'; });
    while (i < s.length) {
      if (s[i] === '\x00') {
        var e = s.indexOf('\x00', i + 1), cls = s.slice(i + 1, e);
        var ranges = { alpha: 'a-zA-Z', digit: '0-9', alnum: '0-9A-Za-z', upper: 'A-Z', lower: 'a-z', space: ' \t\n\r\f\v', blank: ' \t', punct: '!-/:-@[-`{-~', xdigit: '0-9A-Fa-f' }[cls] || '';
        out = out.concat(expandTrSet(ranges));
        i = e + 1;
        continue;
      }
      var c = s[i];
      if (c === '\\' && i + 1 < s.length) {
        var n = s[i + 1], map = { n: '\n', t: '\t', r: '\r', '\\': '\\', f: '\f', v: '\v' };
        var oc = /^[0-7]{1,3}/.exec(s.slice(i + 1));
        if (oc) { c = String.fromCharCode(parseInt(oc[0], 8)); i += 1 + oc[0].length; }
        else { c = map[n] != null ? map[n] : n; i += 2; }
      } else i++;
      if (s[i] === '-' && i + 1 < s.length) {
        var end = s[i + 1];
        for (var k = c.charCodeAt(0); k <= end.charCodeAt(0); k++) out.push(String.fromCharCode(k));
        i += 2;
        continue;
      }
      out.push(c);
    }
    return out;
  }
  reg('tr', function (ctx) {
    var g = getopt(ctx, 'tr', ctx.args, { short: 'dscCt', long: { delete: 'flag', 'squeeze-repeats': 'flag', complement: 'flag' }, alias: { delete: 'd', 'squeeze-repeats': 's', complement: 'c' } });
    if (g.error != null) return g.error;
    var o = g.opts, sets = g.rest;
    if (!sets.length) return usageError(ctx, 'tr', 'missing operand', 1);
    if (!o.d && !o.s && sets.length < 2) return usageError(ctx, 'tr', "missing operand after '" + sets[0] + "'", 1);
    var s1 = expandTrSet(sets[0]), s2 = sets[1] != null ? expandTrSet(sets[1]) : [], text = ctx.stdin || '';
    var in1 = function (ch) { return (s1.indexOf(ch) >= 0) !== !!(o.c || o.C); };
    var out = '';
    if (o.d) {
      for (var i = 0; i < text.length; i++) if (!in1(text[i])) out += text[i];
      if (o.s && s2.length) out = squeeze(out, s2);
    } else if (sets.length >= 2) {
      for (var j = 0; j < text.length; j++) {
        var ch = text[j], k = s1.indexOf(ch);
        if (o.c || o.C) out += k < 0 ? s2[s2.length - 1] : ch;
        else out += k < 0 ? ch : (s2[Math.min(k, s2.length - 1)] || ch);
      }
      if (o.s) out = squeeze(out, s2);
    } else out = squeeze(text, s1);
    function squeeze(t, set) {
      var r = '';
      for (var q = 0; q < t.length; q++) if (!(q > 0 && t[q] === t[q - 1] && set.indexOf(t[q]) >= 0)) r += t[q];
      return r;
    }
    ctx.write(out);
    return 0;
  }, { summary: 'Translate or delete characters', usage: 'tr [OPTION]... SET1 [SET2]' });
  reg('tee', function (ctx) {
    var append = ctx.args.some(function (a) { return a === '-a' || a === '--append'; }), files = ctx.args.filter(function (a) { return a[0] !== '-'; }), code = 0;
    var data = ctx.stdin || '';
    files.forEach(function (f) {
      var r = ctx.fs.writeFile(f, data, { append: append });
      if (!r.ok) { ctx.err('tee: ' + f + ': ' + ERR(r.code)); code = 1; }
    });
    ctx.write(data);
    return code;
  }, { summary: 'Copy input to files and to the output', usage: 'tee [OPTION]... [FILE]...' });
  function xargsSplit(text) {
    var out = [], cur = '', q = null, has = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) { if (c === q) q = null; else cur += c; continue; }
      if (c === '"' || c === "'") { q = c; has = true; continue; }
      if (c === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue; }
      if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
      cur += c;
    }
    if (has || cur) out.push(cur);
    return out;
  }
  reg('xargs', async function (ctx) {
    var g = getopt(ctx, 'xargs', ctx.args, { short: 'rt0px', arg: 'nIdLPsE', long: { 'no-run-if-empty': 'flag', verbose: 'flag', null: 'flag', 'max-args': 'arg', replace: 'optional', delimiter: 'arg' },
      alias: { 'no-run-if-empty': 'r', verbose: 't', null: '0', 'max-args': 'n', delimiter: 'd' }, stopAtFirst: true });
    if (g.error != null) return g.error;
    var o = g.opts, cmd = g.rest.length ? g.rest : ['echo'], text = ctx.stdin || '', items;
    if (o.I || o.replace) items = toLines(text).filter(function (l) { return l.trim(); });
    else if (o['0']) items = text.split('\0').filter(function (x) { return x !== ''; });
    else if (o.d) items = text.split(o.d === '\\n' ? '\n' : o.d).filter(function (x) { return x !== ''; });
    else items = xargsSplit(text);
    if (!items.length && (o.r || isBB(ctx))) return 0;
    var batches = [];
    var repl = o.I || (o.replace === true ? '{}' : o.replace);
    if (repl) items.forEach(function (it) { batches.push(cmd.map(function (a) { return a.split(repl).join(it); })); });
    else if (o.n) for (var i = 0; i < items.length; i += +o.n) batches.push(cmd.concat(items.slice(i, i + +o.n)));
    else batches.push(cmd.concat(items));
    var worst = 0;
    for (var b = 0; b < batches.length; b++) {
      if (ctx.interrupted) return 130;
      if (o.t) ctx.err(batches[b].join(' '));
      var code = await ctx.shell.exec(batches[b], { stdin: null });
      if (code === 127 || code === 126) return code;
      if (code) worst = 123;
    }
    return worst;
  }, { summary: 'Build and run commands from input', usage: 'xargs [OPTION]... COMMAND [INITIAL-ARGS]...' });
  reg('base64', function (ctx) {
    var g = getopt(ctx, 'base64', ctx.args, { short: 'diw', arg: 'w', long: { decode: 'flag', 'ignore-garbage': 'flag', wrap: 'arg' }, alias: { decode: 'd', 'ignore-garbage': 'i', wrap: 'w' } });
    if (g.error != null) return g.error;
    var r = readArg(ctx, g.rest[0] || '-', 'base64');
    if (!r) return 1;
    if (g.opts.d) {
      var input = g.opts.i ? r.data.replace(/[^A-Za-z0-9+/=]/g, '') : r.data;
      var dec = SH.b64decode(input);
      ctx.write(dec.text);
      if (!dec.ok) { ctx.err('base64: invalid input'); return 1; }
      return 0;
    }
    var enc = SH.b64encode(r.data), wrap = g.opts.w != null ? +g.opts.w : 76;
    if (wrap > 0) enc = enc.replace(new RegExp('(.{' + wrap + '})', 'g'), '$1\n').replace(/\n$/, '');
    ctx.write(enc + (enc ? '\n' : ''));
    return 0;
  }, { summary: 'Encode or decode base64 (-d decodes)', usage: 'base64 [OPTION]... [FILE]' });
  reg('seq', function (ctx) {
    var args = ctx.args.slice(), sep = '\n', width = false, fmt = null;
    while (args.length && /^-[swf]/.test(args[0]) && !/^-\d/.test(args[0])) {
      var a = args.shift();
      if (a === '-s') sep = args.shift(); else if (a.indexOf('-s') === 0) sep = a.slice(2);
      else if (a === '-w') width = true;
      else if (a === '-f') fmt = args.shift();
    }
    if (!args.length) return usageError(ctx, 'seq', 'missing operand', 1);
    var nums = args.map(Number);
    for (var i = 0; i < nums.length; i++) if (isNaN(nums[i])) { ctx.err('seq: invalid floating point argument: ‘' + args[i] + '’'); ctx.err("Try 'seq --help' for more information."); return 1; }
    var first = nums.length > 1 ? nums[0] : 1, step = nums.length > 2 ? nums[1] : 1, last = nums[nums.length - 1];
    if (step === 0) { ctx.err("seq: invalid Zero increment value: '0'"); return 1; }
    var dec = Math.max.apply(null, args.slice(0, nums.length > 2 ? 2 : 1).map(function (a) { var m = /\.(\d+)/.exec(a); return m ? m[1].length : 0; }));
    var out = [];
    for (var v = first, n = 0; (step > 0 ? v <= last + 1e-10 : v >= last - 1e-10) && n < 100000; v = first + step * ++n) {
      var s = fmt ? formatPrintf(fmt, [String(v)]).text : v.toFixed(dec);
      out.push(s);
    }
    if (width) { var w = Math.max.apply(null, out.map(function (s) { return s.length; })); out = out.map(function (s) { return s[0] === '-' ? '-' + padL(s.slice(1), w - 1).replace(/ /g, '0') : padL(s, w).replace(/ /g, '0'); }); }
    if (out.length) ctx.write(out.join(sep) + '\n');
    return 0;
  }, { summary: 'Print a sequence of numbers', usage: 'seq [OPTION]... [FIRST [INCREMENT]] LAST' });
  reg('rev', function (ctx) {
    var r = readArg(ctx, ctx.args[0] || '-', 'rev');
    if (!r) return 1;
    ctx.write(joinLines(toLines(r.data).map(function (l) { return l.split('').reverse().join(''); })));
    return 0;
  }, { summary: 'Reverse each line', hidden: true });
  reg('nl', function (ctx) {
    var r = readArg(ctx, ctx.args.filter(function (a) { return a[0] !== '-'; })[0] || '-', 'nl');
    if (!r) return 1;
    var n = 0;
    ctx.write(joinLines(toLines(r.data).map(function (l) { return l.trim() ? padL(++n, 6) + '\t' + l : l; })));
    return 0;
  }, { summary: 'Number lines', hidden: true });
  reg('diff', function (ctx) {
    var files = ctx.args.filter(function (a) { return a[0] !== '-'; }), unified = ctx.args.some(function (a) { return /^-u|^--unified/.test(a); });
    if (files.length < 2) { ctx.err('diff: missing operand after \'' + (files[0] || 'diff') + "'"); ctx.err("diff: Try 'diff --help' for more information."); return 2; }
    var a = readArg(ctx, files[0], 'diff'), b = readArg(ctx, files[1], 'diff');
    if (!a || !b) return 2;
    var A = toLines(a.data), B = toLines(b.data), n = A.length, m = B.length, lcs = [];
    for (var i = 0; i <= n; i++) { lcs.push(new Array(m + 1).fill(0)); }
    for (i = n - 1; i >= 0; i--) for (var j = m - 1; j >= 0; j--) lcs[i][j] = A[i] === B[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    var ops = [];
    for (i = 0, j = 0; i < n || j < m;) {
      if (i < n && j < m && A[i] === B[j]) { ops.push([' ', A[i]]); i++; j++; }
      else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) { ops.push(['+', B[j]]); j++; }
      else { ops.push(['-', A[i]]); i++; }
    }
    if (!ops.some(function (o) { return o[0] !== ' '; })) return 0;
    if (unified) {
      ctx.out('--- ' + files[0]);
      ctx.out('+++ ' + files[1]);
      ctx.out('@@ -1' + (n !== 1 ? ',' + n : '') + ' +1' + (m !== 1 ? ',' + m : '') + ' @@');
      ops.forEach(function (o) { ctx.out(ctx.isTTY && o[0] !== ' ' ? [seg(o[0] + o[1], o[0] === '+' ? 'green' : 'red')] : o[0] + o[1]); });
    } else {
      var li = 0, ri = 0;
      for (var k = 0; k < ops.length;) {
        if (ops[k][0] === ' ') { li++; ri++; k++; continue; }
        var dels = [], adds = [];
        while (k < ops.length && ops[k][0] === '-') { dels.push(ops[k][1]); k++; }
        while (k < ops.length && ops[k][0] === '+') { adds.push(ops[k][1]); k++; }
        var range = function (s, c) { return c > 1 ? (s + 1) + ',' + (s + c) : String(s + (c ? 1 : 0)); };
        ctx.out(range(li, dels.length) + (dels.length && adds.length ? 'c' : dels.length ? 'd' : 'a') + range(ri, adds.length));
        dels.forEach(function (l) { ctx.out('< ' + l); });
        if (dels.length && adds.length) ctx.out('---');
        adds.forEach(function (l) { ctx.out('> ' + l); });
        li += dels.length; ri += adds.length;
      }
    }
    return 1;
  }, { summary: 'Compare two files line by line (-u unified)', usage: 'diff [OPTION]... FILES' });

  /* ------------------------------------------------------------------ sed */

  function SedError(msg) { this.sedError = true; this.message = msg; }
  function parseSed(script, ere) {
    var i = 0, cmds = [], labels = {}, blocks = [];
    function fail(msg) { throw new SedError('-e expression #1, char ' + Math.max(1, i) + ': ' + msg); }
    function skipWs() { while (i < script.length && (script[i] === ' ' || script[i] === '\t')) i++; }
    function makeRe(src, flags) {
      if (src === '') return null;
      try { return new RegExp(posixRegex(src, ere), flags || ''); } catch (e) { fail('Invalid regular expression'); }
    }
    function delimited(d, repl) {
      var out = '';
      while (i < script.length) {
        var c = script[i];
        if (c === '\\' && i + 1 < script.length) {
          var n = script[i + 1];
          if (n === d) { out += repl ? d : (/[.*[\]^$\\+?(){}|]/.test(d) ? '\\' + d : d); i += 2; continue; }
          if (repl && n === '\n') { out += '\n'; i += 2; continue; }
          out += c + n; i += 2; continue;
        }
        if (c === d) { i++; return out; }
        if (c === '\n' && !repl) return null;
        out += c; i++;
      }
      return null;
    }
    function addr() {
      skipWs();
      var c = script[i], m;
      if (c !== undefined && /\d/.test(c)) {
        m = /^\d+/.exec(script.slice(i)); i += m[0].length;
        if (script[i] === '~') { var s = /^~(\d+)/.exec(script.slice(i)); i += s[0].length; return { t: 'step', first: +m[0], step: +s[1] }; }
        return { t: 'line', n: +m[0] };
      }
      if (c === '$') { i++; return { t: 'last' }; }
      if (c === '/' || c === '\\') {
        var d = '/';
        if (c === '\\') { d = script[i + 1]; i += 2; } else i++;
        var src = delimited(d, false);
        if (src === null) fail('unterminated address regex');
        var flags = '';
        while (script[i] === 'I' || script[i] === 'M') { flags += script[i] === 'I' ? 'i' : 'm'; i++; }
        return { t: 're', re: makeRe(src, flags) };
      }
      return null;
    }
    while (i < script.length) {
      while (i < script.length && /[\s;]/.test(script[i])) i++;
      if (i >= script.length) break;
      if (script[i] === '#') { while (i < script.length && script[i] !== '\n') i++; continue; }
      var cmd = { a1: addr(), a2: null, neg: false };
      if (cmd.a1) {
        skipWs();
        if (script[i] === ',') {
          i++;
          skipWs();
          var pm = /^\+(\d+)/.exec(script.slice(i));
          if (pm) { i += pm[0].length; cmd.a2 = { t: 'plus', n: +pm[1] }; }
          else { cmd.a2 = addr(); if (!cmd.a2) fail('unexpected `,\''); }
        }
      }
      skipWs();
      if (script[i] === '!') { cmd.neg = true; i++; skipWs(); }
      var c = script[i++];
      if (c === undefined) fail('missing command');
      cmd.c = c;
      if (c === '{') { blocks.push(cmds.length); cmds.push(cmd); continue; }
      if (c === '}') {
        if (!blocks.length) fail('unexpected `}\'');
        cmds[blocks.pop()].end = cmds.length;
        cmds.push(cmd);
        continue;
      }
      if (c === 's') {
        var d = script[i++];
        if (!d || d === '\n' || d === '\\') fail("unterminated `s' command");
        var pat = delimited(d, false);
        if (pat === null) fail("unterminated `s' command");
        var rep = delimited(d, true);
        if (rep === null) fail("unterminated `s' command");
        var fl = /^[gpiImMe0-9]*/.exec(script.slice(i))[0];
        i += fl.length;
        var num = /\d+/.exec(fl);
        cmd.global = fl.indexOf('g') >= 0;
        cmd.print = fl.indexOf('p') >= 0;
        cmd.nth = num ? +num[0] : 1;
        cmd.re = makeRe(pat, (/[iI]/.test(fl) ? 'i' : '') + (/[mM]/.test(fl) ? 'm' : ''));
        cmd.rep = rep;
        skipWs();
        if (script[i] === 'w') { var wf = /^w\s*([^\n;]*)/.exec(script.slice(i)); cmd.wfile = wf[1].trim(); i += wf[0].length; }
        if (i < script.length && !/[;\n}#]/.test(script[i])) fail("unknown option to `s'");
      } else if (c === 'y') {
        var yd = script[i++], from = delimited(yd, true), to = delimited(yd, true);
        if (from === null || to === null) fail("unterminated `y' command");
        if (from.length !== to.length) fail("strings for `y' command are different lengths");
        cmd.from = from; cmd.to = to;
      } else if (c === 'a' || c === 'i' || c === 'c') {
        skipWs();
        if (script[i] === '\\') { i++; if (script[i] === '\n') i++; }
        var text = '';
        while (i < script.length && script[i] !== '\n') {
          if (script[i] === '\\' && i + 1 < script.length) { text += script[i + 1] === 'n' ? '\n' : script[i + 1]; i += 2; continue; }
          text += script[i++];
        }
        cmd.text = text;
      } else if (c === ':') {
        var lab = /^[^;\n]*/.exec(script.slice(i))[0];
        i += lab.length;
        if (!lab.trim()) fail('":" lacks a label');
        labels[lab.trim()] = cmds.length;
      } else if (c === 'b' || c === 't' || c === 'T') {
        skipWs();
        var tl = /^[^;\n}]*/.exec(script.slice(i))[0];
        i += tl.length;
        cmd.label = tl.trim();
      } else if (c === 'q' || c === 'Q') {
        skipWs();
        var qm = /^\d+/.exec(script.slice(i));
        if (qm) { cmd.exit = +qm[0]; i += qm[0].length; }
      } else if (c === 'w' || c === 'r') {
        var fnm = /^[^\n]*/.exec(script.slice(i))[0];
        i += fnm.length;
        cmd.file = fnm.trim();
      } else if ('dDpPnNhHgGxlz='.indexOf(c) < 0) { i--; fail('unknown command: `' + c + "'"); }
      cmds.push(cmd);
    }
    if (blocks.length) fail('unmatched `{\'');
    cmds.forEach(function (cm) { if ((cm.c === 'b' || cm.c === 't' || cm.c === 'T') && cm.label && labels[cm.label] == null) throw new SedError("-e expression #1, char 0: can't find label for jump to `" + cm.label + "'"); });
    return { cmds: cmds, labels: labels };
  }
  function sedReplacement(rep, m, groups) {
    var out = '';
    for (var i = 0; i < rep.length; i++) {
      var c = rep[i];
      if (c === '\\' && i + 1 < rep.length) {
        var n = rep[++i];
        if (/[1-9]/.test(n)) out += groups[+n - 1] || '';
        else if (n === '0') out += m;
        else if (n === 'n') out += '\n';
        else if (n === 't') out += '\t';
        else out += n;
        continue;
      }
      out += c === '&' ? m : c;
    }
    return out;
  }
  function runSed(prog, text, opts, ctx) {
    var endNl = text.endsWith('\n'), lines = text.split('\n');
    if (endNl) lines.pop();
    if (!text) lines = [];
    var out = [], hold = '', idx = 0, lineNo = 0, quit = null, lastRe = null, cmds = prog.cmds, ps = '';
    cmds.forEach(function (c) { c.active = false; });
    function isLast() { return idx >= lines.length; }
    function one(a) {
      if (a.t === 'line') return lineNo === a.n;
      if (a.t === 'last') return isLast();
      if (a.t === 'step') return a.step ? lineNo >= a.first && (lineNo - a.first) % a.step === 0 : lineNo === a.first;
      if (a.t === 're') { var re = a.re || lastRe; if (!re) return false; re.lastIndex = 0; return re.test(ps); }
      return false;
    }
    function selected(c) {
      var r;
      if (!c.a1) r = true;
      else if (!c.a2) r = one(c.a1);
      else if (c.active) {
        if (c.a2.t === 'line' ? lineNo >= c.a2.n : c.a2.t === 'plus' ? lineNo >= c.start + c.a2.n : one(c.a2)) c.active = false;
        r = true;
      } else if (one(c.a1)) {
        r = true;
        c.start = lineNo;
        c.active = !(c.a2.t === 'line' && c.a2.n <= lineNo) && !(c.a2.t === 'plus' && c.a2.n === 0);
      } else r = false;
      return r !== c.neg;
    }
    while (idx < lines.length && quit === null) {
      ps = lines[idx++];
      lineNo++;
      var appendQ = [], tflag = false, deleted = false, restart = false;
      for (var pc = 0; pc < cmds.length; pc++) {
        var c = cmds[pc];
        if (c.c === '}' || c.c === ':') continue;
        if (!selected(c)) { if (c.c === '{') pc = c.end; continue; }
        switch (c.c) {
          case 's': {
            var re = c.re || lastRe;
            if (!re) throw new SedError('no previous regular expression');
            lastRe = re;
            var count = 0, did = false, g = new RegExp(re.source, re.flags.replace('g', '') + 'g');
            ps = ps.replace(g, function (m) {
              var groups = Array.prototype.slice.call(arguments, 1, arguments.length - 2);
              count++;
              if ((c.global && count < c.nth) || (!c.global && count !== c.nth)) return m;
              did = true;
              return sedReplacement(c.rep, m, groups);
            });
            if (did) { tflag = true; if (c.print) out.push(ps); if (c.wfile) ctx.fs.writeFile(c.wfile, ps + '\n', { append: true }); }
            break;
          }
          case 'y': ps = ps.split('').map(function (ch) { var k = c.from.indexOf(ch); return k >= 0 ? c.to[k] : ch; }).join(''); break;
          case 'p': out.push(ps); break;
          case 'P': out.push(ps.split('\n')[0]); break;
          case 'd': deleted = true; break;
          case 'D':
            if (ps.indexOf('\n') < 0) { deleted = true; break; }
            ps = ps.slice(ps.indexOf('\n') + 1);
            lines.splice(idx, 0, ps); lineNo--; deleted = true; restart = true;
            break;
          case '=': out.push(String(lineNo)); break;
          case 'a': appendQ.push(c.text); break;
          case 'i': out.push(c.text); break;
          case 'c': if (!c.a2 || !c.active) out.push(c.text); deleted = true; break;
          case 'q': quit = c.exit || 0; break;
          case 'Q': quit = c.exit || 0; deleted = true; break;
          case 'n':
            if (!opts.n) out.push(ps);
            if (isLast()) { quit = 0; deleted = true; } else { ps = lines[idx++]; lineNo++; }
            break;
          case 'N':
            if (isLast()) quit = 0; else { ps += '\n' + lines[idx++]; lineNo++; }
            break;
          case 'h': hold = ps; break;
          case 'H': hold += '\n' + ps; break;
          case 'g': ps = hold; break;
          case 'G': ps += '\n' + hold; break;
          case 'x': { var t = ps; ps = hold; hold = t; break; }
          case 'l': out.push(ps.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n') + '$'); break;
          case 'z': ps = ''; break;
          case 'w': ctx.fs.writeFile(c.file, ps + '\n', { append: true }); break;
          case 'r': { var rf = ctx.fs.read(c.file); if (rf != null) appendQ.push(rf.replace(/\n$/, '')); break; }
          case 'b': pc = c.label ? prog.labels[c.label] - 1 : cmds.length; break;
          case 't': if (tflag) { tflag = false; pc = c.label ? prog.labels[c.label] - 1 : cmds.length; } break;
          case 'T': if (!tflag) pc = c.label ? prog.labels[c.label] - 1 : cmds.length; else tflag = false; break;
        }
        if (deleted || quit !== null) break;
      }
      if (!deleted && !opts.n) out.push(ps);
      out = out.concat(appendQ);
      if (restart) continue;
    }
    var textOut = out.join('\n');
    if (out.length && (endNl || idx < lines.length || quit !== null)) textOut += '\n';
    return { text: textOut, quit: quit };
  }
  reg('sed', function (ctx) {
    var args = ctx.args, scripts = [], files = [], o = { n: false, i: null, E: false }, hadE = false;
    for (var k = 0; k < args.length; k++) {
      var a = args[k];
      if (a === '--quiet' || a === '--silent') o.n = true;
      else if (a === '-e' || a === '--expression') { scripts.push(args[++k] || ''); hadE = true; }
      else if (a.indexOf('--expression=') === 0) { scripts.push(a.slice(13)); hadE = true; }
      else if (a === '--regexp-extended') o.E = true;
      else if (a === '-i' || a === '--in-place') o.i = '';
      else if (/^-i[^-]/.test(a) && !/^-i[nEr]+$/.test(a)) o.i = a.slice(2);
      else if (a.indexOf('--in-place=') === 0) o.i = a.slice(11);
      else if (a === '-f' || a === '--file') {
        var fr = ctx.fs.readFile(args[++k] || '');
        if (!fr.ok) { ctx.err("sed: couldn't open file " + args[k] + ': ' + ERR(fr.code)); return 1; }
        scripts.push(fr.data); hadE = true;
      } else if (/^-[nErsuzi]+e?$/.test(a)) {
        for (var q = 1; q < a.length; q++) {
          var ch = a[q];
          if (ch === 'n') o.n = true; else if (ch === 'E' || ch === 'r') o.E = true; else if (ch === 'i') o.i = '';
          else if (ch === 'e') { scripts.push(args[++k] || ''); hadE = true; }
        }
      } else if (a === '--posix' || a === '--debug' || a === '--sandbox') { /* accepted */ }
      else if (a[0] === '-' && a.length > 1) return usageError(ctx, 'sed', isBB(ctx) ? 'unrecognized option: ' + a.replace(/^-+/, '') : "invalid option -- '" + a.replace(/^-+/, '')[0] + "'", 1);
      else if (!hadE && !scripts.length) scripts.push(a);
      else files.push(a);
    }
    if (!scripts.length) {
      ctx.err('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...');
      return 1;
    }
    var prog;
    try { prog = parseSed(scripts.join('\n'), o.E); } catch (e) { if (e && e.sedError) { ctx.err('sed: ' + e.message); return 1; } throw e; }
    function cantRead(f, code) { ctx.err(isBB(ctx) ? "sed: can't open '" + f + "': " + ERR(code) : "sed: can't read " + f + ': ' + ERR(code)); }
    try {
      if (o.i !== null) {
        if (!files.length) { ctx.err('sed: no input files'); return 1; }
        var c1 = 0;
        files.forEach(function (f) {
          var r = ctx.fs.readFile(f);
          if (!r.ok) { cantRead(f, r.code); c1 = 2; return; }
          var res = runSed(prog, r.data, o, ctx);
          if (o.i) ctx.fs.writeFile(f + o.i, r.data);
          var w = ctx.fs.writeFile(f, res.text);
          if (!w.ok) { ctx.err("sed: couldn't open temporary file " + SH.dirname(ctx.fs.resolve(f)) + '/sedXyZ12a: ' + ERR(w.code)); c1 = 4; }
        });
        return c1;
      }
      var text = '', code = 0;
      (files.length ? files : ['-']).forEach(function (f) {
        var r = f === '-' ? { ok: true, data: ctx.stdin || '' } : ctx.fs.readFile(f);
        if (!r.ok) { cantRead(f, r.code); code = 2; return; }
        text += text && !text.endsWith('\n') ? '\n' + r.data : r.data;
      });
      var res2 = runSed(prog, text, o, ctx);
      ctx.write(res2.text);
      return res2.quit ? res2.quit : code;
    } catch (e) { if (e && e.sedError) { ctx.err('sed: ' + e.message); return 1; } throw e; }
  }, { summary: "Edit text with expressions (sed 's/old/new/g')", usage: 'sed [OPTION]... {script} [input-file]...' });

  /* ------------------------------------------------------------------ awk */

  function AwkError(msg) { this.awkError = true; this.message = msg; }
  var AWK_KW = { BEGIN: 1, END: 1, if: 1, else: 1, while: 1, for: 1, in: 1, do: 1, break: 1, continue: 1, next: 1, exit: 1, delete: 1, function: 1, return: 1, getline: 1, print: 1, printf: 1 };
  var AWK_FUNCS = { length: 1, substr: 1, index: 1, split: 1, sub: 1, gsub: 1, match: 1, sprintf: 1, tolower: 1, toupper: 1, int: 1, sqrt: 1, exp: 1, log: 1, sin: 1, cos: 1, atan2: 1, rand: 1, srand: 1, system: 1, close: 1, fflush: 1 };
  var AWK_OPS = ['+=', '-=', '*=', '/=', '%=', '^=', '==', '<=', '>=', '!=', '++', '--', '&&', '||', '>>', '!~', '**', '{', '}', '(', ')', '[', ']', ';', ',', '+', '-', '*', '/', '%', '^', '!', '>', '<', '|', '?', ':', '~', '$', '='];
  function awkLex(src) {
    var toks = [], i = 0, line = 1;
    function regexAllowed() {
      var t = toks[toks.length - 1];
      if (!t) return true;
      if (t.type === 'num' || t.type === 'str' || t.type === 'name' || t.type === 'builtin' || t.type === 'regex') return false;
      if (t.type === 'op' && (t.v === ')' || t.v === ']' || t.v === '$' || t.v === '++' || t.v === '--')) return false;
      return true;
    }
    while (i < src.length) {
      var c = src[i];
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; line++; continue; }
      if (c === '\n') { toks.push({ type: 'nl', line: line }); i++; line++; continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      var nm = /^(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)/.exec(src.slice(i));
      if (nm && /[0-9.]/.test(c)) { toks.push({ type: 'num', v: parseFloat(nm[0]), line: line }); i += nm[0].length; continue; }
      if (c === '"') {
        var s = '', j = i + 1, map = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', '/': '/', a: '\x07', b: '\b', f: '\f', v: '\v' };
        while (j < src.length && src[j] !== '"') {
          if (src[j] === '\\' && j + 1 < src.length) { s += map[src[j + 1]] != null ? map[src[j + 1]] : '\\' + src[j + 1]; j += 2; continue; }
          if (src[j] === '\n') throw new AwkError('line ' + line + ': runaway string constant "' + s.slice(0, 10) + ' ...');
          s += src[j++];
        }
        if (j >= src.length) throw new AwkError('line ' + line + ': runaway string constant "' + s.slice(0, 10) + ' ...');
        toks.push({ type: 'str', v: s, line: line });
        i = j + 1;
        continue;
      }
      if (c === '/' && regexAllowed()) {
        var r = '', k = i + 1, inBr = false;
        while (k < src.length && (src[k] !== '/' || inBr)) {
          if (src[k] === '\\' && k + 1 < src.length) { r += src[k] + src[k + 1]; k += 2; continue; }
          if (src[k] === '[') inBr = true; else if (src[k] === ']') inBr = false;
          if (src[k] === '\n') throw new AwkError('line ' + line + ': runaway regular expression /' + r.slice(0, 10) + ' ...');
          r += src[k++];
        }
        toks.push({ type: 'regex', v: r, line: line });
        i = k + 1;
        continue;
      }
      if (/[A-Za-z_]/.test(c)) {
        var w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))[0];
        i += w.length;
        toks.push({ type: AWK_KW[w] ? 'kw' : AWK_FUNCS[w] ? 'builtin' : 'name', v: w, line: line });
        continue;
      }
      var op = null;
      for (var q = 0; q < AWK_OPS.length; q++) if (src.startsWith(AWK_OPS[q], i)) { op = AWK_OPS[q]; break; }
      if (!op) throw new AwkError('line ' + line + ': syntax error at or near ' + c);
      toks.push({ type: 'op', v: op === '**' ? '^' : op, line: line });
      i += op.length;
    }
    toks.push({ type: 'eof', line: line });
    return toks;
  }
  function awkParse(src) {
    var toks = awkLex(src), p = 0, inPrint = 0;
    function peek() { return toks[p]; }
    function isOp(v) { return toks[p].type === 'op' && toks[p].v === v; }
    function eat(v) { if (isOp(v)) { p++; return true; } return false; }
    function fail() { var t = toks[p]; throw new AwkError('line ' + t.line + ': syntax error at or near ' + (t.type === 'eof' ? 'end of file' : t.type === 'nl' ? 'end of line' : t.v)); }
    function expect(v) { if (!eat(v)) fail(); }
    function nls() { while (toks[p].type === 'nl') p++; }
    function terms() { while (toks[p].type === 'nl' || isOp(';')) p++; }
    var items = [];
    terms();
    while (peek().type !== 'eof') {
      var t = peek(), item = {};
      if (t.type === 'kw' && (t.v === 'BEGIN' || t.v === 'END')) { p++; nls(); item[t.v === 'BEGIN' ? 'begin' : 'end'] = true; item.action = block(); }
      else if (t.type === 'kw' && t.v === 'function') throw new AwkError('line ' + t.line + ': user-defined functions are not supported in this terminal');
      else {
        if (!isOp('{')) { item.pattern = expr(); if (eat(',')) { nls(); item.pattern2 = expr(); } }
        if (isOp('{')) item.action = block();
      }
      items.push(item);
      terms();
    }
    return items;
    function block() { expect('{'); var list = stmts(); expect('}'); return list; }
    function stmts() {
      var list = [];
      while (true) { terms(); if (isOp('}') || peek().type === 'eof') break; list.push(stmt()); }
      return list;
    }
    function end() {
      if (isOp(';') || peek().type === 'nl') { p++; return; }
      if (isOp('}') || peek().type === 'eof') return;
      fail();
    }
    function body() { nls(); if (isOp(';')) { p++; return { t: 'block', body: [] }; } return stmt(); }
    function stmt() {
      var t = peek();
      if (isOp('{')) return { t: 'block', body: block() };
      if (t.type === 'kw') {
        switch (t.v) {
          case 'if': {
            p++; expect('('); var c = expr(); expect(')');
            var th = body(), save = p;
            terms();
            if (peek().type === 'kw' && peek().v === 'else') { p++; return { t: 'if', c: c, th: th, el: body() }; }
            p = save;
            return { t: 'if', c: c, th: th, el: null };
          }
          case 'while': { p++; expect('('); var wc = expr(); expect(')'); return { t: 'while', c: wc, body: body() }; }
          case 'do': { p++; var db = body(); terms(); if (!(peek().type === 'kw' && peek().v === 'while')) fail(); p++; expect('('); var dc = expr(); expect(')'); end(); return { t: 'do', c: dc, body: db }; }
          case 'for': {
            p++; expect('(');
            if (peek().type === 'name' && toks[p + 1].type === 'kw' && toks[p + 1].v === 'in' && toks[p + 2].type === 'name' && toks[p + 3].type === 'op' && toks[p + 3].v === ')') {
              var k = toks[p].v, arr = toks[p + 2].v;
              p += 4;
              return { t: 'forin', k: k, arr: arr, body: body() };
            }
            var init = isOp(';') ? null : expr(); expect(';'); nls();
            var cond = isOp(';') ? null : expr(); expect(';'); nls();
            var step = isOp(')') ? null : expr(); expect(')');
            return { t: 'for', init: init, cond: cond, step: step, body: body() };
          }
          case 'break': p++; end(); return { t: 'break' };
          case 'continue': p++; end(); return { t: 'continue' };
          case 'next': p++; end(); return { t: 'next' };
          case 'exit': { p++; var e = isOp(';') || isOp('}') || peek().type === 'nl' || peek().type === 'eof' ? null : expr(); end(); return { t: 'exit', e: e }; }
          case 'delete': {
            p++;
            var name = peek().v; p++;
            var idx = null;
            if (eat('[')) { idx = exprList(); expect(']'); }
            end();
            return { t: 'delete', name: name, idx: idx };
          }
          case 'print': case 'printf': {
            p++;
            var args = [];
            inPrint++;
            if (!(isOp(';') || isOp('}') || peek().type === 'nl' || peek().type === 'eof' || isOp('>') || isOp('>>') || isOp('|'))) args = exprList();
            inPrint--;
            if (args.length === 1 && args[0].t === 'group' && args[0].list) args = args[0].list;
            var redirect = null;
            if (isOp('>') || isOp('>>') || isOp('|')) { var rop = toks[p++].v; redirect = { op: rop, target: concat() }; }
            end();
            return { t: t.v, args: args, redirect: redirect };
          }
          case 'getline': throw new AwkError('line ' + t.line + ': getline is not supported in this terminal');
        }
      }
      var ex = expr();
      end();
      return { t: 'expr', e: ex };
    }
    function exprList() { var l = [expr()]; while (eat(',')) { nls(); l.push(expr()); } return l; }
    function isLvalue(n) { return n.t === 'var' || n.t === 'field' || n.t === 'index'; }
    function expr() {
      var left = ternary();
      if (isLvalue(left) && peek().type === 'op' && /^([-+*\/%^]?=)$/.test(peek().v)) {
        var op = toks[p++].v;
        nls();
        return { t: 'assign', op: op, target: left, value: expr() };
      }
      return left;
    }
    function ternary() {
      var c = or();
      if (eat('?')) { nls(); var a = expr(); nls(); expect(':'); nls(); var b = expr(); return { t: 'cond', c: c, a: a, b: b }; }
      return c;
    }
    function or() { var l = and(); while (eat('||')) { nls(); l = { t: 'or', l: l, r: and() }; } return l; }
    function and() { var l = inExpr(); while (eat('&&')) { nls(); l = { t: 'and', l: l, r: inExpr() }; } return l; }
    function inExpr() {
      var l = match();
      while (peek().type === 'kw' && peek().v === 'in') { p++; var arr = toks[p++].v; l = { t: 'in', key: l, arr: arr }; }
      return l;
    }
    function match() {
      var l = cmp();
      while (isOp('~') || isOp('!~')) { var op = toks[p++].v; l = { t: 'match', neg: op === '!~', l: l, r: cmp() }; }
      return l;
    }
    function cmp() {
      var l = concat();
      var t = peek();
      if (t.type === 'op' && /^(<|<=|==|!=|>=|>)$/.test(t.v) && !(inPrint && (t.v === '>'))) { p++; return { t: 'cmp', op: t.v, l: l, r: concat() }; }
      return l;
    }
    function startsPrimary(t) {
      if (t.type === 'num' || t.type === 'str' || t.type === 'name' || t.type === 'builtin' || t.type === 'regex') return true;
      return t.type === 'op' && (t.v === '$' || t.v === '(' || t.v === '!' || t.v === '++' || t.v === '--');
    }
    function concat() {
      var l = additive();
      while (startsPrimary(peek()) && !(peek().type === 'kw')) {
        if (peek().type === 'op' && peek().v === '!' ) break;
        l = { t: 'concat', l: l, r: additive() };
      }
      return l;
    }
    function additive() {
      var l = mult();
      while (isOp('+') || isOp('-')) { var op = toks[p++].v; l = { t: 'arith', op: op, l: l, r: mult() }; }
      return l;
    }
    function mult() {
      var l = unary();
      while (isOp('*') || isOp('/') || isOp('%')) { var op = toks[p++].v; l = { t: 'arith', op: op, l: l, r: unary() }; }
      return l;
    }
    function unary() {
      if (eat('!')) return { t: 'not', e: unary() };
      if (eat('-')) return { t: 'neg', e: unary() };
      if (eat('+')) return { t: 'pos', e: unary() };
      return power();
    }
    function power() {
      var b = postfix();
      if (eat('^')) return { t: 'arith', op: '^', l: b, r: unary() };
      return b;
    }
    function postfix() {
      var e = primary();
      if (isLvalue(e) && (isOp('++') || isOp('--'))) return { t: 'postinc', op: toks[p++].v, e: e };
      return e;
    }
    function primary() {
      var t = peek();
      if (t.type === 'num') { p++; return { t: 'num', v: t.v }; }
      if (t.type === 'str') { p++; return { t: 'str', v: t.v }; }
      if (t.type === 'regex') { p++; return { t: 'regex', v: t.v }; }
      if (isOp('$')) { p++; var fe = isOp('++') || isOp('--') ? primary() : (isOp('(') ? primary() : (peek().type === 'op' && peek().v === '-' ? unary() : primary())); return { t: 'field', e: fe }; }
      if (isOp('(')) {
        p++;
        var saved = inPrint;
        inPrint = 0;
        var inner = expr(), list = null;
        if (isOp(',')) { list = [inner]; while (eat(',')) list.push(expr()); }
        inPrint = saved;
        expect(')');
        if (list && peek().type === 'kw' && peek().v === 'in') { p++; var arr = toks[p++].v; return { t: 'in', key: { t: 'multikey', list: list }, arr: arr }; }
        return { t: 'group', e: inner, list: list };
      }
      if (isOp('++') || isOp('--')) { var op = toks[p++].v; return { t: 'preinc', op: op, e: primary() }; }
      if (t.type === 'name') {
        p++;
        if (eat('[')) { var idx = exprList(); expect(']'); return { t: 'index', name: t.v, idx: idx }; }
        return { t: 'var', name: t.v };
      }
      if (t.type === 'builtin') {
        p++;
        var args = [];
        if (eat('(')) { if (!isOp(')')) { var s2 = inPrint; inPrint = 0; args = exprList(); inPrint = s2; } expect(')'); }
        else if (t.v !== 'length') fail();
        return { t: 'call', name: t.v, args: args };
      }
      fail();
    }
  }
  function awkLooksNumeric(s) { return typeof s === 'string' && /^\s*[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)\s*$/.test(s); }
  function awkNum(v) {
    if (typeof v === 'number') return v;
    if (v === undefined || v === null) return 0;
    var m = /^\s*[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)/.exec(String(v));
    return m ? parseFloat(m[0]) : 0;
  }
  function awkStr(v, fmt) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : formatPrintf(fmt || '%.6g', [String(v)]).text;
    return String(v);
  }
  function awkRun(items, ctx, opts) {
    var vars = { NR: 0, NF: 0, FNR: 0, FS: opts.FS != null ? opts.FS : ' ', OFS: ' ', ORS: '\n', RS: '\n', SUBSEP: '\x1c', RSTART: 0, RLENGTH: -1, FILENAME: '', CONVFMT: '%.6g', OFMT: '%.6g' };
    var arrays = { ENVIRON: Object.assign({}, ctx.env), ARGV: {} }, fields = [''], out = [], seed = 1, files = {};
    Object.keys(opts.vars || {}).forEach(function (k) { vars[k] = opts.vars[k]; });
    function Sig(kind, code) { this.kind = kind; this.code = code; }
    function split(record) {
      var fs = vars.FS;
      if (record === '') return [];
      if (fs === ' ') return record.replace(/^[ \t\n]+|[ \t\n]+$/g, '').split(/[ \t\n]+/).filter(function (x, i, a) { return x !== '' || a.length > 1; });
      if (fs.length === 1 && fs !== '\\') return record.split(fs);
      return record.split(new RegExp(fs));
    }
    function setRecord(rec) { fields = [rec].concat(split(rec)); vars.NF = fields.length - 1; }
    function rebuild() { fields[0] = fields.slice(1, vars.NF + 1).map(function (x) { return awkStr(x); }).join(awkStr(vars.OFS)); }
    function getField(i) { i = Math.floor(awkNum(i)); if (i < 0) throw new AwkError('run time error: trying to access out of range field ' + i); return i < fields.length ? fields[i] : ''; }
    function setField(i, v) {
      i = Math.floor(awkNum(i));
      if (i === 0) { setRecord(awkStr(v)); return; }
      while (fields.length <= i) fields.push('');
      fields[i] = awkStr(v);
      if (i > vars.NF) vars.NF = i;
      rebuild();
    }
    function arr(name) { if (!arrays[name] || typeof arrays[name] !== 'object') arrays[name] = {}; return arrays[name]; }
    function key(list) { return list.map(function (e) { return awkStr(ev(e)); }).join(vars.SUBSEP); }
    function getVar(name) { if (name === 'NF') return vars.NF; return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined; }
    function assignTo(target, value) {
      if (target.t === 'var') { if (target.name === 'NF') { vars.NF = Math.floor(awkNum(value)); fields.length = vars.NF + 1; rebuild(); } else vars[target.name] = value; }
      else if (target.t === 'field') setField(ev(target.e), value);
      else if (target.t === 'index') arr(target.name)[key(target.idx)] = value;
      return value;
    }
    function read(target) {
      if (target.t === 'var') return getVar(target.name);
      if (target.t === 'field') return getField(ev(target.e));
      if (target.t === 'index') { var a = arr(target.name), k = key(target.idx); return Object.prototype.hasOwnProperty.call(a, k) ? a[k] : undefined; }
      return ev(target);
    }
    function toRegex(node) {
      if (node.t === 'regex') return new RegExp(posixRegex(node.v, true));
      return new RegExp(posixRegex(awkStr(ev(node)), true));
    }
    function arith(op, a, b) {
      a = awkNum(a); b = awkNum(b);
      switch (op) {
        case '+': return a + b; case '-': return a - b; case '*': return a * b;
        case '/': if (b === 0) throw new AwkError('division by zero'); return a / b;
        case '%': if (b === 0) throw new AwkError('division by zero in %'); return a % b;
        case '^': return Math.pow(a, b);
      }
      return 0;
    }
    function numericish(node, v) { return node.t !== 'str' && node.t !== 'concat' && (typeof v === 'number' || v === undefined || awkLooksNumeric(v)); }
    function ev(n) {
      switch (n.t) {
        case 'num': return n.v;
        case 'str': return n.v;
        case 'regex': return new RegExp(posixRegex(n.v, true)).test(fields[0]) ? 1 : 0;
        case 'group': return ev(n.e);
        case 'field': return getField(ev(n.e));
        case 'var': return getVar(n.name);
        case 'index': return read(n);
        case 'assign': {
          var value = n.op === '=' ? ev(n.value) : arith(n.op[0], read(n.target), ev(n.value));
          if (n.op === '=' && typeof value === 'string' && n.value.t !== 'str' && awkLooksNumeric(value) && false) value = +value;
          return assignTo(n.target, value);
        }
        case 'cond': return truthy(ev(n.c)) ? ev(n.a) : ev(n.b);
        case 'or': return truthy(ev(n.l)) || truthy(ev(n.r)) ? 1 : 0;
        case 'and': return truthy(ev(n.l)) && truthy(ev(n.r)) ? 1 : 0;
        case 'in': return Object.prototype.hasOwnProperty.call(arr(n.arr), n.key.t === 'multikey' ? key(n.key.list) : awkStr(ev(n.key))) ? 1 : 0;
        case 'match': { var res = toRegex(n.r).test(awkStr(ev(n.l))); return (res !== n.neg) ? 1 : 0; }
        case 'cmp': {
          var a = ev(n.l), b = ev(n.r), r;
          if (numericish(n.l, a) && numericish(n.r, b)) { var x = awkNum(a), y = awkNum(b); r = x < y ? -1 : x > y ? 1 : 0; }
          else { var s1 = awkStr(a), s2 = awkStr(b); r = s1 < s2 ? -1 : s1 > s2 ? 1 : 0; }
          return ({ '<': r < 0, '<=': r <= 0, '==': r === 0, '!=': r !== 0, '>=': r >= 0, '>': r > 0 })[n.op] ? 1 : 0;
        }
        case 'concat': return awkStr(ev(n.l), vars.CONVFMT) + awkStr(ev(n.r), vars.CONVFMT);
        case 'arith': return arith(n.op, ev(n.l), ev(n.r));
        case 'not': return truthy(ev(n.e)) ? 0 : 1;
        case 'neg': return -awkNum(ev(n.e));
        case 'pos': return awkNum(ev(n.e));
        case 'preinc': { var pv = awkNum(read(n.e)) + (n.op === '++' ? 1 : -1); assignTo(n.e, pv); return pv; }
        case 'postinc': { var old = awkNum(read(n.e)); assignTo(n.e, old + (n.op === '++' ? 1 : -1)); return old; }
        case 'call': return call(n);
      }
      throw new AwkError('run time error: cannot evaluate ' + n.t);
    }
    function truthy(v) { if (typeof v === 'number') return v !== 0; if (v === undefined) return false; return v !== '' && !(awkLooksNumeric(v) && +v === 0 && false); }
    function call(n) {
      var a = n.args;
      switch (n.name) {
        case 'length':
          if (!a.length) return fields[0].length;
          if (a[0].t === 'var' && arrays[a[0].name]) return Object.keys(arrays[a[0].name]).length;
          return awkStr(ev(a[0])).length;
        case 'substr': {
          var s = awkStr(ev(a[0])), m = Math.round(awkNum(ev(a[1]))), len = a[2] ? Math.round(awkNum(ev(a[2]))) : Infinity;
          var start = Math.max(1, m), stop = len === Infinity ? s.length + 1 : m + len;
          return start >= stop ? '' : s.slice(start - 1, stop - 1);
        }
        case 'index': { var hay = awkStr(ev(a[0])), nd = awkStr(ev(a[1])); return hay.indexOf(nd) + 1; }
        case 'split': {
          var str = awkStr(ev(a[0])), target = arrays[a[1].name] = {}, parts;
          var sep = a[2] ? (a[2].t === 'regex' ? new RegExp(posixRegex(a[2].v, true)) : awkStr(ev(a[2]))) : vars.FS;
          if (sep === ' ') parts = str.trim() ? str.trim().split(/[ \t\n]+/) : [];
          else parts = str === '' ? [] : str.split(typeof sep === 'string' && sep.length === 1 ? sep : new RegExp(typeof sep === 'string' ? sep : sep.source));
          parts.forEach(function (x, i) { target[i + 1] = x; });
          return parts.length;
        }
        case 'sub': case 'gsub': {
          var re = toRegex(a[0]), repl = awkStr(ev(a[1])), tgt = a[2] || { t: 'field', e: { t: 'num', v: 0 } }, count = 0;
          var src = awkStr(read(tgt));
          var g = new RegExp(re.source, n.name === 'gsub' ? 'g' : '');
          var outS = src.replace(g, function (m) {
            count++;
            return repl.replace(/\\\\|\\&|&/g, function (x) { return x === '&' ? m : x === '\\&' ? '&' : '\\'; });
          });
          if (count) assignTo(tgt, outS);
          return count;
        }
        case 'match': {
          var ms = awkStr(ev(a[0])), mm = toRegex(a[1]).exec(ms);
          vars.RSTART = mm ? mm.index + 1 : 0;
          vars.RLENGTH = mm ? mm[0].length : -1;
          return vars.RSTART;
        }
        case 'sprintf': return formatPrintf(awkStr(ev(a[0])), a.slice(1).map(function (x) { return awkStr(ev(x)); })).text;
        case 'tolower': return awkStr(ev(a[0])).toLowerCase();
        case 'toupper': return awkStr(ev(a[0])).toUpperCase();
        case 'int': return Math.trunc(awkNum(ev(a[0])));
        case 'sqrt': return Math.sqrt(awkNum(ev(a[0])));
        case 'exp': return Math.exp(awkNum(ev(a[0])));
        case 'log': return Math.log(awkNum(ev(a[0])));
        case 'sin': return Math.sin(awkNum(ev(a[0])));
        case 'cos': return Math.cos(awkNum(ev(a[0])));
        case 'atan2': return Math.atan2(awkNum(ev(a[0])), awkNum(ev(a[1])));
        case 'rand': seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648;
        case 'srand': { var prev = seed; seed = a.length ? Math.floor(awkNum(ev(a[0]))) : 0; return prev; }
        case 'system': case 'close': case 'fflush': return 0;
      }
      return '';
    }
    function emit(text, redirect) {
      if (!redirect) { out.push(text); return; }
      var target = awkStr(ev(redirect.target));
      if (redirect.op === '|') { out.push(text); return; }
      var append = redirect.op === '>>' || files[target];
      ctx.fs.writeFile(target, text, { append: !!append });
      files[target] = true;
    }
    function exec(list) {
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        switch (s.t) {
          case 'block': exec(s.body); break;
          case 'expr': ev(s.e); break;
          case 'print':
            emit((s.args.length ? s.args.map(function (x) { return awkStr(ev(x), vars.OFMT); }).join(awkStr(vars.OFS)) : fields[0]) + awkStr(vars.ORS), s.redirect);
            break;
          case 'printf':
            if (!s.args.length) throw new AwkError('run time error: printf: no format');
            emit(formatPrintf(awkStr(ev(s.args[0])), s.args.slice(1).map(function (x) { var v = ev(x); return typeof v === 'number' ? String(v) : awkStr(v); })).text, s.redirect);
            break;
          case 'if': if (truthy(ev(s.c))) exec([s.th]); else if (s.el) exec([s.el]); break;
          case 'while': loop(function () { return truthy(ev(s.c)); }, s.body, null); break;
          case 'do': { var first = true; loop(function () { if (first) { first = false; return true; } return truthy(ev(s.c)); }, s.body, null); break; }
          case 'for': if (s.init) ev(s.init); loop(function () { return s.cond ? truthy(ev(s.cond)) : true; }, s.body, s.step); break;
          case 'forin': {
            var keys = Object.keys(arr(s.arr)), stop = false;
            for (var k = 0; k < keys.length && !stop; k++) {
              vars[s.k] = keys[k];
              try { exec([s.body]); } catch (e) { if (e instanceof Sig && e.kind === 'break') stop = true; else if (!(e instanceof Sig && e.kind === 'continue')) throw e; }
            }
            break;
          }
          case 'break': throw new Sig('break');
          case 'continue': throw new Sig('continue');
          case 'next': throw new Sig('next');
          case 'exit': throw new Sig('exit', s.e ? Math.floor(awkNum(ev(s.e))) : 0);
          case 'delete': if (s.idx) delete arr(s.name)[key(s.idx)]; else arrays[s.name] = {}; break;
        }
      }
    }
    function loop(cond, bodyNode, step) {
      for (var guard = 0; guard < 1000000 && cond(); guard++) {
        try { exec([bodyNode]); } catch (e) { if (e instanceof Sig && e.kind === 'break') return; if (!(e instanceof Sig && e.kind === 'continue')) throw e; }
        if (step) ev(step);
      }
    }
    var code = 0, exited = false;
    function runItems(filter) {
      for (var i = 0; i < items.length; i++) if (filter(items[i])) exec(items[i].action || [{ t: 'print', args: [] }]);
    }
    try { runItems(function (it) { return it.begin; }); } catch (e) { if (e instanceof Sig && e.kind === 'exit') { exited = true; code = e.code; } else throw e; }
    var main = items.filter(function (it) { return !it.begin && !it.end; });
    if (!exited && (main.length || items.some(function (it) { return it.end; }))) {
      var inputs = opts.files.length ? opts.files : ['-'];
      outer:
      for (var fi = 0; fi < inputs.length; fi++) {
        var f = inputs[fi], m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(f);
        if (m) { vars[m[1]] = m[2]; continue; }
        var r = readArg(ctx, f, 'awk');
        if (!r) { code = 2; continue; }
        vars.FILENAME = f === '-' ? '' : f;
        vars.FNR = 0;
        var lines = toLines(r.data);
        for (var li = 0; li < lines.length; li++) {
          vars.NR++; vars.FNR++;
          setRecord(lines[li]);
          try {
            for (var ii = 0; ii < main.length; ii++) {
              var it = main[ii], hit;
              if (it.pattern2) {
                if (it.inRange) { hit = true; if (truthy(ev(it.pattern2))) it.inRange = false; }
                else if (truthy(ev(it.pattern))) { hit = true; it.inRange = !truthy(ev(it.pattern2)); }
                else hit = false;
              } else hit = !it.pattern || truthy(ev(it.pattern));
              if (hit) exec(it.action || [{ t: 'print', args: [] }]);
            }
          } catch (e) {
            if (e instanceof Sig && e.kind === 'next') continue;
            if (e instanceof Sig && e.kind === 'exit') { code = e.code; exited = true; break outer; }
            throw e;
          }
        }
      }
    }
    try { runItems(function (it) { return it.end; }); } catch (e) { if (e instanceof Sig && e.kind === 'exit') code = e.code; else throw e; }
    return { text: out.join(''), code: code };
  }
  reg('awk', function (ctx) {
    var args = ctx.args.slice(), FS = null, vars = {}, prog = null, files = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (prog === null && a === '-F') { FS = args[++i]; continue; }
      if (prog === null && /^-F./.test(a)) { FS = a.slice(2); continue; }
      if (prog === null && a === '-v') { var m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(args[++i] || ''); if (m) vars[m[1]] = interpretEscapes(m[2], false).text; continue; }
      if (prog === null && a === '-f') { var fr = ctx.fs.readFile(args[++i] || ''); if (!fr.ok) { ctx.err('awk: couldn\'t open file ' + args[i]); return 2; } prog = fr.data; continue; }
      if (prog === null && a === '--') continue;
      if (prog === null && /^-/.test(a) && a !== '-') { ctx.err('awk: not an option: ' + a); return 2; }
      if (prog === null) prog = a; else files.push(a);
    }
    if (prog === null) { ctx.err('usage: awk [-F value] [-v var=value] [--] \'program text\' [file ...]'); return 2; }
    if (FS === 't' || FS === '\\t') FS = '\t';
    var items;
    try { items = awkParse(prog); }
    catch (e) { if (e && e.awkError) { ctx.err('awk: ' + e.message); return 2; } throw e; }
    try {
      var res = awkRun(items, ctx, { FS: FS, vars: vars, files: files });
      ctx.write(res.text);
      return res.code;
    } catch (e) { if (e && e.awkError) { ctx.err('awk: ' + e.message); return 2; } throw e; }
  }, { summary: "Pattern scanning (awk '{print $1}')", usage: "awk [-F fs] [-v var=value] 'program' [file ...]" });

  /* ------------------------------------------------------------------ jq */

  function JqError(msg, kind) { this.jqError = true; this.message = msg; this.kind = kind || 'runtime'; }
  function jqCompileError(desc) { return new JqError('syntax error, unexpected ' + desc + ' (Unix shell quoting issues?) at <top-level>, line 1:', 'compile'); }
  function jqString(src, i) {
    var parts = [], cur = '', j = i + 1, map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
    while (j < src.length && src[j] !== '"') {
      if (src[j] === '\\') {
        var n = src[j + 1];
        if (n === '(') {
          var depth = 1, k = j + 2, inStr = false;
          for (; k < src.length; k++) {
            var ch = src[k];
            if (inStr) { if (ch === '\\') k++; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') inStr = true; else if (ch === '(') depth++; else if (ch === ')') { depth--; if (!depth) break; }
          }
          if (cur) { parts.push(cur); cur = ''; }
          parts.push({ expr: src.slice(j + 2, k) });
          j = k + 1;
          continue;
        }
        if (n === 'u') { cur += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)); j += 6; continue; }
        cur += map[n] != null ? map[n] : n;
        j += 2;
        continue;
      }
      cur += src[j++];
    }
    if (j >= src.length) throw jqCompileError('end of file');
    if (cur || !parts.length) parts.push(cur);
    return { parts: parts, end: j + 1 };
  }
  var JQ_OPS = ['?//', '//=', '|=', '+=', '-=', '*=', '/=', '%=', '==', '!=', '<=', '>=', '//', '..', '|', ',', '.', '[', ']', '{', '}', '(', ')', ':', ';', '<', '>', '+', '-', '*', '/', '%', '=', '?'];
  function jqLex(src) {
    var toks = [], i = 0;
    while (i < src.length) {
      var c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '"') { var s = jqString(src, i); toks.push({ t: 'str', parts: s.parts }); i = s.end; continue; }
      if (/\d/.test(c) || (c === '.' && /\d/.test(src[i + 1] || ''))) {
        var m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i));
        toks.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue;
      }
      if (c === '.' && /[A-Za-z_]/.test(src[i + 1] || '')) { var f = /^\.([A-Za-z_][A-Za-z0-9_]*)/.exec(src.slice(i)); toks.push({ t: 'field', v: f[1] }); i += f[0].length; continue; }
      if (c === '.' && src[i + 1] === '"') { var fs = jqString(src, i + 1); toks.push({ t: 'fieldstr', parts: fs.parts }); i = fs.end; continue; }
      if (c === '$') {
        var v = /^\$(__loc__|[A-Za-z_][A-Za-z0-9_]*)/.exec(src.slice(i));
        if (!v) throw jqCompileError("'$'");
        toks.push({ t: 'var', v: v[1] }); i += v[0].length; continue;
      }
      if (c === '@') { var fm = /^@([A-Za-z0-9_]+)/.exec(src.slice(i)); if (!fm) throw jqCompileError("'@'"); toks.push({ t: 'format', v: fm[1] }); i += fm[0].length; continue; }
      if (/[A-Za-z_]/.test(c)) { var w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))[0]; toks.push({ t: 'ident', v: w }); i += w.length; continue; }
      var op = null;
      for (var q = 0; q < JQ_OPS.length; q++) if (src.startsWith(JQ_OPS[q], i)) { op = JQ_OPS[q]; break; }
      if (!op) throw jqCompileError('INVALID_CHARACTER');
      toks.push({ t: 'op', v: op });
      i += op.length;
    }
    toks.push({ t: 'eof' });
    return toks;
  }
  function jqParse(src) {
    var toks = jqLex(src), p = 0;
    function peek() { return toks[p]; }
    function isOp(v) { return toks[p].t === 'op' && toks[p].v === v; }
    function isId(v) { return toks[p].t === 'ident' && toks[p].v === v; }
    function eat(v) { if (isOp(v)) { p++; return true; } return false; }
    function fail() {
      var k = toks[p];
      throw jqCompileError(k.t === 'eof' ? 'end of file' : k.t === 'op' ? "'" + k.v + "'" : k.t === 'ident' ? 'IDENT ' + k.v : k.t === 'num' ? 'LITERAL' : k.t === 'str' ? 'QQSTRING_START' : k.t.toUpperCase());
    }
    function expect(v) { if (!eat(v)) fail(); }
    function expectId(v) { if (isId(v)) { p++; return; } fail(); }
    function strNode(parts) {
      if (parts.every(function (x) { return typeof x === 'string'; })) return { t: 'lit', v: parts.join('') };
      return { t: 'interp', parts: parts.map(function (x) { return typeof x === 'string' ? x : jqParse(x.expr); }) };
    }
    var ast = pipe();
    if (peek().t !== 'eof') fail();
    return ast;
    function pipe() {
      var left = comma();
      if (isId('as')) {
        p++;
        if (peek().t !== 'var') fail();
        var name = toks[p++].v;
        expect('|');
        return { t: 'as', src: left, name: name, body: pipe() };
      }
      if (eat('|')) return { t: 'pipe', l: left, r: pipe() };
      return left;
    }
    function comma() { var l = alt(); while (eat(',')) l = { t: 'comma', l: l, r: alt() }; return l; }
    function alt() { var l = assign(); if (eat('//')) return { t: 'alt', l: l, r: alt() }; return l; }
    function assign() {
      var l = or();
      var ops = ['=', '|=', '+=', '-=', '*=', '/=', '%=', '//='];
      for (var i = 0; i < ops.length; i++) if (isOp(ops[i])) { p++; return { t: 'assign', op: ops[i], l: l, r: alt() }; }
      return l;
    }
    function or() { var l = and(); while (isId('or')) { p++; l = { t: 'or', l: l, r: and() }; } return l; }
    function and() { var l = cmp(); while (isId('and')) { p++; l = { t: 'and', l: l, r: cmp() }; } return l; }
    function cmp() {
      var l = add();
      var ops = ['==', '!=', '<=', '>=', '<', '>'];
      for (var i = 0; i < ops.length; i++) if (isOp(ops[i])) { p++; return { t: 'cmp', op: ops[i], l: l, r: add() }; }
      return l;
    }
    function add() { var l = mul(); while (isOp('+') || isOp('-')) { var op = toks[p++].v; l = { t: 'arith', op: op, l: l, r: mul() }; } return l; }
    function mul() { var l = unary(); while (isOp('*') || isOp('/') || isOp('%')) { var op = toks[p++].v; l = { t: 'arith', op: op, l: l, r: unary() }; } return l; }
    function unary() { if (isOp('-') && !(toks[p + 1] && toks[p + 1].t === 'num' && false)) { p++; return { t: 'neg', e: postfix() }; } return postfix(); }
    function postfix() {
      var e = term();
      while (true) {
        var k = peek();
        if (k.t === 'field') { p++; e = { t: 'index', e: e, key: { t: 'lit', v: k.v } }; continue; }
        if (k.t === 'fieldstr') { p++; e = { t: 'index', e: e, key: strNode(k.parts) }; continue; }
        if (isOp('.') && toks[p + 1].t === 'op' && toks[p + 1].v === '[') { p++; continue; }
        if (isOp('[')) {
          p++;
          if (eat(']')) { e = { t: 'iter', e: e }; continue; }
          if (eat(':')) { var hi0 = pipe(); expect(']'); e = { t: 'slice', e: e, lo: null, hi: hi0 }; continue; }
          var key = pipe();
          if (eat(':')) { var hi = isOp(']') ? null : pipe(); expect(']'); e = { t: 'slice', e: e, lo: key, hi: hi }; continue; }
          expect(']');
          e = { t: 'index', e: e, key: key };
          continue;
        }
        if (isOp('?')) { p++; e = { t: 'try', e: e, c: null }; continue; }
        break;
      }
      return e;
    }
    function term() {
      var k = peek();
      if (k.t === 'num') { p++; return { t: 'lit', v: k.v }; }
      if (k.t === 'str') { p++; return strNode(k.parts); }
      if (k.t === 'format') {
        p++;
        if (peek().t === 'str') { var s = toks[p++]; var n = strNode(s.parts); return { t: 'fmtstr', fmt: k.v, node: n }; }
        return { t: 'format', fmt: k.v };
      }
      if (k.t === 'field') { p++; return { t: 'index', e: { t: 'id' }, key: { t: 'lit', v: k.v } }; }
      if (k.t === 'fieldstr') { p++; return { t: 'index', e: { t: 'id' }, key: strNode(k.parts) }; }
      if (k.t === 'var') { p++; return { t: 'var', name: k.v }; }
      if (k.t === 'op') {
        if (k.v === '.') { p++; return { t: 'id' }; }
        if (k.v === '..') { p++; return { t: 'recurse' }; }
        if (k.v === '(') { p++; var e = pipe(); expect(')'); return e; }
        if (k.v === '[') { p++; if (eat(']')) return { t: 'array', e: null }; var e2 = pipe(); expect(']'); return { t: 'array', e: e2 }; }
        if (k.v === '{') { p++; return object(); }
        if (k.v === '-') { p++; return { t: 'neg', e: postfix() }; }
      }
      if (k.t === 'ident') {
        switch (k.v) {
          case 'if': return ifExpr();
          case 'reduce': {
            p++;
            var source = postfix();
            expectId('as');
            if (peek().t !== 'var') fail();
            var name = toks[p++].v;
            expect('('); var init = pipe(); expect(';'); var update = pipe(); expect(')');
            return { t: 'reduce', source: source, name: name, init: init, update: update };
          }
          case 'try': { p++; var body = postfix(), c = null; if (isId('catch')) { p++; c = postfix(); } return { t: 'try', e: body, c: c }; }
          case 'true': p++; return { t: 'lit', v: true };
          case 'false': p++; return { t: 'lit', v: false };
          case 'null': p++; return { t: 'lit', v: null };
          case 'def': throw new JqError('function definitions (def) are not supported in this terminal', 'compile');
        }
        p++;
        var args = [];
        if (eat('(')) { args.push(pipe()); while (eat(';')) args.push(pipe()); expect(')'); }
        return { t: 'call', name: k.v, args: args };
      }
      fail();
    }
    function ifExpr() {
      p++;
      var c = pipe();
      expectId('then');
      var a = pipe(), b = null;
      if (isId('elif')) return { t: 'if', c: c, a: a, b: ifExpr() };
      if (isId('else')) { p++; b = pipe(); }
      expectId('end');
      return { t: 'if', c: c, a: a, b: b };
    }
    function object() {
      var entries = [];
      if (eat('}')) return { t: 'object', entries: entries };
      while (true) {
        var k = peek(), key, val = null;
        if (k.t === 'ident' || k.t === 'field') { p++; key = { t: 'lit', v: k.v }; }
        else if (k.t === 'var') { p++; key = { t: 'lit', v: k.v }; val = { t: 'var', name: k.v }; }
        else if (k.t === 'str') { p++; key = strNode(k.parts); }
        else if (k.t === 'format') { p++; key = { t: 'format', fmt: k.v }; }
        else if (isOp('(')) { p++; key = pipe(); expect(')'); }
        else if (k.t === 'num') { p++; key = { t: 'lit', v: String(k.v) }; }
        else fail();
        if (eat(':')) {
          val = alt();
          while (eat('|')) val = { t: 'pipe', l: val, r: alt() };
        } else if (!val) val = { t: 'index', e: { t: 'id' }, key: key };
        entries.push({ key: key, val: val });
        if (eat(',')) continue;
        expect('}');
        break;
      }
      return { t: 'object', entries: entries };
    }
  }
  function jqType(v) { return v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v; }
  function jqTruthy(v) { return !(v === null || v === undefined || v === false); }
  function jqShort(v) { var s = JSON.stringify(v); return s && s.length > 11 ? s.slice(0, 10) + '...' : s; }
  var JQ_ORDER = { null: 0, boolean: 1, number: 2, string: 3, array: 4, object: 5 };
  function jqCompare(a, b) {
    var ta = jqType(a), tb = jqType(b);
    if (ta !== tb) {
      if (ta === 'boolean' && tb === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
      return JQ_ORDER[ta] - JQ_ORDER[tb];
    }
    if (ta === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
    if (ta === 'number') return a - b;
    if (ta === 'string') return a < b ? -1 : a > b ? 1 : 0;
    if (ta === 'array') {
      for (var i = 0; i < Math.min(a.length, b.length); i++) { var c = jqCompare(a[i], b[i]); if (c) return c; }
      return a.length - b.length;
    }
    if (ta === 'object') {
      var ka = Object.keys(a).sort(), kb = Object.keys(b).sort(), ck = jqCompare(ka, kb);
      if (ck) return ck;
      for (var j = 0; j < ka.length; j++) { var cv = jqCompare(a[ka[j]], b[ka[j]]); if (cv) return cv; }
      return 0;
    }
    return 0;
  }
  function jqIndex(v, k) {
    if (v === null || v === undefined) return null;
    if (typeof k === 'string') {
      if (jqType(v) === 'object') return Object.prototype.hasOwnProperty.call(v, k) ? v[k] : null;
      throw new JqError('Cannot index ' + jqType(v) + ' with "' + k + '"');
    }
    if (typeof k === 'number') {
      if (Array.isArray(v)) { var i = Math.floor(k); if (i < 0) i += v.length; return i >= 0 && i < v.length ? v[i] : null; }
      throw new JqError('Cannot index ' + jqType(v) + ' with number');
    }
    throw new JqError('Cannot index ' + jqType(v) + ' with ' + jqType(k));
  }
  function jqIter(v) {
    if (Array.isArray(v)) return v.slice();
    if (jqType(v) === 'object') return Object.keys(v).map(function (k) { return v[k]; });
    throw new JqError('Cannot iterate over ' + jqType(v) + (v === null || v === undefined ? '' : ' (' + jqShort(v) + ')'));
  }
  function jqArith(op, a, b) {
    var ta = jqType(a), tb = jqType(b);
    if (op === '+') {
      if (a === null) return b;
      if (b === null) return a;
      if (ta === 'number' && tb === 'number') return a + b;
      if (ta === 'string' && tb === 'string') return a + b;
      if (ta === 'array' && tb === 'array') return a.concat(b);
      if (ta === 'object' && tb === 'object') return Object.assign({}, a, b);
    } else if (op === '-') {
      if (ta === 'number' && tb === 'number') return a - b;
      if (ta === 'array' && tb === 'array') return a.filter(function (x) { return !b.some(function (y) { return jqCompare(x, y) === 0; }); });
    } else if (op === '*') {
      if (ta === 'number' && tb === 'number') return a * b;
      if (ta === 'string' && tb === 'number') return b > 0 ? new Array(Math.floor(b) + 1).join(a) : null;
      if (ta === 'object' && tb === 'object') return deepMerge(a, b);
    } else if (op === '/') {
      if (ta === 'number' && tb === 'number') { if (b === 0) throw new JqError(a + ' (number) and ' + b + ' (number) cannot be divided because the divisor is zero'); return a / b; }
      if (ta === 'string' && tb === 'string') return a.split(b);
    } else if (op === '%') {
      if (ta === 'number' && tb === 'number') { if (Math.trunc(b) === 0) throw new JqError(a + ' (number) and ' + b + ' (number) cannot be divided because the divisor is zero'); return Math.trunc(a) % Math.trunc(b); }
    }
    var verb = { '+': 'added', '-': 'subtracted', '*': 'multiplied', '/': 'divided', '%': 'divided' }[op];
    throw new JqError(ta + ' (' + jqShort(a) + ') and ' + tb + ' (' + jqShort(b) + ') cannot be ' + verb);
  }
  function deepMerge(a, b) {
    var out = Object.assign({}, a);
    Object.keys(b).forEach(function (k) { out[k] = jqType(out[k]) === 'object' && jqType(b[k]) === 'object' ? deepMerge(out[k], b[k]) : b[k]; });
    return out;
  }
  function flatMap(list, fn) { var out = []; list.forEach(function (x) { Array.prototype.push.apply(out, fn(x)); }); return out; }
  function jqToString(v) { return typeof v === 'string' ? v : JSON.stringify(v); }
  function jqGetPath(v, path) { for (var i = 0; i < path.length; i++) { if (v === null || v === undefined) return null; v = jqIndex(v, path[i]); } return v; }
  function jqSetPath(v, path, value) {
    if (!path.length) return value;
    var k = path[0], rest = path.slice(1);
    if (typeof k === 'number') {
      var arr = Array.isArray(v) ? v.slice() : (v == null ? [] : (function () { throw new JqError('Cannot index ' + jqType(v) + ' with number'); })());
      var i = k < 0 ? arr.length + k : k;
      while (arr.length < i) arr.push(null);
      arr[i] = jqSetPath(arr[i] === undefined ? null : arr[i], rest, value);
      return arr;
    }
    if (v != null && jqType(v) !== 'object') throw new JqError('Cannot index ' + jqType(v) + ' with "' + k + '"');
    var obj = Object.assign({}, v || {});
    obj[k] = jqSetPath(Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null, rest, value);
    return obj;
  }
  function jqDelPaths(v, paths) {
    paths.sort(function (a, b) { return jqCompare(b, a); }).forEach(function (path) {
      if (!path.length) { v = null; return; }
      var parent = jqGetPath(v, path.slice(0, -1)), last = path[path.length - 1];
      if (parent === null || parent === undefined) return;
      var copy = Array.isArray(parent) ? parent.slice() : Object.assign({}, parent);
      if (Array.isArray(copy)) copy.splice(last < 0 ? copy.length + last : last, 1); else delete copy[last];
      v = jqSetPath(v, path.slice(0, -1), copy);
    });
    return v;
  }
  function jqPaths(node, input, env) {
    switch (node.t) {
      case 'id': return [[]];
      case 'index': return flatMap(jqPaths(node.e, input, env), function (p) { return jqEval(node.key, input, env).map(function (k) { return p.concat([k]); }); });
      case 'iter': return flatMap(jqPaths(node.e, input, env), function (p) {
        var v = jqGetPath(input, p);
        if (Array.isArray(v)) return v.map(function (x, i) { return p.concat([i]); });
        if (jqType(v) === 'object') return Object.keys(v).map(function (k) { return p.concat([k]); });
        if (v === null) return [];
        throw new JqError('Cannot iterate over ' + jqType(v));
      });
      case 'pipe': return flatMap(jqPaths(node.l, input, env), function (p) { return jqPaths(node.r, jqGetPath(input, p), env).map(function (q) { return p.concat(q); }); });
      case 'comma': return jqPaths(node.l, input, env).concat(jqPaths(node.r, input, env));
      case 'try': try { return jqPaths(node.e, input, env); } catch (e) { if (e.jqError) return []; throw e; }
      case 'call':
        if (node.name === 'select') return jqEval(node.args[0], input, env).filter(jqTruthy).map(function () { return []; });
        if (node.name === 'empty') return [];
        if (node.name === 'recurse' || node.name === '..') return allPaths(input, true);
        break;
      case 'recurse': return allPaths(input, true);
      case 'if': return flatMap(jqEval(node.c, input, env), function (c) { return jqTruthy(c) ? jqPaths(node.a, input, env) : node.b ? jqPaths(node.b, input, env) : [[]]; });
    }
    throw new JqError('Invalid path expression with result ' + jqShort(jqEval(node, input, env)[0]));
  }
  function allPaths(v, includeRoot) {
    var out = includeRoot ? [[]] : [];
    (function walk(x, p) {
      if (Array.isArray(x)) x.forEach(function (y, i) { out.push(p.concat([i])); walk(y, p.concat([i])); });
      else if (jqType(x) === 'object') Object.keys(x).forEach(function (k) { out.push(p.concat([k])); walk(x[k], p.concat([k])); });
    })(v, []);
    return out;
  }
  function jqFormat(fmt, v) {
    switch (fmt) {
      case 'text': return jqToString(v);
      case 'json': return JSON.stringify(v);
      case 'base64': return SH.b64encode(jqToString(v));
      case 'base64d': { var d = SH.b64decode(jqToString(v)); if (!d.ok && !d.text) throw new JqError(jqToString(v) + ' is not valid base64 data'); return d.text; }
      case 'uri': return encodeURIComponent(jqToString(v)).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
      case 'html': return jqToString(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
      case 'sh': return (Array.isArray(v) ? v : [v]).map(function (x) { if (typeof x === 'string') return quoteShell(x); if (x !== null && typeof x === 'object') throw new JqError(jqType(x) + ' (' + jqShort(x) + ') can not be escaped for shell'); return JSON.stringify(x); }).join(' ');
      case 'csv': case 'tsv':
        if (!Array.isArray(v)) throw new JqError(jqType(v) + ' (' + jqShort(v) + ') cannot be ' + fmt + '-formatted, only an array can be');
        return v.map(function (x) {
          if (typeof x === 'string') return fmt === 'csv' ? '"' + x.replace(/"/g, '""') + '"' : x.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
          if (x === null) return '';
          if (typeof x === 'object') throw new JqError(jqType(x) + ' (' + jqShort(x) + ') is not valid in a csv row');
          return String(x);
        }).join(fmt === 'csv' ? ',' : '\t');
    }
    throw new JqError(fmt + ' is not a valid format', 'compile');
  }
  function jqRegex(re, flags) {
    var f = String(flags || ''), js = (f.indexOf('i') >= 0 ? 'i' : '') + (f.indexOf('x') >= 0 ? '' : '') + (f.indexOf('g') >= 0 ? 'g' : '');
    try { return new RegExp(re, js); } catch (e) { throw new JqError(re + ' (at offset 0) is not a valid regex: ' + e.message); }
  }
  function jqMatchObj(m) {
    return { offset: m.index, length: m[0].length, string: m[0], captures: m.slice(1).map(function (c, i) { return { offset: c == null ? -1 : m.index, length: c == null ? 0 : c.length, string: c == null ? null : c, name: null }; }) };
  }
  function jqCall(node, input, env, ctx) {
    var a = node.args, name = node.name + '/' + a.length;
    function arg(i) { return jqEval(a[i], input, env, ctx); }
    function one(i) { var r = arg(i); return r[r.length - 1]; }
    switch (name) {
      case 'empty/0': return [];
      case 'not/0': return [!jqTruthy(input)];
      case 'length/0':
        if (input === null) return [0];
        if (typeof input === 'string') return [Array.from(input).length];
        if (Array.isArray(input)) return [input.length];
        if (typeof input === 'object') return [Object.keys(input).length];
        if (typeof input === 'number') return [Math.abs(input)];
        throw new JqError('boolean (' + input + ') has no length');
      case 'utf8bytelength/0': return [SH.byteLength(String(input))];
      case 'keys/0': case 'keys_unsorted/0':
        if (Array.isArray(input)) return [input.map(function (x, i) { return i; })];
        if (jqType(input) === 'object') return [node.name === 'keys' ? Object.keys(input).sort() : Object.keys(input)];
        throw new JqError(jqType(input) + ' (' + jqShort(input) + ') has no keys');
      case 'values/0': return input === null ? [] : [input];
      case 'has/1': return arg(0).map(function (k) {
        if (Array.isArray(input)) return typeof k === 'number' && k >= 0 && k < input.length;
        if (jqType(input) === 'object') return Object.prototype.hasOwnProperty.call(input, k);
        throw new JqError('Cannot check whether ' + jqType(input) + ' has a ' + jqType(k) + ' key');
      });
      case 'in/1': return arg(0).map(function (o) { return jqCall({ name: 'has', args: [{ t: 'lit', v: input }] }, o, env, ctx)[0]; });
      case 'map/1': return [flatMap(jqIter(input), function (x) { return jqEval(a[0], x, env, ctx); })];
      case 'map_values/1': {
        if (Array.isArray(input)) return [flatMap(input, function (x) { return jqEval(a[0], x, env, ctx).slice(0, 1); })];
        var mo = {};
        Object.keys(input || {}).forEach(function (k) { var r = jqEval(a[0], input[k], env, ctx); if (r.length) mo[k] = r[0]; });
        return [mo];
      }
      case 'select/1': return arg(0).filter(jqTruthy).map(function () { return input; });
      case 'error/0': throw new JqError(jqToString(input));
      case 'error/1': throw new JqError(jqToString(one(0)));
      case 'add/0': { var items = jqIter(input); return [items.length ? items.reduce(function (s, x) { return jqArith('+', s, x); }) : null]; }
      case 'any/0': return [jqIter(input).some(jqTruthy)];
      case 'all/0': return [jqIter(input).every(jqTruthy)];
      case 'any/1': return [jqIter(input).some(function (x) { return jqEval(a[0], x, env, ctx).some(jqTruthy); })];
      case 'all/1': return [jqIter(input).every(function (x) { return jqEval(a[0], x, env, ctx).every(jqTruthy); })];
      case 'range/1': { var n = one(0), r1 = []; for (var i = 0; i < n && i < 100000; i++) r1.push(i); return r1; }
      case 'range/2': { var from = one(0), to = one(1), r2 = []; for (var j = from; j < to && r2.length < 100000; j++) r2.push(j); return r2; }
      case 'floor/0': return [Math.floor(input)];
      case 'ceil/0': return [Math.ceil(input)];
      case 'round/0': return [Math.round(input)];
      case 'sqrt/0': return [Math.sqrt(input)];
      case 'fabs/0': case 'abs/0': return [Math.abs(input)];
      case 'pow/2': return [Math.pow(one(0), one(1))];
      case 'log/0': return [Math.log(input)];
      case 'tostring/0': return [jqToString(input)];
      case 'tonumber/0': {
        if (typeof input === 'number') return [input];
        var num = Number(input);
        if (typeof input !== 'string' || input.trim() === '' || isNaN(num)) throw new JqError('Cannot parse ' + JSON.stringify(input) + ' as JSON');
        return [num];
      }
      case 'type/0': return [jqType(input)];
      case 'tojson/0': return [JSON.stringify(input)];
      case 'fromjson/0': try { return [JSON.parse(input)]; } catch (e) { throw new JqError(input + ' (while parsing \'' + input + '\')'); }
      case 'ascii_downcase/0': return [String(input).toLowerCase()];
      case 'ascii_upcase/0': return [String(input).toUpperCase()];
      case 'sort/0': return [jqIter(input).sort(jqCompare)];
      case 'sort_by/1': return [jqIter(input).map(function (x) { return { x: x, k: jqEval(a[0], x, env, ctx) }; }).sort(function (p, q) { return jqCompare(p.k, q.k); }).map(function (o) { return o.x; })];
      case 'group_by/1': {
        var sorted = jqIter(input).map(function (x) { return { x: x, k: jqEval(a[0], x, env, ctx) }; }).sort(function (p, q) { return jqCompare(p.k, q.k); }), groups = [];
        sorted.forEach(function (o) { var last = groups[groups.length - 1]; if (last && jqCompare(last.k, o.k) === 0) last.items.push(o.x); else groups.push({ k: o.k, items: [o.x] }); });
        return [groups.map(function (gr) { return gr.items; })];
      }
      case 'unique/0': return [jqIter(input).sort(jqCompare).filter(function (x, i, arr) { return i === 0 || jqCompare(x, arr[i - 1]) !== 0; })];
      case 'unique_by/1': {
        var seen = [];
        return [jqIter(input).map(function (x) { return { x: x, k: jqEval(a[0], x, env, ctx) }; }).sort(function (p, q) { return jqCompare(p.k, q.k); })
          .filter(function (o) { if (seen.some(function (s) { return jqCompare(s, o.k) === 0; })) return false; seen.push(o.k); return true; }).map(function (o) { return o.x; })];
      }
      case 'min/0': { var mn = jqIter(input).sort(jqCompare); return [mn.length ? mn[0] : null]; }
      case 'max/0': { var mx = jqIter(input).sort(jqCompare); return [mx.length ? mx[mx.length - 1] : null]; }
      case 'min_by/1': case 'max_by/1': {
        var by = jqIter(input).map(function (x) { return { x: x, k: jqEval(a[0], x, env, ctx) }; }).sort(function (p, q) { return jqCompare(p.k, q.k); });
        if (!by.length) return [null];
        return [node.name === 'min_by' ? by[0].x : by[by.length - 1].x];
      }
      case 'reverse/0': return [typeof input === 'string' ? input.split('').reverse().join('') : input === null ? [] : jqIter(input).reverse()];
      case 'contains/1': return [jqContains(input, one(0))];
      case 'inside/1': return [jqContains(one(0), input)];
      case 'startswith/1': { var sw = one(0); if (typeof input !== 'string' || typeof sw !== 'string') throw new JqError('startswith() requires string inputs'); return [input.indexOf(sw) === 0]; }
      case 'endswith/1': { var ew = one(0); if (typeof input !== 'string' || typeof ew !== 'string') throw new JqError('endswith() requires string inputs'); return [input.length >= ew.length && input.slice(input.length - ew.length) === ew]; }
      case 'ltrimstr/1': { var lt = one(0); return [typeof input === 'string' && typeof lt === 'string' && input.indexOf(lt) === 0 ? input.slice(lt.length) : input]; }
      case 'rtrimstr/1': { var rt = one(0); return [typeof input === 'string' && typeof rt === 'string' && rt && input.slice(-rt.length) === rt ? input.slice(0, -rt.length) : input]; }
      case 'trim/0': return [String(input).trim()];
      case 'split/1': { var sp = one(0); if (typeof input !== 'string') throw new JqError('split input must be a string'); return [input.split(sp)]; }
      case 'split/2': return [String(input).split(jqRegex(one(0), one(1)))];
      case 'join/1': { var sep = one(0); return [jqIter(input).map(function (x) { if (x === null) return ''; if (typeof x === 'object') throw new JqError('Cannot join with ' + jqType(x)); return String(x); }).join(sep)]; }
      case 'test/1': case 'test/2': return [jqRegex(one(0), a[1] ? one(1) : '').test(String(input))];
      case 'match/1': case 'match/2': {
        var mre = jqRegex(one(0), a[1] ? one(1) : ''), mres = [];
        if (mre.global) { var mm; while ((mm = mre.exec(input))) { mres.push(jqMatchObj(mm)); if (!mm[0].length) mre.lastIndex++; } }
        else { var m1 = mre.exec(input); if (m1) mres.push(jqMatchObj(m1)); }
        return mres;
      }
      case 'capture/1': case 'capture/2': { var cm = jqRegex(one(0), a[1] ? one(1) : '').exec(String(input)); return cm ? [Object.assign({}, cm.groups || {})] : []; }
      case 'scan/1': { var sre = jqRegex(one(0), 'g'), outS = [], sm; while ((sm = sre.exec(String(input)))) { outS.push(sm.length > 1 ? sm.slice(1) : sm[0]); if (!sm[0].length) sre.lastIndex++; } return outS; }
      case 'sub/2': case 'gsub/2': case 'sub/3': case 'gsub/3': {
        var flags = (node.name === 'gsub' ? 'g' : '') + (a[2] ? one(2) : '');
        var sre2 = jqRegex(one(0), flags);
        return [String(input).replace(sre2, function () {
          var groups = arguments[arguments.length - 1];
          var capture = typeof groups === 'object' && groups ? Object.assign({}, groups) : {};
          var r = jqEval(a[1], capture, env, ctx);
          return r.length ? jqToString(r[0]) : '';
        })];
      }
      case 'to_entries/0': return [Object.keys(input || {}).map(function (k) { return { key: k, value: input[k] }; })];
      case 'from_entries/0': {
        var fo = {};
        jqIter(input).forEach(function (e) {
          var k = e.key !== undefined ? e.key : e.k !== undefined ? e.k : e.name !== undefined ? e.name : e.Name !== undefined ? e.Name : e.Key !== undefined ? e.Key : e.K;
          var v = e.value !== undefined ? e.value : e.v !== undefined ? e.v : e.Value;
          fo[k === null ? 'null' : String(k)] = v === undefined ? null : v;
        });
        return [fo];
      }
      case 'with_entries/1': {
        var entries = Object.keys(input || {}).map(function (k) { return { key: k, value: input[k] }; });
        var mapped = flatMap(entries, function (e) { return jqEval(a[0], e, env, ctx); });
        return jqCall({ name: 'from_entries', args: [] }, mapped, env, ctx);
      }
      case 'first/0': return [Array.isArray(input) ? (input.length ? input[0] : null) : jqIndex(input, 0)];
      case 'last/0': return [Array.isArray(input) ? (input.length ? input[input.length - 1] : null) : jqIndex(input, -1)];
      case 'first/1': { var fr = arg(0); return fr.length ? [fr[0]] : []; }
      case 'last/1': { var lr = arg(0); return lr.length ? [lr[lr.length - 1]] : []; }
      case 'nth/1': return [jqIndex(input, one(0))];
      case 'limit/2': return jqEval(a[1], input, env, ctx).slice(0, Math.max(0, one(0)));
      case 'isempty/1': return [arg(0).length === 0];
      case 'recurse/0': return allPaths(input, true).map(function (p) { return jqGetPath(input, p); });
      case 'recurse/1': {
        var res = [];
        (function rec(v, depth) { if (depth > 1000) return; res.push(v); jqEval(a[0], v, env, ctx).forEach(function (x) { rec(x, depth + 1); }); })(input, 0);
        return res;
      }
      case 'env/0': return [Object.assign({}, ctx.env)];
      case 'input_filename/0': return [null];
      case 'flatten/0': case 'flatten/1': {
        var depthF = a.length ? one(0) : 1e9;
        var flat = function (arr, d) { return arr.reduce(function (acc, x) { return acc.concat(Array.isArray(x) && d > 0 ? flat(x, d - 1) : [x]); }, []); };
        return [flat(jqIter(input), depthF)];
      }
      case 'tostream/0': return allPaths(input, false).filter(function (p) { var v = jqGetPath(input, p); return v === null || typeof v !== 'object' || !Object.keys(v).length; }).map(function (p) { return [p, jqGetPath(input, p)]; });
      case 'paths/0': return allPaths(input, false);
      case 'leaf_paths/0': return allPaths(input, false).filter(function (p) { var v = jqGetPath(input, p); return v === null || typeof v !== 'object'; });
      case 'getpath/1': return arg(0).map(function (p) { try { return jqGetPath(input, p); } catch (e) { return null; } });
      case 'setpath/2': return [jqSetPath(input, one(0), one(1))];
      case 'delpaths/1': return [jqDelPaths(input, one(0).slice())];
      case 'del/1': return [jqDelPaths(input, jqPaths(a[0], input, env))];
      case 'to_array/0': return [Array.isArray(input) ? input : [input]];
      case 'objects/0': return jqType(input) === 'object' ? [input] : [];
      case 'arrays/0': return Array.isArray(input) ? [input] : [];
      case 'strings/0': return typeof input === 'string' ? [input] : [];
      case 'numbers/0': return typeof input === 'number' ? [input] : [];
      case 'booleans/0': return typeof input === 'boolean' ? [input] : [];
      case 'nulls/0': return input === null ? [input] : [];
      case 'iterables/0': return input !== null && typeof input === 'object' ? [input] : [];
      case 'scalars/0': return input === null || typeof input !== 'object' ? [input] : [];
      case 'index/1': { var ix = one(0); var pos = String(input).indexOf(ix); return [pos < 0 ? null : pos]; }
      case 'rindex/1': { var rx = one(0); var rpos = String(input).lastIndexOf(rx); return [rpos < 0 ? null : rpos]; }
      case 'explode/0': return [Array.from(String(input)).map(function (ch) { return ch.codePointAt(0); })];
      case 'implode/0': return [jqIter(input).map(function (n) { return String.fromCodePoint(n); }).join('')];
      case 'debug/0': return [input];
      case 'now/0': return [now(ctx) / 1000];
      case 'todate/0': case 'todateiso8601/0': return [new Date(input * 1000).toISOString().replace(/\.\d+Z$/, 'Z')];
      case 'fromdate/0': case 'fromdateiso8601/0': { var t = Date.parse(input); if (isNaN(t)) throw new JqError('date "' + input + '" does not match format "%Y-%m-%dT%H:%M:%SZ"'); return [Math.floor(t / 1000)]; }
      case 'walk/1': {
        var walk = function (v) {
          if (Array.isArray(v)) v = v.map(walk);
          else if (jqType(v) === 'object') { var o = {}; Object.keys(v).forEach(function (k) { o[k] = walk(v[k]); }); v = o; }
          var r = jqEval(a[0], v, env, ctx);
          return r.length ? r[0] : null;
        };
        return [walk(input)];
      }
      case 'splits/1': return String(input).split(jqRegex(one(0), ''));
      case 'ascii/0': return [String.fromCharCode(input)];
      case 'infinite/0': return [Number.MAX_VALUE];
      case 'nan/0': return [null];
      case 'halt/0': return [];
      case 'input/0': case 'inputs/0': return [];
      case 'getpath/0': break;
    }
    throw new JqError(node.name + '/' + a.length + ' is not defined', 'compile');
  }
  function jqContains(a, b) {
    var ta = jqType(a), tb = jqType(b);
    if (ta !== tb) throw new JqError(ta + ' (' + jqShort(a) + ') and ' + tb + ' (' + jqShort(b) + ') cannot have their containment checked');
    if (ta === 'object') return Object.keys(b).every(function (k) { return Object.prototype.hasOwnProperty.call(a, k) && jqContains(a[k], b[k]); });
    if (ta === 'array') return b.every(function (y) { return a.some(function (x) { return jqType(x) === jqType(y) && jqContains(x, y); }); });
    if (ta === 'string') return a.indexOf(b) >= 0;
    return jqCompare(a, b) === 0;
  }
  function jqEval(node, input, env, ctx) {
    switch (node.t) {
      case 'id': return [input];
      case 'lit': return [node.v];
      case 'recurse': return allPaths(input, true).map(function (p) { return jqGetPath(input, p); });
      case 'var':
        if (Object.prototype.hasOwnProperty.call(env, node.name)) return [env[node.name]];
        if (node.name === 'ENV') return [Object.assign({}, ctx.env)];
        if (node.name === '__loc__') return [{ file: '<stdin>', line: 1 }];
        throw new JqError('$' + node.name + ' is not defined', 'compile');
      case 'pipe': return flatMap(jqEval(node.l, input, env, ctx), function (v) { return jqEval(node.r, v, env, ctx); });
      case 'comma': return jqEval(node.l, input, env, ctx).concat(jqEval(node.r, input, env, ctx));
      case 'index': {
        var keys = jqEval(node.key, input, env, ctx);
        return flatMap(jqEval(node.e, input, env, ctx), function (base) { return keys.map(function (k) { return jqIndex(base, k); }); });
      }
      case 'slice': return flatMap(jqEval(node.e, input, env, ctx), function (base) {
        if (base === null) return [null];
        var lo = node.lo ? jqEval(node.lo, input, env, ctx)[0] : null, hi = node.hi ? jqEval(node.hi, input, env, ctx)[0] : null;
        if (typeof base !== 'string' && !Array.isArray(base)) throw new JqError('Cannot index ' + jqType(base) + ' with object');
        return [base.slice(lo == null ? 0 : lo, hi == null ? undefined : hi)];
      });
      case 'iter': return flatMap(jqEval(node.e, input, env, ctx), jqIter);
      case 'try':
        try { return jqEval(node.e, input, env, ctx); }
        catch (e) { if (!e || !e.jqError || e.kind === 'compile') throw e; return node.c ? jqEval(node.c, e.message, env, ctx) : []; }
      case 'array': return [node.e ? jqEval(node.e, input, env, ctx) : []];
      case 'object': {
        var results = [{}];
        node.entries.forEach(function (en) {
          var ks = jqEval(en.key, input, env, ctx), vs = jqEval(en.val, input, env, ctx), next = [];
          results.forEach(function (o) {
            ks.forEach(function (k) {
              if (typeof k !== 'string') throw new JqError('Object keys must be strings');
              vs.forEach(function (v) { var c = Object.assign({}, o); c[k] = v; next.push(c); });
            });
          });
          results = next;
        });
        return results;
      }
      case 'neg': return jqEval(node.e, input, env, ctx).map(function (v) { if (typeof v !== 'number') throw new JqError(jqType(v) + ' (' + jqShort(v) + ') cannot be negated'); return -v; });
      case 'arith': {
        var R = jqEval(node.r, input, env, ctx), L = jqEval(node.l, input, env, ctx);
        return flatMap(R, function (r) { return L.map(function (l) { return jqArith(node.op, l, r); }); });
      }
      case 'cmp': {
        var R2 = jqEval(node.r, input, env, ctx), L2 = jqEval(node.l, input, env, ctx);
        return flatMap(R2, function (r) {
          return L2.map(function (l) {
            var c = jqCompare(l, r);
            return { '==': c === 0, '!=': c !== 0, '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0 }[node.op];
          });
        });
      }
      case 'and': return flatMap(jqEval(node.l, input, env, ctx), function (l) { return jqTruthy(l) ? jqEval(node.r, input, env, ctx).map(jqTruthy) : [false]; });
      case 'or': return flatMap(jqEval(node.l, input, env, ctx), function (l) { return jqTruthy(l) ? [true] : jqEval(node.r, input, env, ctx).map(jqTruthy); });
      case 'alt': {
        var ls = [];
        try { ls = jqEval(node.l, input, env, ctx).filter(jqTruthy); } catch (e) { if (!e || !e.jqError || e.kind === 'compile') throw e; }
        return ls.length ? ls : jqEval(node.r, input, env, ctx);
      }
      case 'if': return flatMap(jqEval(node.c, input, env, ctx), function (c) { return jqTruthy(c) ? jqEval(node.a, input, env, ctx) : node.b ? jqEval(node.b, input, env, ctx) : [input]; });
      case 'as': return flatMap(jqEval(node.src, input, env, ctx), function (v) { var e2 = Object.assign({}, env); e2[node.name] = v; return jqEval(node.body, input, e2, ctx); });
      case 'reduce': {
        var acc = jqEval(node.init, input, env, ctx);
        acc = acc.length ? acc[acc.length - 1] : null;
        jqEval(node.source, input, env, ctx).forEach(function (v) {
          var e3 = Object.assign({}, env);
          e3[node.name] = v;
          var r = jqEval(node.update, acc, e3, ctx);
          acc = r.length ? r[r.length - 1] : null;
        });
        return [acc];
      }
      case 'interp': return interp(node, input, env, ctx, null);
      case 'format': return [jqFormat(node.fmt, input)];
      case 'fmtstr': return node.node.t === 'interp' ? interp(node.node, input, env, ctx, node.fmt) : [node.node.v];
      case 'call': return jqCall(node, input, env, ctx);
      case 'assign': {
        var paths = jqPaths(node.l, input, env);
        if (node.op === '=') return jqEval(node.r, input, env, ctx).map(function (v) { return paths.reduce(function (acc2, p) { return jqSetPath(acc2, p, v); }, input); });
        if (node.op === '|=') return [paths.reduce(function (acc3, p) { var r = jqEval(node.r, jqGetPath(acc3, p), env, ctx); return r.length ? jqSetPath(acc3, p, r[0]) : jqDelPaths(acc3, [p]); }, input)];
        var rhs = jqEval(node.r, input, env, ctx);
        return rhs.map(function (rv) {
          return paths.reduce(function (acc4, p) {
            var cur = jqGetPath(acc4, p);
            var nv = node.op === '//=' ? (jqTruthy(cur) ? cur : rv) : jqArith(node.op[0], cur, rv);
            return jqSetPath(acc4, p, nv);
          }, input);
        });
      }
    }
    throw new JqError('cannot evaluate ' + node.t, 'compile');
  }
  function interp(node, input, env, ctx, fmt) {
    var results = [''];
    node.parts.forEach(function (part) {
      if (typeof part === 'string') { results = results.map(function (r) { return r + part; }); return; }
      var vals = jqEval(part, input, env, ctx), next = [];
      results.forEach(function (r) { vals.forEach(function (v) { next.push(r + (fmt ? jqFormat(fmt, v) : jqToString(v))); }); });
      results = next;
    });
    return results;
  }
  function jqLines(v, o) {
    var lines = [], cur = [], color = o.color, indentUnit = o.tab ? '\t' : new Array((o.indent == null ? 2 : o.indent) + 1).join(' ');
    function push(text, cls) { cur.push(color && cls ? seg(text, cls) : seg(text)); }
    function nl(ind) { lines.push(cur); cur = []; if (ind) push(ind); }
    function keysOf(x) { var k = Object.keys(x); return o.sortKeys ? k.sort() : k; }
    function walk(x, ind) {
      var t = jqType(x);
      if (t === 'null') return push('null', 'gray');
      if (t === 'boolean' || t === 'number') return push(t === 'number' && !isFinite(x) ? (x > 0 ? '1.7976931348623157e+308' : '-1.7976931348623157e+308') : String(x), null);
      if (t === 'string') return push(JSON.stringify(x), 'green');
      var compact = o.compact || (o.indent === 0 && !o.tab);
      if (t === 'array') {
        if (!x.length) return push('[]', 'bold');
        push('[', 'bold');
        x.forEach(function (y, i) {
          if (!compact) nl(ind + indentUnit);
          walk(y, ind + indentUnit);
          if (i < x.length - 1) push(',', 'bold');
        });
        if (!compact) nl(ind);
        return push(']', 'bold');
      }
      var ks = keysOf(x);
      if (!ks.length) return push('{}', 'bold');
      push('{', 'bold');
      ks.forEach(function (k, i) {
        if (!compact) nl(ind + indentUnit);
        push(JSON.stringify(k), 'blue bold');
        push(compact ? ':' : ': ', 'bold');
        walk(x[k], ind + indentUnit);
        if (i < ks.length - 1) push(',', 'bold');
      });
      if (!compact) nl(ind);
      push('}', 'bold');
    }
    walk(v, '');
    lines.push(cur);
    return lines.map(function (segs) { return segs.filter(function (s) { return s.t !== ''; }); });
  }
  function parseJsonStream(text) {
    var out = [], i = 0, n = text.length;
    while (true) {
      while (i < n && /\s/.test(text[i])) i++;
      if (i >= n) break;
      var start = i, c = text[i];
      if (c === '{' || c === '[') {
        var depth = 0, inStr = false;
        for (; i < n; i++) {
          var ch = text[i];
          if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; continue; }
          if (ch === '"') inStr = true;
          else if (ch === '{' || ch === '[') depth++;
          else if (ch === '}' || ch === ']') { depth--; if (!depth) { i++; break; } }
        }
      } else if (c === '"') {
        i++;
        for (; i < n; i++) { if (text[i] === '\\') { i++; continue; } if (text[i] === '"') { i++; break; } }
      } else { while (i < n && !/[\s{\[\]}",:]/.test(text[i])) i++; if (i === start) i++; }
      var chunk = text.slice(start, i);
      try { out.push(JSON.parse(chunk)); }
      catch (e) {
        var before = text.slice(0, start), line = before.split('\n').length, col = start - before.lastIndexOf('\n');
        var what = /^[A-Za-z]/.test(chunk) ? 'Invalid literal' : /^[-\d]/.test(chunk) ? 'Invalid numeric literal' : 'Unfinished JSON term';
        throw new JqError(what + ' at line ' + line + ', column ' + (col + chunk.length - 1), 'parse');
      }
    }
    return out;
  }
  reg('jq', function (ctx) {
    var args = ctx.args.slice(), o = { indent: 2 }, vars = {}, filter = null, files = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (filter === null || a[0] === '-') {
        if (a === '-r' || a === '--raw-output') { o.raw = true; continue; }
        if (a === '-j' || a === '--join-output') { o.raw = true; o.join = true; continue; }
        if (a === '-c' || a === '--compact-output') { o.compact = true; continue; }
        if (a === '-n' || a === '--null-input') { o.nullInput = true; continue; }
        if (a === '-s' || a === '--slurp') { o.slurp = true; continue; }
        if (a === '-e' || a === '--exit-status') { o.exit = true; continue; }
        if (a === '-S' || a === '--sort-keys') { o.sortKeys = true; continue; }
        if (a === '-M' || a === '--monochrome-output') { o.mono = true; continue; }
        if (a === '-C' || a === '--color-output') { o.forceColor = true; continue; }
        if (a === '-R' || a === '--raw-input') { o.rawInput = true; continue; }
        if (a === '-a' || a === '--ascii-output') continue;
        if (a === '--tab') { o.tab = true; continue; }
        if (a === '--indent') { o.indent = +args[++i]; continue; }
        if (a === '--arg') { vars[args[i + 1]] = args[i + 2]; i += 2; continue; }
        if (a === '--argjson') { try { vars[args[i + 1]] = JSON.parse(args[i + 2]); } catch (e) { ctx.err('jq: Invalid JSON text passed to --argjson'); return 2; } i += 2; continue; }
        if (a === '--version' || a === '-V') { ctx.out('jq-1.7.1'); return 0; }
        if (a === '-h' || a === '--help') { ctx.out('Usage:\tjq [OPTIONS] FILTER [FILES...]'); return 0; }
        if (/^-[rjcnseSMCRa]+$/.test(a)) { args.splice(i + 1, 0, ...a.slice(1).split('').map(function (x) { return '-' + x; })); continue; }
        if (a[0] === '-' && a !== '-') { ctx.err('jq: Unknown option: ' + a); ctx.err("Use jq --help for help with command-line options,\nor see the jq manpage, or online docs  at https://jqlang.github.io/jq"); return 2; }
      }
      if (filter === null) filter = a; else files.push(a);
    }
    if (filter === null) {
      if (ctx.stdin != null) filter = '.';
      else { ctx.err('Usage:\tjq [OPTIONS] FILTER [FILES...]\n\tjq [OPTIONS] --args FILTER [STRINGS...]\n\tjq [OPTIONS] --jsonargs FILTER [JSON_VALUES...]\n\njq is a tool for processing JSON inputs, applying the given filter to\nits JSON text inputs and producing the filter\'s results as JSON on\nstandard output.\n\nUse jq --help for help with command-line options,\nor see the jq manpage, or online docs  at https://jqlang.github.io/jq'); return 2; }
    }
    var ast;
    try { ast = jqParse(filter); }
    catch (e) {
      if (e && e.jqError) { ctx.err('jq: error: ' + e.message.replace(/ at <top-level>, line 1:$/, '') + (/at <top-level>/.test(e.message) ? ' at <top-level>, line 1:' : '')); if (/at <top-level>/.test(e.message)) ctx.err(filter); ctx.err('jq: 1 compile error'); return 3; }
      throw e;
    }
    var text = '';
    if (!o.nullInput) {
      if (files.length) {
        for (var f = 0; f < files.length; f++) {
          var r = ctx.fs.readFile(files[f]);
          if (!r.ok) { ctx.err('jq: error: Could not open ' + files[f] + ': ' + ERR(r.code)); return 2; }
          text += r.data + '\n';
        }
      } else text = ctx.stdin || '';
    }
    var inputs;
    try {
      if (o.nullInput) inputs = [null];
      else if (o.rawInput) inputs = o.slurp ? [text] : toLines(text);
      else { inputs = parseJsonStream(text); if (o.slurp) inputs = [inputs]; }
    } catch (e) {
      if (e && e.jqError) { ctx.err('jq: parse error: ' + e.message); return 2; }
      throw e;
    }
    var color = !o.mono && (o.forceColor || ctx.isTTY), last, any = false, code = 0, lineCount = toLines(text).length || 1;
    for (var k = 0; k < inputs.length; k++) {
      var outs;
      try { outs = jqEval(ast, inputs[k], vars, ctx); }
      catch (e) {
        if (e && e.jqError) {
          if (e.kind === 'compile') { ctx.err('jq: error: ' + e.message + ' at <top-level>, line 1:'); ctx.err(filter); ctx.err('jq: 1 compile error'); return 3; }
          ctx.err('jq: error (at <stdin>:' + lineCount + '): ' + e.message);
          code = 5;
          continue;
        }
        throw e;
      }
      outs.forEach(function (v) {
        any = true;
        last = v;
        if (o.raw && typeof v === 'string') { ctx.write(v + (o.join ? '' : '\n')); return; }
        if (o.join) { ctx.write(jqLines(v, Object.assign({}, o, { compact: true, color: false })).map(toText).join('')); return; }
        jqLines(v, Object.assign({}, o, { color: color })).forEach(function (l) { ctx.out(color ? l : toText(l)); });
      });
    }
    if (code) return code;
    if (o.exit) return !any ? 4 : jqTruthy(last) ? 0 : 1;
    return 0;
  }, { summary: 'Query JSON (kubectl get pods -o json | jq ".items[].metadata.name")', usage: 'jq [OPTIONS] FILTER [FILES...]', ownHelp: true });

  /* ------------------------------------------------------------------ system information */

  var FULL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  function strftime(fmt, ms) {
    var d = new Date(ms), Y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate(), H = d.getUTCHours(), Mi = d.getUTCMinutes(), S = d.getUTCSeconds(), wd = d.getUTCDay();
    var jan1 = Date.UTC(Y, 0, 1), doy = Math.floor((ms - jan1) / 86400000) + 1;
    var map = {
      Y: Y, m: pad2(mo + 1), d: pad2(day), e: padL(day, 2), H: pad2(H), M: pad2(Mi), S: pad2(S), y: pad2(Y % 100), C: Math.floor(Y / 100),
      a: DAYS[wd], A: FULL_DAYS[wd], b: MONTHS[mo], h: MONTHS[mo], B: FULL_MONTHS[mo], j: ('00' + doy).slice(-3), s: Math.floor(ms / 1000),
      Z: 'UTC', z: '+0000', ':z': '+00:00', F: Y + '-' + pad2(mo + 1) + '-' + pad2(day), T: pad2(H) + ':' + pad2(Mi) + ':' + pad2(S),
      D: pad2(mo + 1) + '/' + pad2(day) + '/' + pad2(Y % 100), R: pad2(H) + ':' + pad2(Mi), n: '\n', t: '\t', '%': '%', N: '000000000',
      u: wd || 7, w: wd, p: H < 12 ? 'AM' : 'PM', I: pad2(H % 12 || 12), k: padL(H, 2), l: padL(H % 12 || 12, 2),
      c: DAYS[wd] + ' ' + MONTHS[mo] + ' ' + padL(day, 2) + ' ' + pad2(H) + ':' + pad2(Mi) + ':' + pad2(S) + ' ' + Y, x: pad2(mo + 1) + '/' + pad2(day) + '/' + pad2(Y % 100),
      X: pad2(H) + ':' + pad2(Mi) + ':' + pad2(S), G: Y, V: pad2(Math.ceil(doy / 7)), U: pad2(Math.floor((doy + 6 - wd) / 7)),
    };
    return fmt.replace(/%(:z|[a-zA-Z%])/g, function (m, k) { return map[k] != null ? String(map[k]) : m; });
  }
  reg('date', function (ctx) {
    var args = ctx.args.slice(), fmt = '%a %b %e %H:%M:%S %Z %Y', ms = now(ctx);
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-u' || a === '--utc' || a === '--universal') continue;
      if (a === '-R' || a === '--rfc-email') { fmt = '%a, %d %b %Y %H:%M:%S +0000'; continue; }
      if (a === '-I' || a === '--iso-8601' || a === '-Idate' || a === '--iso-8601=date') { fmt = '%Y-%m-%d'; continue; }
      if (/^(-I|--iso-8601=)(seconds|s)$/.test(a)) { fmt = '%Y-%m-%dT%H:%M:%S+00:00'; continue; }
      if (/^(-I|--iso-8601=)(minutes|hours|ns)$/.test(a)) { fmt = '%Y-%m-%dT%H:%M+00:00'; continue; }
      if (a === '-s' || a === '--set') { ctx.err('date: cannot set date: Operation not permitted'); return 1; }
      if (a === '-d' || a === '--date' || a.indexOf('--date=') === 0 || /^-d./.test(a)) {
        var spec = a === '-d' || a === '--date' ? args[++i] : a.indexOf('--date=') === 0 ? a.slice(7) : a.slice(2);
        var t = null, rel;
        if (/^@-?\d+$/.test(spec)) t = +spec.slice(1) * 1000;
        else if (spec === 'now' || spec === '') t = ms;
        else if (spec === 'yesterday') t = ms - 86400000;
        else if (spec === 'tomorrow') t = ms + 86400000;
        else if ((rel = /^([-+]?\d+)\s*(second|minute|hour|day|week)s?(\s+ago)?$/.exec(spec))) t = ms + (rel[3] ? -1 : 1) * +rel[1] * { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5 }[rel[2]];
        else { var parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(spec) ? spec + 'T00:00:00Z' : /Z|[+-]\d\d:?\d\d$/.test(spec) ? spec : spec.replace(' ', 'T') + 'Z'); if (!isNaN(parsed)) t = parsed; }
        if (t === null) { ctx.err('date: invalid date ‘' + spec + '’'); return 1; }
        ms = t;
        continue;
      }
      if (a[0] === '+') { fmt = a.slice(1); continue; }
      return usageError(ctx, 'date', "invalid option -- '" + a.replace(/^-+/, '')[0] + "'", 1);
    }
    ctx.out(strftime(fmt, ms));
    return 0;
  }, { summary: 'Print the date and time', usage: 'date [OPTION]... [+FORMAT]' });
  reg('sleep', async function (ctx) {
    if (!ctx.args.length) return usageError(ctx, 'sleep', 'missing operand', 1);
    var total = 0;
    for (var i = 0; i < ctx.args.length; i++) {
      var a = ctx.args[i];
      if (a === 'infinity' || a === 'inf') { total = Infinity; continue; }
      var m = /^(\d*\.?\d+)([smhd]?)$/.exec(a);
      if (!m) {
        if (isBB(ctx)) ctx.err("sleep: invalid number '" + a + "'");
        else { ctx.err("sleep: invalid time interval '" + a + "'"); ctx.err("Try 'sleep --help' for more information."); }
        return 1;
      }
      total += parseFloat(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] * 1000;
    }
    if (total === Infinity) { await ctx.waitForInterrupt(); return ctx.interrupted ? 130 : 0; }
    return (await ctx.sleep(total)) ? 0 : 130;
  }, { summary: 'Wait for a number of seconds', usage: 'sleep NUMBER[SUFFIX]...' });
  reg('which', function (ctx) {
    var code = 0;
    ctx.args.filter(function (a) { return a[0] !== '-'; }).forEach(function (n) {
      if (n.indexOf('/') >= 0) { var st = ctx.fs.stat(n); if (st && st.type !== 'dir' && canExec(st, ctx.user)) ctx.out(n); else code = 1; return; }
      if (SHELL_ONLY[n]) { code = 1; return; }
      var r = ctx.shell.frame.resolve(n);
      if (r.notFound || r.error) { code = 1; return; }
      ctx.out(r.path || commandPath(ctx, n));
    });
    return code;
  }, { summary: 'Show where a command lives', usage: 'which [-a] COMMAND...' });
  reg('whoami', function (ctx) {
    if (!ctx.user.name) { ctx.err(isBB(ctx) ? 'whoami: unknown uid ' + ctx.user.uid : 'whoami: cannot find name for user ID ' + ctx.user.uid); return 1; }
    ctx.out(ctx.user.name);
    return 0;
  }, { summary: 'Print the current user name' });
  var HOST_GROUPS = { 1000: 'student', 4: 'adm', 24: 'cdrom', 27: 'sudo', 30: 'dip', 46: 'plugdev', 100: 'users', 101: 'lxd', 988: 'docker', 0: 'root' };
  var BB_GROUPS = { 0: 'root', 1: 'bin', 2: 'daemon', 3: 'sys', 4: 'adm', 6: 'disk', 10: 'wheel', 11: 'floppy', 20: 'dialout', 26: 'tape', 27: 'video' };
  reg('id', function (ctx) {
    var u = ctx.user, host = ctx.shell.frame.kind === 'host', bbRoot = isBB(ctx) && u.uid === 0;
    var gname = function (gid) {
      if (host) return u.uid === 0 && gid === 0 ? 'root' : HOST_GROUPS[gid];
      if (gid === 0) return 'root';
      if (bbRoot) return BB_GROUPS[gid];
      if (gid === u.gid && u.name) return u.name;
      return null;
    };
    var groups = u.groups && u.groups.length ? u.groups.slice() : bbRoot ? [0, 1, 2, 3, 4, 6, 10, 11, 20, 26, 27] : [u.gid];
    if (host || bbRoot) groups = [u.gid].concat(groups.filter(function (g) { return g !== u.gid; }));
    else { if (groups.indexOf(u.gid) < 0 && !(u.groups && u.groups.length)) groups.push(u.gid); groups = groups.slice().sort(function (a, b) { return a - b; }); }
    var fmt = function (id, name) { return name ? id + '(' + name + ')' : String(id); };
    var a = ctx.args.join(' ');
    if (/-u/.test(a)) { ctx.out(/-n/.test(a) ? (u.name || String(u.uid)) : String(u.uid)); return 0; }
    if (/-g/.test(a)) { ctx.out(/-n/.test(a) ? (gname(u.gid) || String(u.gid)) : String(u.gid)); return 0; }
    if (/-G/.test(a)) { ctx.out(groups.map(function (g) { return /-n/.test(a) ? (gname(g) || g) : g; }).join(' ')); return 0; }
    ctx.out('uid=' + fmt(u.uid, u.name) + ' gid=' + fmt(u.gid, gname(u.gid)) + ' groups=' + groups.map(function (g) { return fmt(g, gname(g)); }).join(','));
    return 0;
  }, { summary: 'Print user and group IDs' });
  function podIP(ctx) { var pod = ctx.view && ctx.view.pod; return (pod && pod.status && pod.status.podIP) || '10.244.0.5'; }
  reg('hostname', function (ctx) {
    var a = ctx.args[0];
    if (a === '-i' || a === '--ip-address') { ctx.out(ctx.inContainer ? podIP(ctx) : '127.0.1.1'); return 0; }
    if (a === '-I' || a === '--all-ip-addresses') { ctx.out(ctx.inContainer ? podIP(ctx) + ' ' : '192.168.1.50 172.17.0.1 192.168.49.1 '); return 0; }
    if (a === '-s' || a === '--short' || a === '-f' || a === '--fqdn' || a === undefined) { ctx.out(ctx.hostname); return 0; }
    if (a[0] !== '-') { ctx.err(ctx.user.uid === 0 ? 'hostname: sethostname: Operation not permitted' : 'hostname: you must be root to change the host name'); return 1; }
    return usageError(ctx, 'hostname', "invalid option -- '" + a.slice(1) + "'", 1);
  }, { summary: 'Print the host name' });
  var KERNEL = { r: '6.8.0-87-generic', v: '#88-Ubuntu SMP PREEMPT_DYNAMIC Sat Oct 11 09:28:41 UTC 2025', m: 'x86_64' };
  reg('uname', function (ctx) {
    var flags = ctx.args.join('').replace(/-/g, '') || 's', host = ctx.shell.frame.kind === 'host', bb = isBB(ctx), parts = [];
    if (/a/.test(flags) || ctx.args.indexOf('--all') >= 0) {
      parts = ['Linux', ctx.hostname, KERNEL.r, KERNEL.v, KERNEL.m];
      if (host) parts.push('x86_64', 'x86_64');
      parts.push(bb ? 'Linux' : 'GNU/Linux');
      ctx.out(parts.join(' '));
      return 0;
    }
    if (/s/.test(flags)) parts.push('Linux');
    if (/n/.test(flags)) parts.push(ctx.hostname);
    if (/r/.test(flags)) parts.push(KERNEL.r);
    if (/v/.test(flags)) parts.push(KERNEL.v);
    if (/m/.test(flags)) parts.push(KERNEL.m);
    if (/p/.test(flags)) parts.push(host ? 'x86_64' : 'unknown');
    if (/i/.test(flags)) parts.push(host ? 'x86_64' : 'unknown');
    if (/o/.test(flags)) parts.push(bb ? 'Linux' : 'GNU/Linux');
    ctx.out(parts.join(' '));
    return 0;
  }, { summary: 'Print system information (uname -a)' });
  function envLines(ctx, env) {
    var out = Object.keys(env).map(function (k) { return k + '=' + env[k]; });
    if (ctx.shellName === 'bash') out.push('_=' + (ctx.inContainer ? '/usr/bin/env' : '/usr/bin/env'));
    return out;
  }
  reg('env', async function (ctx) {
    var args = ctx.args.slice(), env = Object.assign({}, ctx.env), cwd = null;
    if (ctx.shellName === 'bash' && ctx.inContainer) { if (!env.PWD) env.PWD = ctx.cwd; if (!env.SHLVL) env.SHLVL = '1'; }
    while (args.length) {
      var a = args[0];
      if (a === '-i' || a === '-' || a === '--ignore-environment') { env = {}; args.shift(); continue; }
      if (a === '-u' || a === '--unset') { delete env[args[1]]; args.splice(0, 2); continue; }
      if (a === '-C' || a === '--chdir') { cwd = args[1]; args.splice(0, 2); continue; }
      if (a === '-0' || a === '--null') { args.shift(); continue; }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { var eq = a.indexOf('='); env[a.slice(0, eq)] = a.slice(eq + 1); args.shift(); continue; }
      if (a === '--') { args.shift(); break; }
      break;
    }
    if (!args.length) { envLines(ctx, env).forEach(function (l) { ctx.out(l); }); return 0; }
    var f = ctx.shell.frame.fork();
    f.env = env;
    f.locals = {};
    if (cwd) f.cwd = ctx.fs.resolve(cwd);
    var r = f.resolve(args[0]);
    if (r.notFound) { ctx.err("env: ‘" + args[0] + "’: No such file or directory"); return 127; }
    return ctx.shell.exec(args, { frame: f });
  }, { summary: 'Print environment variables, or run a command with changes', usage: 'env [OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]' });
  reg('printenv', function (ctx) {
    var names = ctx.args.filter(function (a) { return a[0] !== '-'; });
    if (!names.length) { Object.keys(ctx.env).forEach(function (k) { ctx.out(k + '=' + ctx.env[k]); }); return 0; }
    var code = 0;
    names.forEach(function (n) { if (ctx.env[n] != null) ctx.out(ctx.env[n]); else code = 1; });
    return code;
  }, { summary: 'Print environment variables' });
  reg('clear', function (ctx) {
    var term = ctx.shell.term;
    if (ctx.isTTY && term.io && typeof term.io.clear === 'function') { term.io.clear(); return 0; }
    ctx.write('\x1b[H\x1b[2J\x1b[3J');
    return 0;
  }, { summary: 'Clear the screen (Ctrl+L)' });
  reg('reset', function (ctx) { var term = ctx.shell.term; if (term.io && term.io.clear) term.io.clear(); return 0; }, { summary: 'Reset the terminal', hidden: true });
  reg('nproc', function (ctx) { ctx.out('4'); return 0; }, { summary: 'Print the number of CPUs', hidden: true });
  reg('uptime', function (ctx) {
    var ms = now(ctx), up = Math.floor(((ms / 1000) % 86400) / 60);
    ctx.out(' ' + strftime('%H:%M:%S', ms) + ' up ' + Math.floor(up / 60) + ':' + pad2(up % 60) + ',  1 user,  load average: 0.42, 0.37, 0.31');
    return 0;
  }, { summary: 'Show how long the system has been running', hidden: true });

  function hostProcesses(ctx) {
    return [
      { pid: 1, user: 'root', command: '/sbin/init', stat: 'Ss' }, { pid: 2, user: 'root', command: '[kthreadd]', stat: 'S' },
      { pid: 412, user: 'root', command: '/usr/lib/systemd/systemd-journald', stat: 'Ss' }, { pid: 698, user: 'systemd+', command: '/usr/lib/systemd/systemd-resolved', stat: 'Ss' },
      { pid: 812, user: 'root', command: '/usr/bin/containerd', stat: 'Ssl' }, { pid: 905, user: 'root', command: '/usr/sbin/sshd -D', stat: 'Ss' },
      { pid: 1024, user: 'root', command: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', stat: 'Ssl' },
      { pid: 1820, user: 'root', command: '/usr/bin/containerd-shim-runc-v2 -namespace moby -id 5f1c0a9e', stat: 'Sl' },
      { pid: 2210, user: 'root', command: '/usr/bin/kubelet --config=/var/lib/kubelet/config.yaml --hostname-override=minikube', stat: 'Ssl' },
      { pid: 2391, user: 'root', command: 'kube-apiserver --advertise-address=192.168.49.2 --allow-privileged=true --authorization-mode=Node,RBAC', stat: 'Ssl' },
      { pid: 2403, user: 'root', command: 'etcd --advertise-client-urls=https://192.168.49.2:2379 --data-dir=/var/lib/minikube/etcd', stat: 'Ssl' },
      { pid: 2415, user: 'root', command: 'kube-controller-manager --allocate-node-cidrs=true --cluster-cidr=10.244.0.0/16', stat: 'Ssl' },
      { pid: 2427, user: 'root', command: 'kube-scheduler --kubeconfig=/etc/kubernetes/scheduler.conf --leader-elect=false', stat: 'Ssl' },
    ];
  }
  reg('ps', function (ctx) {
    var args = ctx.args.join(' '), wide = /aux|-e|-A|-ef|ax|-f/.test(args) || /^[a-z]*a[a-z]*x/.test(ctx.args[0] || '');
    var f = ctx.shell.frame, procs = [], userName = ctx.user.name || String(ctx.user.uid);
    if (ctx.inContainer && ctx.view && typeof ctx.view.processes === 'function') {
      procs = ctx.view.processes().map(function (p) { return { pid: +p.pid, user: p.user || 'root', command: p.command || p.cmd || '' }; });
    } else if (f.kind === 'host') procs = wide ? hostProcesses(ctx) : [];
    var maxPid = procs.reduce(function (m, p) { return Math.max(m, p.pid); }, 0);
    var shellPid = f.kind === 'host' ? f.pid : Math.max(maxPid + 6, f.pid || 7), psPid = shellPid + 7;
    procs.push({ pid: shellPid, user: userName, command: f.kind === 'host' ? '-bash' : (f.shell === 'bash' ? 'bash' : 'sh'), tty: true, stat: 'Ss' });
    procs.push({ pid: psPid, user: userName, command: 'ps' + (ctx.args.length ? ' ' + ctx.args.join(' ') : ''), tty: true, stat: 'R+' });
    if (isBB(ctx)) {
      ctx.out('PID   USER     TIME  COMMAND');
      procs.forEach(function (p) { ctx.out(padL(p.pid, 5) + ' ' + padR(String(p.user).slice(0, 8), 8) + ' ' + padL('0:00', 5) + ' ' + p.command); });
      return 0;
    }
    if (wide && /-ef|-f/.test(args)) {
      ctx.out('UID          PID    PPID  C STIME TTY          TIME CMD');
      procs.forEach(function (p) { ctx.out(padR(p.user, 8) + padL(p.pid, 8) + padL(p.pid === 1 ? 0 : 1, 8) + '  0 ' + strftime('%H:%M', now(ctx) - 3600000) + ' ' + padR(p.tty ? 'pts/0' : '?', 8) + ' 00:00:00 ' + p.command); });
      return 0;
    }
    if (wide) {
      ctx.out('USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND');
      procs.forEach(function (p, i) {
        ctx.out(padR(p.user, 8) + padL(p.pid, 8) + '  0.0  ' + (p.tty ? '0.0' : '0.1') + padL(p.tty ? 4188 + i * 16 : 11404 + i * 512, 7) + padL(p.tty ? 3328 : 7400 + i * 64, 6) + ' ' + padR(p.tty ? 'pts/0' : '?', 8) + ' ' + padR(p.stat || 'S', 4) + ' ' + strftime('%H:%M', now(ctx) - (p.tty ? 60000 : 3600000)) + '   0:00 ' + p.command);
      });
      return 0;
    }
    ctx.out('    PID TTY          TIME CMD');
    procs.filter(function (p) { return p.tty; }).forEach(function (p) { ctx.out(padL(p.pid, 7) + ' pts/0    00:00:00 ' + SH.basename(p.command.split(' ')[0]).replace(/^-/, '')); });
    return 0;
  }, { summary: 'List processes' });
  function mountsFor(ctx) {
    var list = [{ fs: 'overlay', path: '/', type: 'overlay', opts: 'rw,relatime,lowerdir=/var/lib/docker/overlay2/l/QX7ZK2,upperdir=/var/lib/docker/overlay2/8c1/diff,workdir=/var/lib/docker/overlay2/8c1/work', size: 61202244, used: 10546908 },
      { fs: 'proc', path: '/proc', type: 'proc', opts: 'rw,nosuid,nodev,noexec,relatime', hidden: true },
      { fs: 'tmpfs', path: '/dev', type: 'tmpfs', opts: 'rw,nosuid,size=65536k,mode=755', size: 65536, used: 0 },
      { fs: 'devpts', path: '/dev/pts', type: 'devpts', opts: 'rw,nosuid,noexec,relatime,gid=5,mode=620,ptmxmode=666', hidden: true },
      { fs: 'mqueue', path: '/dev/mqueue', type: 'mqueue', opts: 'rw,nosuid,nodev,noexec,relatime', hidden: true },
      { fs: 'sysfs', path: '/sys', type: 'sysfs', opts: 'ro,nosuid,nodev,noexec,relatime', hidden: true },
      { fs: 'cgroup', path: '/sys/fs/cgroup', type: 'cgroup2', opts: 'ro,nosuid,nodev,noexec,relatime', hidden: true },
      { fs: 'shm', path: '/dev/shm', type: 'tmpfs', opts: 'rw,nosuid,nodev,noexec,relatime,size=65536k', size: 65536, used: 0 }];
    var disk = { size: 61202244, used: 10546908 };
    ['/etc/hosts', '/dev/termination-log', '/etc/hostname', '/etc/resolv.conf'].forEach(function (p) { list.push(Object.assign({ fs: '/dev/sda1', path: p, type: 'ext4', opts: 'rw,relatime' }, disk)); });
    var view = ctx.view;
    if (view && KS.session && KS.session.volumeMounts) {
      KS.session.volumeMounts(view).forEach(function (m) {
        var tmp = m.type === 'secret' || m.type === 'projected' || m.medium === 'Memory';
        list.push(Object.assign({ fs: tmp ? 'tmpfs' : '/dev/sda1', path: m.path, type: tmp ? 'tmpfs' : 'ext4', opts: (m.readOnly ? 'ro' : 'rw') + ',relatime' }, tmp ? { size: 3940036, used: 12 } : disk));
      });
      if (KS.session.readOnlyRoot(view)) list[0].opts = list[0].opts.replace(/^rw/, 'ro');
    }
    return list;
  }
  reg('df', function (ctx) {
    var human = ctx.args.some(function (a) { return /^-[a-zA-Z]*h/.test(a); }), all, code = 0;
    if (ctx.shell.frame.kind === 'host') {
      all = [{ fs: 'tmpfs', path: '/run', size: 1627736, used: 2140 }, { fs: '/dev/sda1', path: '/', size: 61202244, used: 10546908 }, { fs: 'tmpfs', path: '/dev/shm', size: 8138672, used: 0 },
        { fs: 'tmpfs', path: '/run/lock', size: 5120, used: 0 }, { fs: '/dev/sda15', path: '/boot/efi', size: 106832, used: 6246 }, { fs: 'tmpfs', path: '/run/user/1000', size: 1627732, used: 12 }];
    } else all = mountsFor(ctx);
    // df FILE...: only the file system that holds each FILE (its longest mount point)
    var files = ctx.args.filter(function (a, i) { return (a[0] !== '-' || a === '-') && !/^-[a-zA-Z]*[Btx]$/.test(ctx.args[i - 1] || ''); });   // -t/-x TYPE, -B SIZE
    function mountOf(f) {
      var abs = ctx.fs.resolve(f);
      var m = all.filter(function (x) { return x.path === '/' || abs === x.path || abs.indexOf(x.path + '/') === 0; }).sort(function (a, b) { return b.path.length - a.path.length; })[0];
      if (!ctx.fs.stat(abs) && m.path !== abs) { ctx.err('df: ' + f + (isBB(ctx) ? ": can't find mount point" : ': No such file or directory')); code = 1; return null; }
      return Object.assign({ size: 0, used: 0 }, m);
    }
    var list = function () { return files.length ? files.map(mountOf).filter(Boolean) : all.filter(function (m) { return !m.hidden; }); };
    var hs = function (kb) { if (!kb) return '0'; var b = kb * 1024, u = ['', 'K', 'M', 'G', 'T'], i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return (b < 10 && i ? (Math.ceil(b * 10) / 10).toFixed(1) : String(Math.ceil(b))) + u[i]; };
    if (isBB(ctx)) {
      ctx.out(human ? 'Filesystem                Size      Used Available Use% Mounted on' : 'Filesystem           1K-blocks      Used Available Use% Mounted on');
      list().forEach(function (m) {
        var avail = m.size - m.used, pct = m.size ? Math.ceil(m.used * 100 / m.size) : 0;
        ctx.out(padR(m.fs, 20) + ' ' + padL(human ? hs(m.size) : m.size, 9) + ' ' + padL(human ? hs(m.used) : m.used, 9) + ' ' + padL(human ? hs(avail) : avail, 9) + ' ' + padL(pct + '%', 4) + ' ' + m.path);
      });
      return code;
    }
    var mounts = list();
    if (!mounts.length) return code;
    var rows = [human ? ['Filesystem', 'Size', 'Used', 'Avail', 'Use%', 'Mounted on'] : ['Filesystem', '1K-blocks', 'Used', 'Available', 'Use%', 'Mounted on']];
    mounts.forEach(function (m) {
      var avail = m.size - m.used, pct = m.size ? Math.ceil(m.used * 100 / m.size) + '%' : '-';
      rows.push([m.fs, human ? hs(m.size) : String(m.size), human ? hs(m.used) : String(m.used), human ? hs(avail) : String(avail), pct, m.path]);
    });
    var w = [0, 0, 0, 0, 0];
    rows.forEach(function (r) { for (var i = 0; i < 5; i++) w[i] = Math.max(w[i], r[i].length); });
    rows.forEach(function (r, ri) { ctx.out(padR(r[0], w[0]) + ' ' + [1, 2, 3, 4].map(function (i) { return ri === 0 && i === 4 ? padL(r[i], w[i]) : padL(r[i], w[i]); }).join(' ') + ' ' + r[5]); });
    return code;
  }, { summary: 'Show disk usage (df -h)' });
  reg('mount', function (ctx) {
    if (ctx.args.length && ctx.args[0][0] !== '-') { ctx.err(ctx.user.uid === 0 ? 'mount: ' + ctx.args[ctx.args.length - 1] + ': permission denied.' : 'mount: only root can do that'); return 1; }
    if (ctx.shell.frame.kind === 'host') {
      ['sysfs on /sys type sysfs (rw,nosuid,nodev,noexec,relatime)', 'proc on /proc type proc (rw,nosuid,nodev,noexec,relatime)',
        'udev on /dev type devtmpfs (rw,nosuid,relatime,size=4049152k,nr_inodes=1012288,mode=755,inode64)', 'tmpfs on /run type tmpfs (rw,nosuid,nodev,noexec,relatime,size=1627736k,mode=755,inode64)',
        '/dev/sda1 on / type ext4 (rw,relatime,discard,errors=remount-ro,commit=30)', 'tmpfs on /dev/shm type tmpfs (rw,nosuid,nodev,inode64)',
        'cgroup2 on /sys/fs/cgroup type cgroup2 (rw,nosuid,nodev,noexec,relatime,nsdelegate,memory_recursiveprot)', '/dev/sda15 on /boot/efi type vfat (rw,relatime,fmask=0077,dmask=0077)'].forEach(function (l) { ctx.out(l); });
      return 0;
    }
    mountsFor(ctx).forEach(function (m) { ctx.out(m.fs + ' on ' + m.path + ' type ' + m.type + ' (' + m.opts + ')'); });
    return 0;
  }, { summary: 'List mounted file systems' });
  reg('free', function (ctx) {
    var h = ctx.args.some(function (a) { return /h/.test(a); });
    if (isBB(ctx)) {
      ctx.out('              total        used        free      shared  buff/cache   available');
      ctx.out('Mem:        8135212     2347820     1544816        3392     4242576     5521840');
      ctx.out('Swap:             0           0           0');
      return 0;
    }
    ctx.out('               total        used        free      shared  buff/cache   available');
    ctx.out(h ? 'Mem:           7.8Gi       2.2Gi       1.5Gi       3.3Mi       4.0Gi       5.3Gi' : 'Mem:         8135212     2347820     1544816        3392     4242576     5521840');
    ctx.out(h ? 'Swap:             0B          0B          0B' : 'Swap:              0           0           0');
    return 0;
  }, { summary: 'Show memory usage' });
  reg('ip', function (ctx) {
    var sub = ctx.args.filter(function (a) { return a[0] !== '-'; })[0] || '';
    var host = ctx.shell.frame.kind === 'host', ip = host ? '192.168.1.50' : podIP(ctx);
    if (/^a(d(d(r(e(s(s)?)?)?)?)?)?$/.test(sub)) {
      ctx.out('1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000');
      ctx.out('    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00');
      ctx.out('    inet 127.0.0.1/8 scope host lo');
      ctx.out('       valid_lft forever preferred_lft forever');
      ctx.out((host ? '2: eth0' : '2: eth0@if9') + ': <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc ' + (host ? 'fq_codel state UP group default qlen 1000' : 'noqueue state UP group default'));
      ctx.out('    link/ether ' + (host ? '52:54:00:8a:3c:1d' : '4a:3c:5d:6e:7f:80') + ' brd ff:ff:ff:ff:ff:ff');
      ctx.out('    inet ' + ip + (host ? '/24 brd 192.168.1.255' : '/24 brd ' + ip.replace(/\.\d+$/, '.255')) + ' scope global eth0');
      ctx.out('       valid_lft forever preferred_lft forever');
      if (host) {
        ctx.out('3: docker0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN group default');
        ctx.out('    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0');
        ctx.out('4: br-5f1c0a9e2b7d: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP group default');
        ctx.out('    inet 192.168.49.1/24 brd 192.168.49.255 scope global br-5f1c0a9e2b7d');
      }
      return 0;
    }
    if (/^r(o(u(t(e)?)?)?)?$/.test(sub)) {
      if (host) { ctx.out('default via 192.168.1.1 dev eth0 proto dhcp src 192.168.1.50 metric 100'); ctx.out('172.17.0.0/16 dev docker0 proto kernel scope link src 172.17.0.1 linkdown'); ctx.out('192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.50 metric 100'); ctx.out('192.168.49.0/24 dev br-5f1c0a9e2b7d proto kernel scope link src 192.168.49.1'); }
      else { ctx.out('default via ' + ip.replace(/\.\d+$/, '.1') + ' dev eth0'); ctx.out(ip.replace(/\.\d+$/, '.0') + '/24 dev eth0 scope link  src ' + ip); }
      return 0;
    }
    ctx.err('Usage: ip [ OPTIONS ] OBJECT { COMMAND | help }');
    ctx.err('where  OBJECT := { address | link | route | neigh | rule }');
    return sub ? 1 : 255;
  }, { summary: 'Show network addresses and routes (ip a, ip r)' });
  reg('ifconfig', function (ctx) {
    var ip = ctx.shell.frame.kind === 'host' ? '192.168.1.50' : podIP(ctx);
    ctx.out('eth0      Link encap:Ethernet  HWaddr 4A:3C:5D:6E:7F:80');
    ctx.out('          inet addr:' + ip + '  Bcast:' + ip.replace(/\.\d+$/, '.255') + '  Mask:255.255.255.0');
    ctx.out('          UP BROADCAST RUNNING MULTICAST  MTU:1500  Metric:1');
    ctx.out('');
    ctx.out('lo        Link encap:Local Loopback');
    ctx.out('          inet addr:127.0.0.1  Mask:255.0.0.0');
    ctx.out('          UP LOOPBACK RUNNING  MTU:65536  Metric:1');
    return 0;
  }, { summary: 'Show network interfaces', hidden: true });

  /* ------------------------------------------------------------------ help, watch, sudo, time, timeout */

  var CATEGORY = {
    'Files and directories': ['ls', 'cd', 'pwd', 'cat', 'less', 'touch', 'mkdir', 'rm', 'rmdir', 'cp', 'mv', 'chmod', 'tree', 'find', 'nano', 'vi', 'head', 'tail', 'wc', 'diff'],
    'Text and data': ['echo', 'printf', 'grep', 'sort', 'uniq', 'cut', 'tr', 'sed', 'awk', 'jq', 'xargs', 'tee', 'base64', 'seq'],
    'System and shell': ['whoami', 'id', 'hostname', 'uname', 'date', 'sleep', 'env', 'export', 'unset', 'alias', 'history', 'which', 'type', 'ps', 'df', 'watch', 'sudo', 'jobs', 'kill', 'clear', 'exit'],
    'Network': ['curl', 'wget', 'nc', 'nslookup', 'dig', 'ping', 'ip'],
  };
  reg('help', function (ctx) {
    var f = ctx.shell.frame;
    if (ctx.args.length) {
      var code = 0;
      ctx.args.forEach(function (n) {
        var meta = KS.commands.meta(n);
        if (!meta) { ctx.err(P(ctx) + 'help: no help topics match `' + n + "'.  Try `help help' or `man -k " + n + "' or `info " + n + "'."); code = 1; return; }
        ctx.out(n + ': ' + (meta.usage || n));
        if (meta.summary) ctx.out('    ' + meta.summary + '.');
      });
      return code;
    }
    var available = KS.commands.list().filter(function (n) { var m = KS.commands.meta(n) || {}; return !m.hidden && f.allows(n, m) && (f.kind === 'host' || (f.tools ? f.tools.has(n) || m.shellBuiltin : true)); });
    if (f.kind !== 'host') {
      ctx.out('Commands available in this ' + (f.kind === 'container' ? 'container' : 'shell') + ':');
      ctx.out('');
      wrapNames(ctx, available);
      return 0;
    }
    var tools = available.filter(function (n) { var m = KS.commands.meta(n) || {}; return !m.builtin; });
    ctx.out('Kubernetes Labs terminal: an Ubuntu 24.04 shell with a local Minikube cluster.');
    ctx.out('');
    if (tools.length) {
      ctx.out('Kubernetes and tools:');
      tools.forEach(function (n) { var m = KS.commands.meta(n) || {}; ctx.out('  ' + padR(n, 12) + (m.summary || '')); });
      ctx.out('');
    }
    Object.keys(CATEGORY).forEach(function (cat) {
      var names = CATEGORY[cat].filter(function (n) { return available.indexOf(n) >= 0; });
      if (!names.length) return;
      ctx.out(cat + ':');
      wrapNames(ctx, names);
      ctx.out('');
    });
    ctx.out('Type COMMAND --help for details. Tab completes, Up/Down recalls history, Ctrl+C stops a command.');
    return 0;
  }, { summary: 'List the commands you can use here', ownHelp: true });
  function wrapNames(ctx, names) {
    var line = ' ';
    names.forEach(function (n) {
      if (line.length + n.length + 1 > 78) { ctx.out(line); line = ' '; }
      line += ' ' + n;
    });
    if (line.trim()) ctx.out(line);
  }
  reg('watch', async function (ctx) {
    var g = getopt(ctx, 'watch', ctx.args, { short: 'tdbegcxp', arg: 'n', long: { interval: 'arg', 'no-title': 'flag', differences: 'optional', exec: 'flag', precise: 'flag' }, alias: { interval: 'n', 'no-title': 't', differences: 'd', exec: 'x', precise: 'p' }, stopAtFirst: true });
    if (g.error != null) return g.error;
    if (!g.rest.length) { ctx.err('\nUsage:\n watch [options] command\n\nOptions:\n  -n, --interval <secs>  seconds to wait between updates\n  -t, --no-title         turn off header'); return 1; }
    var interval = Math.max(0.1, parseFloat(g.opts.n || '2') || 2), cmdline = g.rest.join(' '), width = ctx.cols || 80;
    var live = ctx.live();
    async function frame() {
      var r = await ctx.run(cmdline, { captureErr: true });
      var lines = [];
      if (!g.opts.t) {
        var left = 'Every ' + interval.toFixed(1) + 's: ' + cmdline, right = ctx.hostname + ': ' + strftime('%a %b %e %H:%M:%S %Y', now(ctx));
        var space = width - left.length - right.length;
        lines.push(space >= 1 ? left + new Array(space + 1).join(' ') + right : left.slice(0, Math.max(0, width - right.length - 1)) + ' ' + right);
        lines.push('');
      }
      return lines.concat(toLines(r.stdout));
    }
    live.update(await frame());
    if (!ctx.world.realtime) { live.done(); return 0; }
    while (await ctx.sleep(interval * 1000)) live.update(await frame());
    live.done();
    return 0;
  }, { summary: 'Re-run a command every 2 seconds (watch kubectl get pods)', usage: 'watch [-n seconds] command' });
  reg('sudo', async function (ctx) {
    var args = ctx.args.slice(), o = {};
    while (args.length && args[0][0] === '-') {
      var a = args.shift();
      if (a === '-i' || a === '--login') o.i = true;
      else if (a === '-s' || a === '--shell') o.s = true;
      else if (a === '-E' || a === '--preserve-env' || a === '-H' || a === '-n' || a === '-S') { /* accepted */ }
      else if (a === '-u' || a === '--user') o.u = args.shift();
      else if (a === '-k' || a === '-K' || a === '-v') return 0;
      else if (a === '-l') { ctx.out('Matching Defaults entries for student on kubelab:'); ctx.out('    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin\\:/snap/bin, use_pty'); ctx.out(''); ctx.out('User student may run the following commands on kubelab:'); ctx.out('    (ALL : ALL) ALL'); ctx.out('    (ALL) NOPASSWD: ALL'); return 0; }
      else if (a === '-V' || a === '--version') { ctx.out('Sudo version 1.9.15p5'); return 0; }
      else if (a === '--') break;
      else { ctx.err("sudo: invalid option -- '" + a.replace(/^-+/, '')[0] + "'"); ctx.err('usage: sudo -h | -K | -k | -V'); return 1; }
    }
    var f = ctx.shell.frame, root = { uid: 0, gid: 0, name: 'root', groups: [0] };
    var child = f.fork({ user: root, home: '/root', colorPrompt: false });
    child.env = Object.assign({}, f.env, { HOME: '/root', USER: 'root', LOGNAME: 'root', SUDO_USER: f.user.name || '', SUDO_UID: String(f.user.uid), SUDO_GID: String(f.user.gid), SUDO_COMMAND: args.join(' ') || '/bin/bash' });
    child.aliases = {};
    if (o.i || o.s || (args[0] === 'su' && args.length <= 2) || ((args[0] === 'bash' || args[0] === 'sh') && args.length === 1)) {
      if (o.i || (args[0] === 'su' && args[1] === '-')) child.cwd = '/root';
      if (args[0] === 'sh') child.shell = 'dash';
      child.interactive = true;
      return ctx.shell.term.pushFrame(child);
    }
    if (!args.length) {
      ctx.err('usage: sudo -h | -K | -k | -V');
      ctx.err('usage: sudo -v [-ABkNnS] [-g group] [-h host] [-p prompt] [-u user]');
      ctx.err('usage: sudo -l [-ABkNnS] [-g group] [-h host] [-p prompt] [-U user] [-u user] [command [arg ...]]');
      ctx.err('usage: sudo [-ABbEHkNnPS] [-r role] [-t type] [-C num] [-D directory] [-g group] [-h host] [-p prompt] [-R directory] [-T timeout] [-u user] [VAR=value] [-i | -s] [command [arg ...]]');
      ctx.err('usage: sudo -e [-ABkNnS] [-r role] [-t type] [-C num] [-D directory] [-g group] [-h host] [-p prompt] [-R directory] [-T timeout] [-u user] file ...');
      return 1;
    }
    var r = child.resolve(args[0]);
    if (r.notFound || (r.meta && r.meta.shellBuiltin && SHELL_ONLY[args[0]])) { ctx.err('sudo: ' + args[0] + ': command not found'); return 1; }
    return ctx.shell.exec(args, { frame: child });
  }, { summary: 'Run a command as root', hostOnly: true });
  reg('su', function (ctx) {
    if (ctx.user.uid !== 0) { ctx.err('Password: '); ctx.err('su: Authentication failure'); return 1; }
    return 0;
  }, { summary: 'Switch user', hostOnly: true, hidden: true });
  reg('time', async function (ctx) {
    var start = now(ctx), code = 0;
    if (ctx.args.length) code = await ctx.shell.exec(ctx.args);
    var secs = Math.max(0.004, (now(ctx) - start) / 1000);
    var fmtT = function (s) { return Math.floor(s / 60) + 'm' + (s % 60).toFixed(3) + 's'; };
    ctx.err('');
    ctx.err('real\t' + fmtT(secs));
    ctx.err('user\t' + fmtT(0.003));
    ctx.err('sys\t' + fmtT(0.001));
    return code;
  }, { summary: 'Time a command' });
  reg('timeout', async function (ctx) {
    var args = ctx.args.slice();
    while (args.length && /^-/.test(args[0])) { var a = args.shift(); if (a === '-s' || a === '-k' || a === '--signal' || a === '--kill-after') args.shift(); }
    var spec = args.shift(), m = /^(\d*\.?\d+)([smhd]?)$/.exec(spec || '');
    if (!m) { if (spec === undefined) return usageError(ctx, 'timeout', 'missing operand', 125); ctx.err("timeout: invalid time interval '" + spec + "'"); ctx.err("Try 'timeout --help' for more information."); return 125; }
    if (!args.length) return usageError(ctx, 'timeout', "missing operand after '" + spec + "'", 125);
    var ms = parseFloat(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] * 1000;
    var parent = ctx.shell.proc, child = new KS.session.Proc(ctx.world, { background: parent.background });
    child.deadline = now(ctx) + ms;
    var off = parent.onInterrupt(function () { child.interrupt('INT'); }), timer = null;
    if (ctx.world.realtime) timer = setTimeout(function () { child.interrupt('TERM'); }, ms);
    var code;
    try { code = await ctx.shell.exec(args, { proc: child }); }
    finally { if (timer) clearTimeout(timer); off(); }
    return child.signal === 'TERM' ? 124 : code;
  }, { summary: 'Run a command with a time limit' });

  /* ------------------------------------------------------------------ editors */

  async function editorCmd(ctx) {
    var name = ctx.argv[0], file = ctx.args.filter(function (a) { return a[0] !== '-' && a[0] !== '+'; })[0];
    var content = '';
    if (file) {
      var st = ctx.fs.stat(file);
      if (st && st.type === 'dir') { ctx.err(name === 'nano' ? '"' + file + '" is a directory' : '"' + file + '" is a directory'); return 1; }
      var r = ctx.fs.readFile(file);
      if (r.ok) content = r.data;
      else if (r.code !== 'ENOENT') { ctx.err(name === 'nano' ? '[ Error reading ' + file + ': ' + ERR(r.code) + ' ]' : '"' + file + '" [Permission Denied]'); }
    }
    var title = name === 'nano' ? 'GNU nano 7.2' : name === 'vi' && isBB(ctx) ? 'BusyBox vi' : 'VIM - Vi IMproved 9.1';
    var result = await ctx.edit({ path: file ? ctx.fs.resolve(file) : null, content: content, title: title, editor: name, file: file || null });
    if (result == null || !file) return 0;
    var w = ctx.fs.writeFile(file, result);
    if (!w.ok) {
      ctx.err(name === 'nano' ? '[ Error writing ' + file + ': ' + ERR(w.code) + ' ]' : '"' + file + '" E212: Can\'t open file for writing');
      return 1;
    }
    return 0;
  }
  ['nano', 'vi', 'vim'].forEach(function (n) { reg(n, editorCmd, { summary: n === 'nano' ? 'Edit a file (Ctrl+O saves, Ctrl+X exits)' : 'Edit a file (:wq saves and quits)' }); });

  /* ------------------------------------------------------------------ network clients */

  var DEFAULT_TIMEOUT_MS = 5000;
  var STATUS_TEXT = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified',
    307: 'Temporary Redirect', 308: 'Permanent Redirect', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
    409: 'Conflict', 429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };
  var PORT_NAMES = { 21: 'ftp', 22: 'ssh', 25: 'smtp', 53: 'domain', 80: 'http', 443: 'https', 3306: 'mysql', 5432: 'postgresql', 6379: 'redis', 8080: 'http-alt', 9090: 'websm', 2379: '*', 10250: '*' };
  function parseUrl(raw) {
    var u = String(raw);
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(u)) u = 'http://' + u;
    var m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?:([^@\/?#]*)@)?(\[[^\]]+\]|[^:\/?#]*)(?::(\d*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(u);
    if (!m || !m[3]) return null;
    var scheme = m[1].toLowerCase(), path = m[5] || '/';
    return { scheme: scheme, user: m[2] || null, host: m[3].toLowerCase(), port: m[4] ? +m[4] : scheme === 'https' ? 443 : 80, explicitPort: !!m[4],
      path: path, query: m[6] || '', href: scheme + '://' + m[3] + (m[4] ? ':' + m[4] : '') + path + (m[6] || ''), raw: String(raw) };
  }
  function resolveRelative(base, loc) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(loc)) return loc;
    if (loc[0] === '/') return base.scheme + '://' + base.host + (base.explicitPort ? ':' + base.port : '') + loc;
    return base.scheme + '://' + base.host + (base.explicitPort ? ':' + base.port : '') + base.path.replace(/[^\/]*$/, '') + loc;
  }
  function hostsLookup(ctx, host) {
    if (ctx.shell.frame.kind !== 'host' || /^(localhost|\d+\.\d+\.\d+\.\d+)$/.test(host)) return null;
    var data = ctx.fs.read('/etc/hosts') || '', lines = data.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var parts = lines[i].replace(/#.*/, '').trim().split(/\s+/);
      if (parts.length > 1 && parts.slice(1).indexOf(host) >= 0) return parts[0];
    }
    return null;
  }
  function remoteIp(host) {
    var known = { 'github.com': '140.82.121.4', 'raw.githubusercontent.com': '185.199.108.133', 'objects.githubusercontent.com': '185.199.110.133', 'dl.k8s.io': '34.107.204.206', 'get.helm.sh': '152.199.39.108' };
    if (known[host]) return known[host];
    var h = 0;
    for (var i = 0; i < host.length; i++) h = (h * 31 + host.charCodeAt(i)) >>> 0;
    return (104 + h % 60) + '.' + (h >> 8 & 255) + '.' + (h >> 16 & 255) + '.' + (1 + (h >> 24) % 250);
  }
  function guessType(path) {
    if (/\.ya?ml$/.test(path)) return 'text/plain; charset=utf-8';
    if (/\.json$/.test(path)) return 'application/json';
    if (/\.(html?)$/.test(path)) return 'text/html';
    if (/\.(tgz|gz|tar)$/.test(path)) return 'application/octet-stream';
    return 'text/plain; charset=utf-8';
  }
  function remoteFetch(url) {
    if (!KS.remote || typeof KS.remote.has !== 'function') return null;
    var cands = [url.raw, url.href, url.href.replace(/\/$/, ''), url.raw.replace(/\/$/, '')];
    for (var i = 0; i < cands.length; i++) {
      if (KS.remote.has(cands[i])) { var body = KS.remote.fetch(cands[i]); if (body != null) return body; }
    }
    return null;
  }
  function netRequest(ctx, req) {
    var url = req.url, remote = remoteFetch(url);
    if (remote != null) {
      var body = typeof remote === 'string' ? remote : remote.body != null ? String(remote.body) : JSON.stringify(remote);
      return { ok: true, status: remote.status || 200, headers: Object.assign({ 'content-type': guessType(url.path), 'content-length': String(SH.byteLength(body)) }, remote.headers || {}),
        body: body, ip: remoteIp(url.host), ms: 60 + Math.min(1500, Math.floor(SH.byteLength(body) / 2000)) };
    }
    var net = ctx.cluster && ctx.cluster.network;
    if (!net || typeof net.http !== 'function') return { ok: false, error: 'resolve', ms: 1 };
    var target = url.href, ip = hostsLookup(ctx, url.host);
    if (ip) target = url.scheme + '://' + ip + (url.explicitPort ? ':' + url.port : '') + url.path + url.query;
    var res;
    try { res = net.http({ source: ctx.source, method: req.method, url: target, headers: req.headers, body: req.body, timeoutMs: req.timeoutMs }); }
    catch (e) { res = { ok: false, error: 'refused', message: (e && e.message) || String(e), ms: 0 }; }
    return res || { ok: false, error: 'resolve', ms: 1 };
  }
  function emitConnect(ctx, host, port, ip) {
    if (!ctx.inContainer || !KS.session || !KS.session.emitRuntime) return;
    KS.session.emitRuntime(ctx.world, ctx.shell.frame, { type: 'connect', host: host, port: port, ip: ip || null });
  }
  function headerName(k) { return String(k).split('-').map(function (p) { return p ? p[0].toUpperCase() + p.slice(1) : p; }).join('-'); }
  function headerValue(h, name) {
    if (!h) return undefined;
    var k = Object.keys(h).filter(function (x) { return x.toLowerCase() === name; })[0];
    return k ? h[k] : undefined;
  }
  function httpDate(ms) { var d = new Date(ms); return DAYS[d.getUTCDay()] + ', ' + pad2(d.getUTCDate()) + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' + strftime('%H:%M:%S', ms) + ' GMT'; }
  function responseHeaders(ctx, res, body) {
    var h = Object.assign({}, res.headers || {});
    if (headerValue(h, 'date') === undefined) h.Date = httpDate(now(ctx));
    if (headerValue(h, 'content-length') === undefined && headerValue(h, 'transfer-encoding') === undefined) h['Content-Length'] = String(SH.byteLength(body));
    return Object.keys(h).map(function (k) { return headerName(k) + ': ' + h[k]; });
  }
  function curlVersion(ctx) {
    if (!ctx.inContainer) return '8.5.0';
    var ref = KS.session ? KS.session.imageRef(ctx.view) : '';
    var m = /curlimages\/curl:(\d+\.\d+\.\d+)/.exec(ref);
    if (m) return m[1];
    if (/curlimages/.test(ref)) return '8.17.0';
    return isBB(ctx) ? '8.14.1' : '7.88.1';
  }
  function sizeShort(n) { if (n < 100000) return String(n); if (n < 10240000) return Math.round(n / 1024) + 'k'; return (n / 1048576).toFixed(1) + 'M'; }
  function curlMeter(size, ms) {
    var hs = sizeShort(size), speed = sizeShort(Math.round(size / Math.max(0.001, (ms || 2) / 1000)));
    return ['  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current',
      '                                 Dload  Upload   Total   Spent    Left  Speed',
      '100 ' + padL(hs, 5) + '  100 ' + padL(hs, 5) + '    0     0 ' + padL(speed, 6) + '      0 --:--:-- --:--:-- --:--:-- ' + padL(speed, 6)];
  }
  var CURL_LONG = {
    silent: ['s'], 'show-error': ['S'], verbose: ['v'], include: ['i'], head: ['I'], location: ['L'], output: ['o', 1], 'remote-name': ['O'], request: ['X', 1],
    header: ['H', 1], data: ['d', 1], 'data-raw': [null, 1], 'data-binary': [null, 1], 'data-ascii': [null, 1], 'data-urlencode': [null, 1], json: [null, 1],
    insecure: ['k'], fail: ['f'], 'fail-with-body': [null], 'write-out': ['w', 1], 'max-time': ['m', 1], 'connect-timeout': [null, 1], user: ['u', 1],
    'user-agent': ['A', 1], resolve: [null, 1], ipv4: ['4'], ipv6: ['6'], 'no-buffer': ['N'], retry: [null, 1], 'retry-delay': [null, 1], 'retry-all-errors': [null],
    cacert: [null, 1], cert: ['E', 1], key: [null, 1], compressed: [null], 'http1.1': [null], http2: [null], 'progress-bar': ['#'], get: ['G'], form: ['F', 1],
    cookie: ['b', 1], referer: ['e', 1], 'max-redirs': [null, 1], proxy: ['x', 1], noproxy: [null, 1], help: ['h'], version: ['V'], 'create-dirs': [null],
    url: [null, 1], 'remote-header-name': ['J'], globoff: ['g'], 'output-dir': [null, 1],
  };
  var CURL_SHORT = {};
  Object.keys(CURL_LONG).forEach(function (k) { if (CURL_LONG[k][0]) CURL_SHORT[CURL_LONG[k][0]] = k; });
  function parseCurl(ctx, args) {
    var o = { header: [], data: [] }, urls = [];
    function bad(opt, why) { ctx.err('curl: option ' + opt + ': ' + why); ctx.err("curl: try 'curl --help' or 'curl --manual' for more information"); return { error: 2 }; }
    function set(name, val) {
      if (name === 'header') o.header.push(val);
      else if (/^data/.test(name) || name === 'json') { o.data.push(name === 'data-urlencode' ? encodeURIComponent(val).replace(/%3D/, '=') : name === 'data' || name === 'data-ascii' ? String(val).replace(/[\r\n]/g, '') : val); if (name === 'json') o.json = true; }
      else if (name === 'url') urls.push(val);
      else o[name] = val;
    }
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a.length > 2 && a.slice(0, 2) === '--') {
        var name = a.slice(2), neg = false;
        if (!CURL_LONG[name] && name.indexOf('no-') === 0 && CURL_LONG[name.slice(3)]) { neg = true; name = name.slice(3); }
        var spec = CURL_LONG[name];
        if (!spec) return bad(a, 'is unknown');
        if (spec[1]) { if (i + 1 >= args.length) return bad(a, 'requires parameter'); set(name, args[++i]); }
        else o[name] = !neg;
        continue;
      }
      if (a[0] === '-' && a.length > 1) {
        for (var j = 1; j < a.length; j++) {
          var lname = CURL_SHORT[a[j]];
          if (!lname) return bad('-' + a.slice(j), 'is unknown');
          if (CURL_LONG[lname][1]) {
            var v = a.slice(j + 1);
            if (!v) { if (i + 1 >= args.length) return bad('-' + a[j], 'requires parameter'); v = args[++i]; }
            set(lname, v);
            break;
          }
          o[lname] = true;
        }
        continue;
      }
      urls.push(a);
    }
    return { o: o, urls: urls };
  }
  function curlFailure(ctx, o, url, res, timeoutMs) {
    var show = !o.silent || o['show-error'], ms = res.ms != null ? res.ms : 1, code, msg;
    switch (res.error) {
      case 'resolve': code = 6; msg = 'Could not resolve host: ' + url.host; break;
      case 'refused': code = 7; msg = 'Failed to connect to ' + url.host + ' port ' + url.port + ' after ' + ms + " ms: Couldn't connect to server"; break;
      case 'timeout':
        code = 28;
        msg = o['connect-timeout'] && !o['max-time'] ? 'Failed to connect to ' + url.host + ' port ' + url.port + ' after ' + Math.max(ms, timeoutMs + 1) + ' ms: Timeout was reached'
          : 'Connection timed out after ' + Math.max(ms, timeoutMs + 1) + ' milliseconds';
        break;
      case 'reset': code = 56; msg = 'Recv failure: Connection reset by peer'; break;
      case 'empty': code = 52; msg = 'Empty reply from server'; break;
      case 'tls': code = 60; msg = 'SSL certificate problem: unable to get local issuer certificate'; break;
      default: code = 7; msg = res.message || "Couldn't connect to server";
    }
    if (o.verbose) ctx.err('* ' + (res.error === 'resolve' ? 'Could not resolve host: ' + url.host : msg));
    if (show) {
      ctx.err('curl: (' + code + ') ' + msg);
      if (code === 60) {
        ctx.err('More details here: https://curl.se/docs/sslcerts.html');
        ctx.err('');
        ctx.err('curl failed to verify the legitimacy of the server and therefore could not');
        ctx.err('establish a secure connection to it. To learn more about this situation and');
        ctx.err('how to fix it, please visit the web page mentioned above.');
      }
    }
    return code;
  }
  async function curlOne(ctx, o, raw) {
    var url = parseUrl(raw), show = !o.silent || o['show-error'];
    if (!url) { if (show) ctx.err('curl: (3) URL rejected: Malformed input to a URL function'); return 3; }
    if (url.scheme !== 'http' && url.scheme !== 'https') { if (show) ctx.err('curl: (1) Protocol "' + url.scheme + '" not supported'); return 1; }
    var method = o.request || (o.head ? 'HEAD' : o.data.length && !o.get ? 'POST' : 'GET');
    var hostHeader = url.host + (url.explicitPort ? ':' + url.port : '');
    var headers = { Host: hostHeader, 'User-Agent': o['user-agent'] || 'curl/' + curlVersion(ctx), Accept: o.json ? 'application/json' : '*/*' };
    o.header.forEach(function (h) { var i = h.indexOf(':'); if (i > 0) headers[h.slice(0, i).trim()] = h.slice(i + 1).trim(); });
    if (o.user) headers.Authorization = 'Basic ' + SH.b64encode(o.user);
    var body;
    if (o.data.length) {
      if (o.get) { url = parseUrl(url.href + (url.query ? '&' : '?') + o.data.join('&')); }
      else {
        body = o.data.join(o.json ? '' : '&');
        if (headerValue(headers, 'content-type') === undefined) headers['Content-Type'] = o.json ? 'application/json' : 'application/x-www-form-urlencoded';
        headers['Content-Length'] = String(SH.byteLength(body));
      }
    }
    var timeoutMs = o['max-time'] ? parseFloat(o['max-time']) * 1000 : o['connect-timeout'] ? parseFloat(o['connect-timeout']) * 1000 : DEFAULT_TIMEOUT_MS;
    var res, redirects = 0, verbose = [];
    while (true) {
      res = netRequest(ctx, { url: url, method: method, headers: headers, body: body, timeoutMs: timeoutMs });
      emitConnect(ctx, url.host, url.port, res && res.ip);
      var wait = res.ok ? (res.ms || 1) : res.error === 'timeout' ? Math.max(res.ms || 0, timeoutMs) : (res.ms || 1);
      if (!(await ctx.sleep(Math.min(wait, timeoutMs + 1)))) return 130;
      if (o.verbose) {
        verbose.push('*   Trying ' + (res.ip || url.host) + ':' + url.port + '...');
        if (res.ok) {
          verbose.push('* Connected to ' + url.host + ' (' + (res.ip || url.host) + ') port ' + url.port);
          verbose.push('> ' + method + ' ' + url.path + url.query + ' HTTP/1.1');
          Object.keys(headers).forEach(function (k) { verbose.push('> ' + k + ': ' + headers[k]); });
          verbose.push('> ');
        }
      }
      if (!res.ok) break;
      var loc = headerValue(res.headers, 'location');
      if (o.location && res.status >= 300 && res.status < 400 && loc && redirects < 50) {
        if (o.verbose) verbose.push('< HTTP/1.1 ' + res.status + ' ' + (STATUS_TEXT[res.status] || ''), '* Issue another request to this URL: \'' + resolveRelative(url, loc) + "'");
        url = parseUrl(resolveRelative(url, loc));
        headers.Host = url.host + (url.explicitPort ? ':' + url.port : '');
        if (method === 'POST' && res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; }
        redirects++;
        continue;
      }
      break;
    }
    verbose.forEach(function (l) { ctx.err(l); });
    if (!res.ok) return curlFailure(ctx, o, url, res, timeoutMs);
    var status = res.status || 200, text = res.body == null ? '' : String(res.body);
    var statusLine = 'HTTP/1.1 ' + status + ' ' + (STATUS_TEXT[status] || '');
    var hdrs = responseHeaders(ctx, res, text);
    if (o.verbose) { ctx.err('< ' + statusLine); hdrs.forEach(function (h) { ctx.err('< ' + h); }); ctx.err('< '); }
    if (o.fail && status >= 400) {
      if (show) ctx.err('curl: (22) The requested URL returned error: ' + status);
      return 22;
    }
    var output = method === 'HEAD' ? '' : text;
    if (o.include || o.head) output = statusLine + '\r\n'.replace('\r', '') + hdrs.join('\n') + '\n\n' + output;
    var toFile = o.output || o['remote-name'];
    if (toFile && o.output !== '-') {
      var file = o.output || SH.basename(url.path);
      if (!file || url.path === '/') { if (show) ctx.err('curl: Remote file name has no length!'); return 23; }
      if (o['output-dir']) file = o['output-dir'].replace(/\/$/, '') + '/' + file;
      if (!o.silent) curlMeter(SH.byteLength(output), res.ms).forEach(function (l) { ctx.err(l); });
      var w = ctx.fs.writeFile(file, output);
      if (!w.ok) { if (show) ctx.err('curl: (23) Failure writing output to destination, passed ' + SH.byteLength(output) + ' returned 4294967295'); return 23; }
    } else {
      if (!ctx.isTTY && !o.silent && !o.verbose) curlMeter(SH.byteLength(output), res.ms).forEach(function (l) { ctx.err(l); });
      ctx.write(output);
    }
    if (o.verbose) ctx.err('* Connection #0 to host ' + url.host + ' left intact');
    if (o['write-out']) {
      var vars = { http_code: status, response_code: status, url_effective: url.href, remote_ip: res.ip || '', remote_port: url.port, size_download: SH.byteLength(text),
        time_total: ((res.ms || 1) / 1000).toFixed(6), content_type: headerValue(res.headers, 'content-type') || '', num_redirects: redirects, method: method };
      ctx.write(interpretEscapes(o['write-out'].replace(/%\{(\w+)\}/g, function (m, k) { return vars[k] != null ? String(vars[k]) : ''; }), false).text);
    }
    return o['fail-with-body'] && status >= 400 ? 22 : 0;
  }
  reg('curl', async function (ctx) {
    var p = parseCurl(ctx, ctx.args);
    if (p.error != null) return p.error;
    if (p.o.version) {
      var v = curlVersion(ctx);
      ctx.out('curl ' + v + ' (x86_64-' + (isBB(ctx) ? 'alpine-linux-musl' : 'pc-linux-gnu') + ') libcurl/' + v + ' OpenSSL/3.0.13 zlib/1.3 brotli/1.1.0 zstd/1.5.5 libidn2/2.3.7 libpsl/0.21.2 nghttp2/1.59.0');
      ctx.out('Release-Date: ' + (v === '8.5.0' ? '2023-12-06, security patched: 8.5.0-2ubuntu10.6' : '2025-11-05'));
      ctx.out('Protocols: dict file ftp ftps gopher gophers http https imap imaps ldap ldaps mqtt pop3 pop3s rtsp smb smbs smtp smtps telnet tftp');
      ctx.out('Features: alt-svc AsynchDNS brotli HSTS HTTP2 HTTPS-proxy IDN IPv6 Largefile libz NTLM PSL SSL threadsafe TLS-SRP UnixSockets zstd');
      return 0;
    }
    if (p.o.help) { ctx.out('Usage: curl [options...] <url>'); ctx.out(' -d, --data <data>           HTTP POST data'); ctx.out(' -f, --fail                  Fail fast with no output on HTTP errors'); ctx.out(' -h, --help <category>       Get help for commands'); ctx.out(' -i, --include               Include response headers in output'); ctx.out(' -o, --output <file>         Write to file instead of stdout'); ctx.out(' -O, --remote-name           Write output to file named as remote file'); ctx.out(' -s, --silent                Silent mode'); ctx.out(' -v, --verbose               Make the operation more talkative'); return 0; }
    if (!p.urls.length) { ctx.err('curl: no URL specified'); ctx.err("curl: try 'curl --help' or 'curl --manual' for more information"); return 2; }
    var code = 0;
    for (var i = 0; i < p.urls.length; i++) {
      code = await curlOne(ctx, p.o, p.urls[i]);
      if (code === 130 || ctx.interrupted) return 130;
    }
    return code;
  }, { summary: 'Transfer data from or to a server (HTTP)', usage: 'curl [options...] <url>', ownHelp: true });

  function wgetBusybox(ctx, o, url, res, text) {
    var label = o.O === '-' ? '-' : (o.O || SH.basename(url.path) || 'index.html');
    if (!o.q) ctx.err('Connecting to ' + url.host + (url.explicitPort || url.port !== 80 ? ':' + url.port : '') + ' (' + (res.ip || url.host) + ':' + url.port + ')');
    if (o.spider) { if (!o.q) ctx.err('remote file exists'); return 0; }
    var size = SH.byteLength(text), bar = '|' + new Array(33).join('*') + '|';
    if (o.O === '-') {
      if (!o.q) ctx.err('writing to stdout');
      ctx.write(text);
      if (!o.q) { ctx.err(padR('-', 20) + ' 100% ' + bar + ' ' + padL(size, 5) + '  0:00:00 ETA'); ctx.err('written to stdout'); }
      return 0;
    }
    if (!o.O && ctx.fs.exists(label)) { ctx.err("wget: can't open '" + label + "': File exists"); return 1; }
    if (!o.q) ctx.err("saving to '" + label + "'");
    var w = ctx.fs.writeFile(label, text);
    if (!w.ok) { ctx.err("wget: can't open '" + label + "': " + ERR(w.code)); return 1; }
    if (!o.q) { ctx.err(padR(SH.basename(label).slice(0, 20), 20) + ' 100% ' + bar + ' ' + padL(size, 5) + '  0:00:00 ETA'); ctx.err("'" + label + "' saved"); }
    return 0;
  }
  function wgetGnu(ctx, o, url, res, text) {
    var stamp = strftime('%Y-%m-%d %H:%M:%S', now(ctx));
    var file = o.O && o.O !== '-' ? o.O : (SH.basename(url.path) || 'index.html');
    if (!o.O && ctx.fs.exists(file)) { var n = 1; while (ctx.fs.exists(file + '.' + n)) n++; file = file + '.' + n; }
    var status = res.status || 200, size = SH.byteLength(text), type = String(headerValue(res.headers, 'content-type') || 'text/html').split(';')[0];
    if (!o.q) {
      ctx.err('--' + stamp + '--  ' + url.href);
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(url.host)) ctx.err('Resolving ' + url.host + ' (' + url.host + ')... ' + (res.ip || url.host));
      ctx.err('Connecting to ' + url.host + ' (' + url.host + ')|' + (res.ip || url.host) + '|:' + url.port + '... connected.');
      ctx.err('HTTP request sent, awaiting response... ' + status + ' ' + (STATUS_TEXT[status] || ''));
    }
    if (status >= 400) {
      if (!o.q) ctx.err(stamp + ' ERROR ' + status + ': ' + (STATUS_TEXT[status] || '') + '.');
      return 8;
    }
    if (o.spider) { if (!o.q) { ctx.err('Length: ' + size + ' [' + type + ']'); ctx.err('Remote file exists and could contain further links,'); ctx.err('but recursion is disabled -- not retrieving.'); } return 0; }
    if (!o.q) { ctx.err('Length: ' + size + ' [' + type + ']'); ctx.err('Saving to: ‘' + (o.O === '-' ? 'STDOUT' : file) + '’'); ctx.err(''); }
    if (o.O === '-') ctx.write(text);
    else {
      var w = ctx.fs.writeFile(file, text);
      if (!w.ok) { ctx.err(file + ': ' + ERR(w.code)); return 3; }
    }
    if (!o.q) {
      ctx.err(padR(o.O === '-' ? '-' : file.slice(0, 18), 19) + ' 100%[===================>] ' + padL(size, 7) + '  --.-KB/s    in 0s      ');
      ctx.err('');
      ctx.err(stamp + ' (' + (size / 1024 / Math.max(0.001, (res.ms || 1) / 1000) / 1024).toFixed(1) + ' MB/s) - ' + (o.O === '-' ? 'written to stdout' : '‘' + file + '’ saved') + ' [' + size + '/' + size + ']');
      ctx.err('');
    }
    return 0;
  }
  reg('wget', async function (ctx) {
    var args = ctx.args.slice(), o = {}, urls = [], bb = isBB(ctx);
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-q' || a === '--quiet') o.q = true;
      else if (a === '-O' || a === '--output-document') o.O = args[++i];
      else if (a.indexOf('--output-document=') === 0) o.O = a.slice(18);
      else if (/^-q?O./.test(a)) { if (a[1] === 'q') o.q = true; o.O = a.slice(a.indexOf('O') + 1); }
      else if (a === '-qO' || a === '-Oq') { o.q = true; o.O = args[++i]; }
      else if (a === '-T' || a === '--timeout') o.T = args[++i];
      else if (/^-T\d/.test(a)) o.T = a.slice(2);
      else if (a.indexOf('--timeout=') === 0) o.T = a.slice(10);
      else if (a === '--spider') o.spider = true;
      else if (a === '-S' || a === '--server-response') o.S = true;
      else if (a === '--header') (o.headers = o.headers || []).push(args[++i]);
      else if (a.indexOf('--header=') === 0) (o.headers = o.headers || []).push(a.slice(9));
      else if (a === '-U' || a === '--user-agent') o.U = args[++i];
      else if (a === '-t' || a === '--tries') i++;
      else if (/^--(tries|wait|no-check-certificate|no-verbose|show-progress)/.test(a) || a === '-nv' || a === '-c' || a === '--continue') { if (a === '-nv' || a === '--no-verbose') o.nv = true; }
      else if (a[0] === '-' && a.length > 1) {
        if (bb) { ctx.err('wget: unrecognized option: ' + a.replace(/^-+/, '')); ctx.err('BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: wget [-cqS] [--spider] [-O FILE] [-o LOGFILE] [--header STR]\n\t[--post-data STR | --post-file FILE] [-Y on/off]\n\t[-P DIR] [-U AGENT] [-T SEC] URL...'); return 1; }
        ctx.err("wget: invalid option -- '" + a.replace(/^-+/, '')[0] + "'"); ctx.err('Usage: wget [OPTION]... [URL]...'); ctx.err(''); ctx.err("Try `wget --help' for more options."); return 2;
      } else urls.push(a);
    }
    if (!urls.length) {
      if (bb) { ctx.err('BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: wget [-cqS] [--spider] [-O FILE] [-o LOGFILE] [--header STR]\n\t[--post-data STR | --post-file FILE] [-Y on/off]\n\t[-P DIR] [-U AGENT] [-T SEC] URL...'); return 1; }
      ctx.err('wget: missing URL'); ctx.err('Usage: wget [OPTION]... [URL]...'); ctx.err(''); ctx.err("Try `wget --help' for more options."); return 1;
    }
    if (o.nv) o.q = true;
    var timeoutMs = o.T ? parseFloat(o.T) * 1000 : DEFAULT_TIMEOUT_MS, code = 0;
    for (var u = 0; u < urls.length; u++) {
      var url = parseUrl(urls[u]);
      if (!url) { ctx.err(bb ? 'wget: bad address \'' + urls[u] + "'" : urls[u] + ': Invalid URL'); code = 1; continue; }
      var headers = { Host: url.host + (url.explicitPort ? ':' + url.port : ''), 'User-Agent': o.U || (bb ? 'Wget' : 'Wget/1.21.4'), Accept: '*/*', Connection: 'close' };
      (o.headers || []).forEach(function (h) { var k = h.indexOf(':'); if (k > 0) headers[h.slice(0, k).trim()] = h.slice(k + 1).trim(); });
      var res, redirects = 0;
      while (true) {
        res = netRequest(ctx, { url: url, method: o.spider ? 'HEAD' : 'GET', headers: headers, timeoutMs: timeoutMs });
        emitConnect(ctx, url.host, url.port, res && res.ip);
        var wait = res.ok ? (res.ms || 1) : res.error === 'timeout' ? timeoutMs : (res.ms || 1);
        if (!(await ctx.sleep(wait))) return 130;
        var loc = res.ok ? headerValue(res.headers, 'location') : null;
        if (res.ok && res.status >= 300 && res.status < 400 && loc && redirects < 20) { url = parseUrl(resolveRelative(url, loc)); redirects++; continue; }
        break;
      }
      if (!res.ok) {
        if (bb) {
          if (res.error === 'resolve') ctx.err("wget: bad address '" + url.host + "'");
          else {
            if (!o.q) ctx.err('Connecting to ' + url.host + (url.explicitPort ? ':' + url.port : '') + ' (' + (res.ip || url.host) + ':' + url.port + ')');
            ctx.err(res.error === 'timeout' ? 'wget: download timed out' : res.error === 'reset' ? 'wget: error getting response: Connection reset by peer' : "wget: can't connect to remote host (" + (res.ip || url.host) + '): Connection refused');
          }
          code = 1;
        } else {
          var stamp = strftime('%Y-%m-%d %H:%M:%S', now(ctx));
          if (res.error === 'resolve') { if (!o.q) ctx.err('--' + stamp + '--  ' + url.href); if (!o.q) ctx.err('Resolving ' + url.host + ' (' + url.host + ')... failed: Name or service not known.'); ctx.err('wget: unable to resolve host address ‘' + url.host + '’'); code = 4; }
          else if (!o.q) {
            ctx.err('--' + stamp + '--  ' + url.href);
            ctx.err('Connecting to ' + url.host + (/^\d/.test(url.host) ? '' : ' (' + url.host + ')') + '|' + (res.ip || url.host) + '|:' + url.port + '... failed: ' + (res.error === 'timeout' ? 'Connection timed out' : 'Connection refused') + '.');
            if (res.error === 'timeout') ctx.err('Giving up.\n');
            code = 4;
          } else code = 4;
        }
        continue;
      }
      var text = res.body == null ? '' : String(res.body);
      if (bb) {
        if (res.status >= 400) {
          if (!o.q) ctx.err('Connecting to ' + url.host + (url.explicitPort ? ':' + url.port : '') + ' (' + (res.ip || url.host) + ':' + url.port + ')');
          ctx.err('wget: server returned error: HTTP/1.1 ' + res.status + ' ' + (STATUS_TEXT[res.status] || ''));
          code = 1;
          continue;
        }
        code = wgetBusybox(ctx, o, url, res, text) || code;
      } else code = wgetGnu(ctx, o, url, res, text) || code;
    }
    return code;
  }, { summary: 'Download a URL (wget -qO- http://web)', usage: 'wget [OPTION]... [URL]...', ownHelp: true });

  reg('nc', async function (ctx) {
    var args = ctx.args.slice(), o = {}, rest = [], bb = isBB(ctx);
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-w') { o.w = args[++i]; continue; }
      if (/^-w\d/.test(a)) { o.w = a.slice(2); continue; }
      if (a === '-p') { o.p = args[++i]; continue; }
      if (/^-[a-zA-Z]+$/.test(a)) { for (var k = 1; k < a.length; k++) o[a[k]] = true; continue; }
      rest.push(a);
    }
    if (o.l) { if (!ctx.world.realtime) return 0; await ctx.waitForInterrupt(); return 130; }
    if (rest.length < 2 && !(rest.length === 1 && o.p)) {
      if (bb) { ctx.err('BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: nc [OPTIONS] HOST PORT  - connect\nnc [OPTIONS] -l -p PORT [HOST] [PORT]  - listen'); return 1; }
      ctx.err('usage: nc [-46CDdFhklNnrStUuvZz] [-I length] [-i interval] [-M ttl]\n\t  [-m minttl] [-O length] [-P proxy_username] [-p source_port]\n\t  [-q seconds] [-s sourceaddr] [-T keyword] [-V rtable] [-W recvlimit]\n\t  [-w timeout] [-X proxy_protocol] [-x proxy_address[:port]]\n\t  [destination] [port]');
      return 1;
    }
    var host = rest[0], ports = String(rest[1] || o.p).split('-'), code = 0;
    var timeoutMs = o.w ? parseFloat(o.w) * 1000 : DEFAULT_TIMEOUT_MS, net = ctx.cluster && ctx.cluster.network;
    for (var port = +ports[0]; port <= +(ports[1] || ports[0]); port++) {
      var res;
      if (!net || typeof net.connect !== 'function') res = { ok: false, error: 'resolve', ms: 1 };
      else {
        var ip = hostsLookup(ctx, host);
        try { res = net.connect({ source: ctx.source, host: ip || host, port: port, protocol: o.u ? 'udp' : 'tcp', timeoutMs: timeoutMs }); }
        catch (e) { res = { ok: false, error: 'refused', message: e.message, ms: 0 }; }
      }
      emitConnect(ctx, host, port, res && res.ip);
      if (!(await ctx.sleep(res.ok ? (res.ms || 1) : res.error === 'timeout' ? timeoutMs : (res.ms || 1)))) return 130;
      var addr = res.ip || host;
      if (res.ok) {
        if (o.v) ctx.err(bb ? host + ' (' + addr + ':' + port + ') open' : 'Connection to ' + host + ' (' + addr + ') ' + port + ' port [' + (o.u ? 'udp' : 'tcp') + '/' + (PORT_NAMES[port] || '*') + '] succeeded!');
        if (!o.z) {
          if (ctx.stdin != null) { if (/^PING\r?\n?$/i.test(ctx.stdin.trim()) && port === 6379) ctx.out('+PONG'); }
          else if (ctx.world.realtime) { await ctx.waitForInterrupt(); return 130; }
        }
        continue;
      }
      code = 1;
      if (res.error === 'resolve') { ctx.err(bb ? "nc: bad address '" + host + "'" : 'nc: getaddrinfo for host "' + host + '" port ' + port + ': ' + (/\./.test(host) ? 'Name or service not known' : 'Temporary failure in name resolution')); break; }
      var why = res.error === 'timeout' ? (bb ? 'Operation timed out' : 'Operation now in progress') : 'Connection refused';
      if (bb) { if (o.v || !o.z || true) ctx.err('nc: ' + host + ' (' + addr + ':' + port + '): ' + why); }
      else if (o.v || !o.z) ctx.err('nc: connect to ' + host + ' (' + addr + ') port ' + port + ' (' + (o.u ? 'udp' : 'tcp') + ') ' + (res.error === 'timeout' ? 'timed out: ' : 'failed: ') + why);
    }
    return code;
  }, { summary: 'Test a TCP connection (nc -zv db 6379)', usage: 'nc [-zv] [-w SEC] HOST PORT', ownHelp: true });

  function dnsResolve(ctx, name) {
    var net = ctx.cluster && ctx.cluster.network;
    if (!net || typeof net.resolve !== 'function') return { ok: false };
    try { return net.resolve(name, ctx.source) || { ok: false }; } catch (e) { return { ok: false }; }
  }
  function podNamespace(ctx) { return (ctx.source && ctx.source.namespace) || 'default'; }
  function fqdnOf(ctx, name, res) {
    var t = res && res.target, ns = podNamespace(ctx);
    if (t && typeof t === 'object') {
      var meta = t.metadata || t, kind = t.kind || (res.kind);
      if (/service/i.test(kind || '') && meta.name) return meta.name + '.' + (meta.namespace || ns) + '.svc.cluster.local';
      if (t.fqdn) return t.fqdn;
    }
    if (res && res.fqdn) return res.fqdn;
    var n = String(name).replace(/\.$/, '');
    if (/\.cluster\.local$/.test(n)) return n;
    if (/\.svc$/.test(n)) return n + '.cluster.local';
    var dots = (n.match(/\./g) || []).length;
    if (dots === 0) return n + '.' + ns + '.svc.cluster.local';
    if (dots === 1) return n + '.svc.cluster.local';
    if (dots === 2 && !/^\d/.test(n)) return n + '.svc.cluster.local';
    return n;
  }
  function addressesOf(res) {
    if (!res || !res.ok) return [];
    if (Array.isArray(res.ips) && res.ips.length) return res.ips;
    return res.ip ? [res.ip] : [];
  }
  reg('nslookup', async function (ctx) {
    var args = ctx.args.filter(function (a) { return a[0] !== '-'; }), name = args[0], bb = isBB(ctx) && !ctx.view;
    if (!name) { ctx.err('Usage: nslookup [-type=QUERY_TYPE] [-debug] HOST [DNS_SERVER]'); return 1; }
    var host = ctx.shell.frame.kind === 'host', busy = isBB(ctx) && !(ctx.shell.frame.tools && ctx.shell.frame.tools.has('dig'));
    var server = host ? '127.0.0.53' : '10.96.0.10';
    if (!(await ctx.sleep(3))) return 130;
    if (busy) { ctx.out('Server:\t\t' + server); ctx.out('Address:\t' + server + ':53'); }
    else { ctx.out('Server:\t\t' + server); ctx.out('Address:\t' + server + '#53'); }
    ctx.out('');
    var res = host && !/^localhost$/.test(name) ? { ok: false } : dnsResolve(ctx, name);
    if (name === 'localhost') res = { ok: true, ip: '127.0.0.1', fqdn: 'localhost' };
    var addrs = addressesOf(res);
    if (!addrs.length) {
      if (host) ctx.out("** server can't find " + name + ': NXDOMAIN');
      else if (busy) {
        var ns = podNamespace(ctx), tries = /\./.test(name) && /\.$/.test(name) ? [name] : [name + '.' + ns + '.svc.cluster.local', name + '.svc.cluster.local', name + '.cluster.local'];
        tries.forEach(function (t, i) { if (i) ctx.out(''); ctx.out("** server can't find " + t + ': NXDOMAIN'); });
      } else ctx.out("** server can't find " + name + ': NXDOMAIN');
      ctx.out('');
      return 1;
    }
    var fq = name === 'localhost' ? 'localhost' : fqdnOf(ctx, name, res);
    if (!busy && host) ctx.out('Non-authoritative answer:');
    addrs.forEach(function (ip) { ctx.out('Name:\t' + fq); ctx.out('Address: ' + ip); });
    ctx.out('');
    return 0;
  }, { summary: 'Look up a DNS name (nslookup web)', usage: 'nslookup HOST [SERVER]', ownHelp: true });
  reg('dig', async function (ctx) {
    var args = ctx.args.slice(), short = false, name = null, server = ctx.shell.frame.kind === 'host' ? '127.0.0.53' : '10.96.0.10', search = false, qtype = 'A';
    args.forEach(function (a) {
      if (a === '+short') short = true;
      else if (a === '+search') search = true;
      else if (a[0] === '@') server = a.slice(1);
      else if (a[0] === '+' || a[0] === '-') { /* other options accepted */ }
      else if (/^(A|AAAA|SRV|TXT|MX|NS|CNAME|PTR|ANY)$/i.test(a) && name) qtype = a.toUpperCase();
      else if (!name) name = a;
    });
    if (!name) name = '.';
    if (!(await ctx.sleep(2))) return 130;
    var fq = /\.$/.test(name) ? name.slice(0, -1) : name;
    var res = ctx.shell.frame.kind === 'host' ? { ok: false } : (search || /\.cluster\.local$/.test(fq) ? dnsResolve(ctx, fq) : { ok: false });
    var addrs = qtype === 'A' ? addressesOf(res) : [];
    var answerName = (search ? fqdnOf(ctx, fq, res) : fq) + '.';
    if (short) { addrs.forEach(function (ip) { ctx.out(ip); }); return 0; }
    var id = 1000 + ctx.world.random(60000);
    ctx.out('');
    ctx.out('; <<>> DiG 9.18.39-0ubuntu0.24.04.1-Ubuntu <<>> ' + ctx.args.join(' '));
    ctx.out(';; global options: +cmd');
    ctx.out(';; Got answer:');
    ctx.out(';; ->>HEADER<<- opcode: QUERY, status: ' + (addrs.length ? 'NOERROR' : 'NXDOMAIN') + ', id: ' + id);
    ctx.out(';; flags: qr aa rd; QUERY: 1, ANSWER: ' + addrs.length + ', AUTHORITY: ' + (addrs.length ? 0 : 1) + ', ADDITIONAL: 1');
    ctx.out(';; WARNING: recursion requested but not available');
    ctx.out('');
    ctx.out(';; OPT PSEUDOSECTION:');
    ctx.out('; EDNS: version: 0, flags:; udp: 1232');
    ctx.out(';; QUESTION SECTION:');
    ctx.out(';' + (search ? answerName : fq + '.') + '\t\tIN\t' + qtype);
    ctx.out('');
    if (addrs.length) {
      ctx.out(';; ANSWER SECTION:');
      addrs.forEach(function (ip) { ctx.out(answerName + '\t30\tIN\t' + qtype + '\t' + ip); });
    } else {
      ctx.out(';; AUTHORITY SECTION:');
      ctx.out('cluster.local.\t\t30\tIN\tSOA\tns.dns.cluster.local. hostmaster.cluster.local. 1763888400 7200 1800 86400 30');
    }
    ctx.out('');
    ctx.out(';; Query time: 0 msec');
    ctx.out(';; SERVER: ' + server + '#53(' + server + ') (UDP)');
    ctx.out(';; WHEN: ' + strftime('%a %b %d %H:%M:%S UTC %Y', now(ctx)));
    ctx.out(';; MSG SIZE  rcvd: ' + (addrs.length ? 106 + 16 * addrs.length : 150));
    ctx.out('');
    return 0;
  }, { summary: 'Query DNS in detail (dig +short web.default.svc.cluster.local)', usage: 'dig [@server] name [type] [+short]', ownHelp: true });
  reg('ping', async function (ctx) {
    var args = ctx.args.slice(), count = null, host = null, bb = isBB(ctx), timeoutS = null;
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-c') count = +args[++i];
      else if (/^-c\d+$/.test(args[i])) count = +args[i].slice(2);
      else if (args[i] === '-W' || args[i] === '-w') timeoutS = +args[++i];
      else if (args[i][0] !== '-') host = args[i];
    }
    if (!host) { ctx.err(bb ? 'BusyBox v1.37.0 (2025-01-17 18:12:01 UTC) multi-call binary.\n\nUsage: ping [OPTIONS] HOST' : 'ping: usage error: Destination address required'); return bb ? 1 : 2; }
    var res = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? { ok: true, ip: host } : host === 'localhost' ? { ok: true, ip: '127.0.0.1' } : dnsResolve(ctx, hostsLookup(ctx, host) || host);
    if (hostsLookup(ctx, host)) res = { ok: true, ip: hostsLookup(ctx, host) };
    if (!res.ok || !res.ip) { ctx.err(bb ? 'ping: bad address \'' + host + "'" : 'ping: ' + host + ': ' + (/\./.test(host) ? 'Name or service not known' : 'Temporary failure in name resolution')); return bb ? 1 : 2; }
    var ip = res.ip, onHost = ctx.shell.frame.kind === 'host';
    var replies = /^127\./.test(ip) || /^192\.168\.49\./.test(ip) || (!onHost && /^10\.244\./.test(ip));
    if (/^10\.(9[6-9]|1[01]\d)\./.test(ip)) replies = false;
    if (!ctx.world.realtime && count == null) count = 4;
    ctx.out(bb ? 'PING ' + host + ' (' + ip + '): 56 data bytes' : 'PING ' + host + ' (' + ip + ') 56(84) bytes of data.');
    var sent = 0, got = 0, times = [];
    while (count == null || sent < count) {
      if (sent && !(await ctx.sleep(1000))) break;
      if (ctx.interrupted) break;
      sent++;
      if (replies) {
        var t = (0.04 + ((sent * 37) % 50) / 1000);
        times.push(t);
        got++;
        ctx.out(bb ? '64 bytes from ' + ip + ': seq=' + (sent - 1) + ' ttl=64 time=' + t.toFixed(3) + ' ms' : '64 bytes from ' + (host === ip ? ip : host + ' (' + ip + ')') + ': icmp_seq=' + sent + ' ttl=64 time=' + t.toFixed(3) + ' ms');
      }
      if (timeoutS && sent >= timeoutS) break;
    }
    var loss = sent ? Math.round((sent - got) * 100 / sent) : 0;
    ctx.out('');
    ctx.out('--- ' + host + ' ping statistics ---');
    if (bb) ctx.out(sent + ' packets transmitted, ' + got + ' packets received, ' + loss + '% packet loss');
    else ctx.out(sent + ' packets transmitted, ' + got + ' received, ' + loss + '% packet loss, time ' + Math.max(0, sent - 1) * 1001 + 'ms');
    if (got) {
      var mn = Math.min.apply(null, times), mx = Math.max.apply(null, times), avg = times.reduce(function (a, b) { return a + b; }, 0) / times.length;
      ctx.out(bb ? 'round-trip min/avg/max = ' + mn.toFixed(3) + '/' + avg.toFixed(3) + '/' + mx.toFixed(3) + ' ms' : 'rtt min/avg/max/mdev = ' + mn.toFixed(3) + '/' + avg.toFixed(3) + '/' + mx.toFixed(3) + '/0.012 ms');
    }
    return got ? 0 : 1;
  }, { summary: 'Send ICMP echo requests', usage: 'ping [-c COUNT] HOST', ownHelp: true });

  /* ------------------------------------------------------------------ package managers */

  var APT_PKGS = {
    curl: { cmds: ['curl'], ver: '7.88.1-10+deb12u14', kb: 316, deps: ['libbrotli1', 'libcurl4', 'libldap-2.5-0', 'libnghttp2-14', 'libpsl5', 'librtmp1', 'libssh2-1'] },
    wget: { cmds: ['wget'], ver: '1.21.3-1+b2', kb: 984, deps: ['libpsl5', 'publicsuffix'] },
    procps: { cmds: ['ps', 'top', 'free', 'pgrep', 'pkill', 'uptime', 'watch'], ver: '2:4.0.2-3', kb: 709, deps: ['libproc2-0'] },
    'iputils-ping': { cmds: ['ping'], ver: '3:20221126-1+deb12u1', kb: 47, deps: ['libcap2-bin'] },
    dnsutils: { cmds: ['nslookup', 'dig'], ver: '1:9.18.41-1~deb12u1', kb: 1650, deps: ['bind9-dnsutils', 'bind9-libs', 'libuv1'] },
    'bind9-dnsutils': { cmds: ['nslookup', 'dig'], ver: '1:9.18.41-1~deb12u1', kb: 1650, deps: ['bind9-libs', 'libuv1'] },
    'netcat-openbsd': { cmds: ['nc'], ver: '1.219-1', kb: 41, deps: ['libbsd0'] },
    'netcat-traditional': { cmds: ['nc'], ver: '1.10-47', kb: 66, deps: [] },
    'net-tools': { cmds: ['netstat', 'ifconfig'], ver: '2.10-0.1', kb: 243, deps: [] },
    iproute2: { cmds: ['ip'], ver: '6.1.0-3', kb: 1045, deps: ['libbpf1', 'libelf1', 'libmnl0', 'libxtables12'] },
    vim: { cmds: ['vim', 'vi'], ver: '2:9.0.1378-2+deb12u2', kb: 1567, deps: ['vim-common', 'vim-runtime', 'libgpm2', 'libsodium23'] },
    'vim-tiny': { cmds: ['vi'], ver: '2:9.0.1378-2+deb12u2', kb: 713, deps: ['vim-common'] },
    nano: { cmds: ['nano'], ver: '7.2-1+deb12u1', kb: 690, deps: ['libgpm2', 'libncursesw6'] },
    less: { cmds: ['less'], ver: '590-2.1~deb12u2', kb: 132, deps: [] },
    jq: { cmds: ['jq'], ver: '1.6-2.1', kb: 63, deps: ['libjq1', 'libonig5'] },
    'redis-tools': { cmds: ['redis-cli'], ver: '5:7.0.15-1~deb12u4', kb: 988, deps: ['libjemalloc2', 'liblzf1'] },
    git: { cmds: ['git'], ver: '1:2.39.5-0+deb12u2', kb: 7264, deps: ['git-man', 'liberror-perl', 'patch', 'perl'] },
    'ca-certificates': { cmds: [], ver: '20230311+deb12u1', kb: 153, deps: ['openssl'] },
    tcpdump: { cmds: ['tcpdump'], ver: '4.99.3-1', kb: 487, deps: ['libpcap0.8'] },
  };
  var APK_PKGS = {
    curl: { cmds: ['curl'], ver: '8.14.1-r2', deps: ['brotli-libs-1.1.0-r2', 'c-ares-1.34.5-r0', 'libunistring-1.3-r0', 'libidn2-2.3.7-r0', 'nghttp2-libs-1.65.0-r0', 'libpsl-0.21.5-r3', 'zstd-libs-1.5.7-r0', 'libcurl-8.14.1-r2'] },
    bash: { cmds: ['bash'], ver: '5.2.37-r0', deps: ['readline-8.2.13-r1'] },
    'bind-tools': { cmds: ['nslookup', 'dig'], ver: '9.20.15-r0', deps: ['fstrm-0.6.1-r4', 'krb5-conf-1.0-r2', 'libuv-1.51.0-r0', 'bind-libs-9.20.15-r0'] },
    jq: { cmds: ['jq'], ver: '1.8.1-r0', deps: ['oniguruma-6.9.10-r0'] },
    vim: { cmds: ['vim'], ver: '9.1.1566-r0', deps: ['xxd-9.1.1566-r0', 'vim-common-9.1.1566-r0'] },
    nano: { cmds: ['nano'], ver: '8.4-r0', deps: ['libncursesw-6.5_p20250503-r0'] },
    redis: { cmds: ['redis-cli', 'redis-server'], ver: '8.0.3-r0', deps: [] },
    'procps-ng': { cmds: ['ps', 'top', 'free', 'pgrep', 'pkill'], ver: '4.0.4-r3', deps: ['libproc2-4.0.4-r3'] },
    'netcat-openbsd': { cmds: ['nc'], ver: '1.229.1-r0', deps: ['libbsd-0.12.2-r0'] },
    iputils: { cmds: ['ping'], ver: '20240905-r0', deps: [] },
    git: { cmds: ['git'], ver: '2.49.1-r0', deps: ['pcre2-10.46-r0'] },
    'ca-certificates': { cmds: [], ver: '20250619-r0', deps: [] },
    tcpdump: { cmds: ['tcpdump'], ver: '4.99.5-r1', deps: ['libpcap-1.10.5-r1'] },
  };
  var HOST_INSTALLED = { curl: '8.5.0-2ubuntu10.6', wget: '1.21.4-1ubuntu4.1', jq: '1.7.1-3build1', tree: '2.1.1-2ubuntu3', git: '1:2.43.0-1ubuntu7.3',
    'docker.io': '27.5.1-0ubuntu3~24.04.2', nano: '7.2-2ubuntu0.1', vim: '2:9.1.0016-1ubuntu7.9', 'netcat-openbsd': '1.226-1ubuntu2', 'dnsutils': '1:9.18.39-0ubuntu0.24.04.1', 'iputils-ping': '3:20240117-1ubuntu0.1' };
  function pkgEvent(ctx, command, pkgs) {
    if (ctx.inContainer && KS.session && KS.session.emitRuntime) KS.session.emitRuntime(ctx.world, ctx.shell.frame, { type: 'pkg', command: command, packages: pkgs });
  }
  function installCommands(ctx, cmds) {
    var f = ctx.shell.frame;
    cmds.forEach(function (c) {
      var dir = c === 'bash' ? '/bin' : '/usr/bin';
      ctx.fs.writeFile(dir + '/' + c, SH.BINARY_MARK + ':' + c + '\n', { binary: c });
      ctx.fs.chmod(dir + '/' + c, 0o755);
      if (f.tools) f.tools.add(c);
    });
  }
  var DEB_LISTS = '/var/lib/apt/lists/deb.debian.org_debian_dists_bookworm_InRelease';
  async function aptCmd(ctx) {
    var name = ctx.argv[0], args = ctx.args.filter(function (a) { return a[0] !== '-'; }), yes = ctx.args.some(function (a) { return /^-[a-z]*y|^--yes$|^--assume-yes$/.test(a); });
    var sub = args[0], pkgs = args.slice(1), host = ctx.shell.frame.kind === 'host';
    var ubuntu = host || (KS.session && ctx.view && KS.session.osFamily(ctx.view) === 'ubuntu');
    if (!sub) { ctx.out(name === 'apt' ? 'apt 2.7.14 (amd64)\nUsage: apt [options] command' : 'apt 2.7.14 (amd64)\nUsage: apt-get [options] command'); return 1; }
    if (name === 'apt' && !ctx.isTTY) { ctx.err(''); ctx.err('WARNING: apt does not have a stable CLI interface. Use with caution in scripts.'); ctx.err(''); }
    var readOnly = ctx.inContainer && KS.session.readOnlyRoot(ctx.view);
    if (sub === 'list' || sub === 'search' || sub === 'show' || sub === 'policy') { ctx.out('Listing... Done'); return 0; }
    if (ctx.user.uid !== 0 || readOnly) {
      var why = readOnly ? '(30: Read-only file system)' : '(13: Permission denied)';
      if (sub === 'update') { ctx.out('Reading package lists... Done'); ctx.err('E: Could not open lock file /var/lib/apt/lists/lock - open ' + why); ctx.err('E: Unable to lock directory /var/lib/apt/lists/'); }
      else { ctx.err('E: Could not open lock file /var/lib/dpkg/lock-frontend - open ' + why); ctx.err('E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?'); }
      return 100;
    }
    pkgEvent(ctx, ctx.argv.join(' '), pkgs);
    var repo = ubuntu ? 'http://archive.ubuntu.com/ubuntu noble' : 'http://deb.debian.org/debian bookworm';
    var sec = ubuntu ? 'http://security.ubuntu.com/ubuntu noble-security' : 'http://deb.debian.org/debian-security bookworm-security';
    if (sub === 'update') {
      if (!(await ctx.sleep(1200))) return 130;
      if (host) { ['Hit:1 ' + repo + ' InRelease', 'Hit:2 ' + repo + '-updates InRelease', 'Hit:3 ' + repo + '-backports InRelease', 'Hit:4 ' + sec + ' InRelease'].forEach(function (l) { ctx.out(l); }); }
      else {
        ctx.out('Get:1 ' + repo + ' InRelease [151 kB]');
        ctx.out('Get:2 ' + repo + '-updates InRelease [55.4 kB]');
        ctx.out('Get:3 ' + sec + ' InRelease [48.0 kB]');
        ctx.out('Get:4 ' + repo + '/main amd64 Packages [8792 kB]');
        ctx.out('Get:5 ' + repo + '-updates/main amd64 Packages [6924 B]');
        ctx.out('Get:6 ' + sec + '/main amd64 Packages [283 kB]');
        ctx.out('Fetched 9336 kB in 1s (7036 kB/s)');
        ctx.fs.makeDir('/var/lib/apt/lists', { parents: true });
        ctx.fs.writeFile(DEB_LISTS, 'Origin: Debian\n');
      }
      ctx.out('Reading package lists...' + (ctx.isTTY ? ' Done' : ''));
      ctx.out('Building dependency tree...' + (ctx.isTTY ? ' Done' : ''));
      ctx.out('Reading state information...' + (ctx.isTTY ? ' Done' : ''));
      ctx.out('All packages are up to date.');
      return 0;
    }
    if (sub === 'install' || sub === 'reinstall') {
      if (!pkgs.length) { ctx.out('Reading package lists... Done'); ctx.out('Building dependency tree... Done'); ctx.out('Reading state information... Done'); ctx.out('0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.'); return 0; }
      ctx.out('Reading package lists...' + (ctx.isTTY ? ' Done' : ''));
      ctx.out('Building dependency tree...' + (ctx.isTTY ? ' Done' : ''));
      ctx.out('Reading state information...' + (ctx.isTTY ? ' Done' : ''));
      if (host) {
        var code = 0;
        pkgs.forEach(function (p) {
          if (HOST_INSTALLED[p]) ctx.out(p + ' is already the newest version (' + HOST_INSTALLED[p] + ').');
          else { ctx.err('E: Unable to locate package ' + p); code = 100; }
        });
        if (!code) ctx.out('0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.');
        return code;
      }
      var listsReady = !!ctx.fs.stat(DEB_LISTS);
      var unknown = pkgs.filter(function (p) { return !APT_PKGS[p] || !listsReady; });
      if (unknown.length) { ctx.err('E: Unable to locate package ' + unknown[0]); return 100; }
      var deps = [];
      pkgs.forEach(function (p) { APT_PKGS[p].deps.forEach(function (d) { if (deps.indexOf(d) < 0 && pkgs.indexOf(d) < 0) deps.push(d); }); });
      var all = deps.concat(pkgs).sort(), kb = pkgs.reduce(function (s, p) { return s + APT_PKGS[p].kb; }, 0) + deps.length * 180;
      if (deps.length) { ctx.out('The following additional packages will be installed:'); ctx.out('  ' + deps.join(' ')); }
      ctx.out('The following NEW packages will be installed:');
      ctx.out('  ' + all.join(' '));
      ctx.out('0 upgraded, ' + all.length + ' newly installed, 0 to remove and 0 not upgraded.');
      ctx.out('Need to get ' + (kb / 1000).toFixed(1).replace(/\.0$/, '') + (kb >= 1000 ? ' MB' : ' kB') + ' of archives.');
      ctx.out('After this operation, ' + (kb * 3.1 / 1000).toFixed(1) + ' MB of additional disk space will be used.');
      if (!yes) {
        var ans = await ctx.read('Do you want to continue? [Y/n] ');
        if (/^n/i.test(ans.trim())) { ctx.out('Abort.'); return 1; }
      }
      if (!(await ctx.sleep(1500))) return 130;
      all.forEach(function (p, i) { var v = APT_PKGS[p] ? APT_PKGS[p].ver : '1.0-1'; ctx.out('Get:' + (i + 1) + ' ' + repo + '/main amd64 ' + p + ' amd64 ' + v + ' [' + (APT_PKGS[p] ? APT_PKGS[p].kb : 180) + ' kB]'); });
      ctx.out('Fetched ' + (kb / 1000).toFixed(1) + ' MB in 0s (' + (kb * 6).toFixed(0) + ' kB/s)');
      ctx.out('debconf: delaying package configuration, since apt-utils is not installed');
      all.forEach(function (p, i) {
        var v = APT_PKGS[p] ? APT_PKGS[p].ver : '1.0-1';
        ctx.out('Selecting previously unselected package ' + p + ':amd64.');
        if (!i) ctx.out('(Reading database ... 7584 files and directories currently installed.)');
        ctx.out('Preparing to unpack .../' + p + '_' + v.replace(/^\d+:/, '') + '_amd64.deb ...');
        ctx.out('Unpacking ' + p + ':amd64 (' + v + ') ...');
      });
      all.forEach(function (p) { ctx.out('Setting up ' + p + ':amd64 (' + (APT_PKGS[p] ? APT_PKGS[p].ver : '1.0-1') + ') ...'); });
      ctx.out('Processing triggers for libc-bin (2.36-9+deb12u13) ...');
      installCommands(ctx, [].concat.apply([], pkgs.map(function (p) { return APT_PKGS[p].cmds; })));
      return 0;
    }
    if (sub === 'remove' || sub === 'purge' || sub === 'upgrade' || sub === 'autoremove' || sub === 'full-upgrade' || sub === 'clean') {
      ctx.out('Reading package lists... Done');
      ctx.out('Building dependency tree... Done');
      ctx.out('Reading state information... Done');
      ctx.out('0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.');
      return 0;
    }
    ctx.err('E: Invalid operation ' + sub);
    return 100;
  }
  reg('apt', aptCmd, { summary: 'Install packages (Debian/Ubuntu)', ownHelp: true });
  reg('apt-get', aptCmd, { summary: 'Install packages (Debian/Ubuntu)', ownHelp: true, hidden: true });
  var APK_REPO = 'https://dl-cdn.alpinelinux.org/alpine/v3.22';
  reg('apk', async function (ctx) {
    var args = ctx.args.filter(function (a) { return a[0] !== '-'; }), sub = args[0], pkgs = args.slice(1);
    if (!sub) { ctx.out('apk-tools 2.14.9, compiled for x86_64.'); ctx.out(''); ctx.out('usage: apk [<OPTIONS>...] COMMAND [<ARGUMENTS>...]'); return 1; }
    var readOnly = KS.session.readOnlyRoot(ctx.view);
    if ((ctx.user.uid !== 0 || readOnly) && sub !== 'info' && sub !== 'search' && sub !== 'list') {
      ctx.err('ERROR: Unable to lock database: ' + (readOnly ? 'Read-only file system' : 'Permission denied'));
      ctx.err('ERROR: Failed to open apk database: ' + (readOnly ? 'Read-only file system' : 'Permission denied'));
      return 99;
    }
    pkgEvent(ctx, ctx.argv.join(' '), pkgs);
    var fetch = function () { ctx.out('fetch ' + APK_REPO + '/main/x86_64/APKINDEX.tar.gz'); ctx.out('fetch ' + APK_REPO + '/community/x86_64/APKINDEX.tar.gz'); };
    if (sub === 'update') {
      if (!(await ctx.sleep(900))) return 130;
      fetch();
      ctx.out('v3.22.2-91-g0a2c5c1b2e4 [' + APK_REPO + '/main]');
      ctx.out('v3.22.2-92-g51d1e6e0f4a [' + APK_REPO + '/community]');
      ctx.out('OK: 26326 distinct packages available');
      return 0;
    }
    if (sub === 'add') {
      if (!pkgs.length) { ctx.out('OK: 8 MiB in 16 packages'); return 0; }
      if (!(await ctx.sleep(1200))) return 130;
      fetch();
      var missing = pkgs.filter(function (p) { return !APK_PKGS[p]; });
      if (missing.length) {
        missing.forEach(function (p) { ctx.err('ERROR: unable to select packages:'); ctx.err('  ' + p + ' (no such package):'); ctx.err('    required by: world[' + p + ']'); });
        return 1;
      }
      var list = [];
      pkgs.forEach(function (p) { APK_PKGS[p].deps.forEach(function (d) { if (list.indexOf(d) < 0) list.push(d); }); list.push(p + '-' + APK_PKGS[p].ver); });
      list.forEach(function (p, i) { var m = /^(.*)-(\d[^-]*-r\d+)$/.exec(p); ctx.out('(' + (i + 1) + '/' + list.length + ') Installing ' + (m ? m[1] + ' (' + m[2] + ')' : p)); });
      ctx.out('Executing busybox-1.37.0-r19.trigger');
      ctx.out('OK: ' + (12 + list.length) + ' MiB in ' + (16 + list.length) + ' packages');
      installCommands(ctx, [].concat.apply([], pkgs.map(function (p) { return APK_PKGS[p].cmds; })));
      return 0;
    }
    if (sub === 'del') { ctx.out('OK: 8 MiB in 16 packages'); return 0; }
    if (sub === 'info' || sub === 'list') { ['musl', 'busybox', 'busybox-binsh', 'alpine-baselayout', 'alpine-keys', 'ca-certificates-bundle', 'libcrypto3', 'libssl3', 'ssl_client', 'zlib', 'apk-tools', 'scanelf', 'musl-utils'].forEach(function (p) { ctx.out(p); }); return 0; }
    ctx.err("apk: unknown command '" + sub + "'");
    return 1;
  }, { summary: 'Install packages (Alpine)', containerOnly: true, ownHelp: true });

  /* ------------------------------------------------------------------ redis-cli */

  function redisTarget(ctx, host, port) {
    var local = !host || host === '127.0.0.1' || host === 'localhost';
    if (local) {
      var ref = ctx.view && KS.session ? KS.session.imageRef(ctx.view) : '';
      if (!/redis/.test(ref)) return { error: 'refused', label: (host || '127.0.0.1') + ':' + port };
      return { view: ctx.view, label: '127.0.0.1:' + port };
    }
    var net = ctx.cluster && ctx.cluster.network, label = host + ':' + port;
    if (net && typeof net.connect === 'function') {
      var c;
      try { c = net.connect({ source: ctx.source, host: host, port: port, protocol: 'tcp', timeoutMs: 5000 }); } catch (e) { c = { ok: false, error: 'refused' }; }
      emitConnect(ctx, host, port, c && c.ip);
      if (!c || !c.ok) return { error: c && c.error || 'refused', label: label, ms: c && c.ms };
      var r = dnsResolve(ctx, host), t = r && r.target, pod = null, ns = podNamespace(ctx);
      if (t && (t.kind === 'Pod' || (t.metadata && t.spec && t.spec.containers))) pod = { ns: (t.metadata || {}).namespace || ns, name: (t.metadata || {}).name };
      else if (t && t.spec && t.spec.selector && ctx.cluster.all) {
        var sel = Object.keys(t.spec.selector).map(function (k) { return k + '=' + t.spec.selector[k]; }).join(',');
        var pods = ctx.cluster.all('Pod', (t.metadata || {}).namespace || ns, sel) || [];
        if (pods[0]) pod = { ns: pods[0].metadata.namespace, name: pods[0].metadata.name };
      }
      if (pod && ctx.cluster.containerView) {
        var cv = ctx.cluster.containerView(pod.ns, pod.name);
        if (cv && cv.ok !== false && cv.view) return { view: cv.view, label: label, ip: c.ip };
      }
      return { key: c.ip || host, label: label, ip: c.ip };
    }
    return { error: 'resolve', label: label };
  }
  function redisStore(ctx, target) {
    var world = ctx.world;
    world.redisData = world.redisData || {};
    if (target.view) {
      var fs = new SH.RawFs(target.view.fs, {}), path = '/data/dump.rdb';
      return {
        load: function () { var r = fs.readFile(path); if (r.ok) { try { return JSON.parse(r.data); } catch (e) { return {}; } } return world.redisData[target.label] || {}; },
        save: function (db) { var w = fs.writeFile(path, JSON.stringify(db), {}); if (!w.ok) world.redisData[target.label] = db; },
      };
    }
    return { load: function () { return world.redisData[target.key] || {}; }, save: function (db) { world.redisData[target.key] = db; } };
  }
  function redisExec(argv, store, tty) {
    var cmd = String(argv[0] || '').toUpperCase(), a = argv.slice(1), db = store.load();
    function bulk(v) { return v == null ? (tty ? '(nil)' : '') : tty ? JSON.stringify(String(v)) : String(v); }
    function int(n) { return tty ? '(integer) ' + n : String(n); }
    function arr(list) { if (!list.length) return tty ? '(empty array)' : ''; return list.map(function (x, i) { return tty ? (i + 1) + ') ' + JSON.stringify(String(x)) : String(x); }).join('\n'); }
    function wrong() { return '(error) ERR wrong number of arguments for \'' + cmd.toLowerCase() + "' command"; }
    switch (cmd) {
      case 'PING': return a.length ? bulk(a[0]) : 'PONG';
      case 'ECHO': return a.length === 1 ? bulk(a[0]) : wrong();
      case 'SET': if (a.length < 2) return wrong(); db[a[0]] = a[1]; store.save(db); return 'OK';
      case 'GET': if (a.length !== 1) return wrong(); if (Array.isArray(db[a[0]])) return '(error) WRONGTYPE Operation against a key holding the wrong kind of value'; return bulk(db[a[0]]);
      case 'DEL': { var n = 0; a.forEach(function (k) { if (k in db) { delete db[k]; n++; } }); store.save(db); return int(n); }
      case 'EXISTS': return int(a.filter(function (k) { return k in db; }).length);
      case 'KEYS': { var re = SH.globRegex(a[0] || '*'); return arr(Object.keys(db).filter(function (k) { return re.test(k); }).sort()); }
      case 'INCR': case 'DECR': case 'INCRBY': case 'DECRBY': {
        var cur = db[a[0]] == null ? 0 : parseInt(db[a[0]], 10);
        if (isNaN(cur)) return '(error) ERR value is not an integer or out of range';
        var by = cmd === 'INCRBY' || cmd === 'DECRBY' ? parseInt(a[1], 10) : 1;
        cur += cmd[0] === 'D' ? -by : by;
        db[a[0]] = String(cur); store.save(db); return int(cur);
      }
      case 'APPEND': db[a[0]] = (db[a[0]] || '') + a[1]; store.save(db); return int(db[a[0]].length);
      case 'STRLEN': return int(String(db[a[0]] || '').length);
      case 'MSET': for (var i = 0; i + 1 < a.length; i += 2) db[a[i]] = a[i + 1]; store.save(db); return 'OK';
      case 'MGET': return arr(a.map(function (k) { return db[k] == null ? (tty ? '(nil)' : '') : db[k]; }));
      case 'DBSIZE': return int(Object.keys(db).length);
      case 'FLUSHALL': case 'FLUSHDB': store.save({}); return 'OK';
      case 'TTL': return int(a[0] in db ? -1 : -2);
      case 'EXPIRE': return int(a[0] in db ? 1 : 0);
      case 'TYPE': return a[0] in db ? (Array.isArray(db[a[0]]) ? 'list' : 'string') : 'none';
      case 'LPUSH': case 'RPUSH': { var l = Array.isArray(db[a[0]]) ? db[a[0]] : []; a.slice(1).forEach(function (v) { if (cmd === 'LPUSH') l.unshift(v); else l.push(v); }); db[a[0]] = l; store.save(db); return int(l.length); }
      case 'LRANGE': { var lst = Array.isArray(db[a[0]]) ? db[a[0]] : [], s = +a[1], e = +a[2]; if (e < 0) e = lst.length + e; return arr(lst.slice(s < 0 ? lst.length + s : s, e + 1)); }
      case 'LLEN': return int(Array.isArray(db[a[0]]) ? db[a[0]].length : 0);
      case 'SAVE': return 'OK';
      case 'BGSAVE': return 'Background saving started';
      case 'SELECT': return 'OK';
      case 'AUTH': return '(error) ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?';
      case 'INFO': return '# Server\nredis_version:7.4.6\nredis_mode:standalone\nos:Linux 6.8.0-87-generic x86_64\ntcp_port:6379\nuptime_in_seconds:842\n\n# Keyspace\n' + (Object.keys(db).length ? 'db0:keys=' + Object.keys(db).length + ',expires=0,avg_ttl=0' : '');
      case 'CONFIG': return a[0] && a[0].toUpperCase() === 'GET' ? arr([a[1], a[1] === 'save' ? '3600 1 300 100 60 10000' : a[1] === 'appendonly' ? 'no' : a[1] === 'dir' ? '/data' : '']) : 'OK';
    }
    var shown = a.slice(0, 3).map(function (x) { return "'" + x + "' "; }).join('');
    return "(error) ERR unknown command '" + argv[0] + "', with args beginning with: " + shown;
  }
  function redisArgs(line) {
    var out = [], cur = '', q = null, has = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (q) { if (c === '\\' && q === '"' && i + 1 < line.length) { cur += line[++i]; continue; } if (c === q) q = null; else cur += c; continue; }
      if (c === '"' || c === "'") { q = c; has = true; continue; }
      if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
      cur += c;
    }
    if (has || cur) out.push(cur);
    return out;
  }
  /* ------------------------------------------------------------------ nginx (image binary)
   * The nginx images define their own `nginx` binary (images.js nginxBins: -v, -V, -t, -T, -s).
   * Forward to it so `kubectl exec web -- nginx -t` or `nginx -s reload` behave like the real image;
   * the container's tool set only lists `nginx` for images that ship it. */
  reg('nginx', function (ctx) {
    var view = ctx.view;
    var r = view && typeof view.run === 'function' ? view.run(['nginx'].concat(ctx.args)) : null;
    if (!r) { ctx.err((ctx.shell && ctx.shell.frame && ctx.shell.frame.shell === 'bash' ? 'bash: ' : 'sh: ') + 'nginx: command not found'); return 127; }
    if (r.stdout) ctx.out(r.stdout.replace(/\n$/, ''));
    if (r.stderr) ctx.err(r.stderr.replace(/\n$/, ''));
    return r.code;
  }, { summary: 'Control nginx inside an nginx container (nginx -t, nginx -s reload)', containerOnly: true, ownHelp: true });

  reg('redis-cli', async function (ctx) {
    var args = ctx.args.slice(), host = null, port = 6379, cmd = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-h') host = args[++i];
      else if (a === '-p') port = +args[++i];
      else if (a === '-a' || a === '-n' || a === '--user' || a === '--pass') i++;
      else if (a === '--no-auth-warning' || a === '--raw' || a === '--no-raw') { /* accepted */ }
      else if (a === '--version' || a === '-v') { ctx.out('redis-cli 7.4.6'); return 0; }
      else { cmd = args.slice(i); break; }
    }
    var target = redisTarget(ctx, host, port);
    if (target.ms) await ctx.sleep(target.ms);
    if (target.error) {
      var why = target.error === 'resolve' ? 'Name or service not known' : target.error === 'timeout' ? 'Connection timed out' : 'Connection refused';
      if (cmd.length) { ctx.out('Could not connect to Redis at ' + target.label + ': ' + why); return 1; }
      ctx.out('Could not connect to Redis at ' + target.label + ': ' + why);
    }
    var store = target.error ? null : redisStore(ctx, target);
    if (cmd.length) {
      var res = redisExec(cmd, store, ctx.isTTY);
      if (res !== '') ctx.out(ctx.isTTY ? res : res.replace(/^\(error\) /, ''));
      else if (!ctx.isTTY) ctx.out('');
      return /^\(error\)/.test(res) ? 1 : 0;
    }
    var f = ctx.shell.frame.fork({ promptFn: target.error ? 'not connected> ' : target.label + '> ', colorPrompt: false });
    f.interactive = true;
    f.rawHandler = async function (line, ex) {
      var argv = redisArgs(line), out = function (t) { SH.emitTo(ex.fds[1], t); };
      if (!argv.length) return 0;
      var c = argv[0].toLowerCase();
      if (c === 'quit' || c === 'exit') { if (c === 'quit' && store) out('OK'); throw new SH.ExitSignal(0); }
      if (c === 'clear') { var io = ex.term.io; if (io && io.clear) io.clear(); return 0; }
      if (!store) { out('Could not connect to Redis at ' + target.label + ': Connection refused'); return 1; }
      out(redisExec(argv, store, true));
      return 0;
    };
    return ctx.shell.term.pushFrame(f);
  }, { summary: 'Talk to a Redis server (redis-cli ping)', containerOnly: true, ownHelp: true });
  reg('redis-server', function (ctx) {
    ctx.out('1:C 23 Nov 2026 09:00:00.000 # WARNING Memory overcommit must be enabled! Without it, a background save or replication may fail under low memory condition.');
    ctx.err('1:M 23 Nov 2026 09:00:00.001 # Warning: Could not create server TCP listening socket *:6379: bind: Address already in use');
    ctx.err('1:M 23 Nov 2026 09:00:00.001 # Failed listening on port 6379 (tcp), aborting.');
    return 1;
  }, { summary: 'Redis server', containerOnly: true, hidden: true });

  KS.builtins = { getopt: getopt, formatPrintf: formatPrintf, strftime: strftime, posixRegex: posixRegex, parseUrl: parseUrl, netRequest: netRequest,
    jq: { parse: jqParse, eval: jqEval, lines: jqLines }, awk: { parse: awkParse }, sed: { parse: parseSed, run: runSed }, modeString: modeString, humanSize: humanSize };
})();
