/*
 * Page behaviour: the theme (follows the system until the visitor picks one), the name's
 * one-time monospace-to-sans morph, the photo fallback, the mobile menu, which section is
 * on screen, the writing filters, and the button that opens the old terminal.
 */
(() => {
  'use strict';

  const doc = document;
  const root = doc.documentElement;
  const $ = (sel, ctx = doc) => ctx.querySelector(sel);
  const $$ = (sel, ctx = doc) => Array.from(ctx.querySelectorAll(sel));
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

  /* ---------- theme ---------- */

  const toggle = $('[data-theme-toggle]');
  const themeMetas = $$('meta[name="theme-color"]');
  const effectiveTheme = () => root.getAttribute('data-theme') || (systemDark.matches ? 'dark' : 'light');

  function paintTheme() {
    const theme = effectiveTheme();
    if (toggle) toggle.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (bg) themeMetas.forEach((meta) => meta.setAttribute('content', bg));
  }

  // A choice is stored only while it differs from the system setting, so switching
  // back to match the system means "follow the system" again.
  function setTheme(choice) {
    const system = systemDark.matches ? 'dark' : 'light';
    const follow = choice === 'system' || choice === system;
    if (follow) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', choice);
    try {
      if (follow) window.localStorage.removeItem('theme');
      else window.localStorage.setItem('theme', choice);
    } catch {
      /* storage blocked: the choice lasts for this visit */
    }
    paintTheme();
  }

  if (toggle) toggle.addEventListener('click', () => setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'));
  systemDark.addEventListener('change', paintTheme);
  doc.addEventListener('site:theme', (event) => {
    if (['light', 'dark', 'system'].includes(event.detail)) setTheme(event.detail);
  });
  paintTheme();

  /* ---------- the name arrives in monospace and settles into sans ---------- */

  const name = $('.name');
  if (name) {
    const settle = () => window.requestAnimationFrame(() => name.classList.add('is-morphed'));
    if (reduceMotion()) settle();
    else (doc.fonts && doc.fonts.ready ? doc.fonts.ready : Promise.resolve()).then(() => window.setTimeout(settle, 250));
  }

  /* ---------- blog: filter posts by category without leaving the page ----------
     The buttons are links to /blog/tag/<slug>/, which still work without JavaScript.
     Here they filter the list instead, and ?topic=<slug> keeps a filtered view shareable. */

  const topics = $('[data-topics]');
  if (topics) {
    const posts = $$('[data-post]');
    const status = $('[data-topics-status]', topics);
    const links = $$('[data-topic]', topics);
    const labelOf = (slug) => {
      const link = links.find((a) => a.dataset.topic === slug);
      return link ? link.firstChild.textContent.trim() : '';
    };
    const apply = (wanted, push) => {
      const slug = links.some((a) => a.dataset.topic === wanted) ? wanted : '';
      let shown = 0;
      posts.forEach((post) => {
        const match = !slug || (post.dataset.tags || '').split(' ').includes(slug);
        post.hidden = !match;
        if (match) shown += 1;
      });
      links.forEach((a) => {
        if (a.dataset.topic === slug) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      });
      if (status) {
        status.textContent = shown + (shown === 1 ? ' post' : ' posts') + (slug ? ' in ' + labelOf(slug) : '');
      }
      if (push) {
        window.history.pushState({ topic: slug }, '', slug ? '/blog/?topic=' + encodeURIComponent(slug) : '/blog/');
      }
    };
    const fromUrl = () => new URLSearchParams(window.location.search).get('topic') || '';
    links.forEach((a) => a.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      apply(a.dataset.topic, true);
    }));
    window.addEventListener('popstate', () => apply(fromUrl(), false));
    apply(fromUrl(), false);
  }

  /* ---------- a copy button on code and commands in posts ----------
     A file is copied whole. Commands are copied without the "$" and without their # notes, which some
     shells don't accept at the prompt. */

  if (navigator.clipboard) {
    const icon = (paths) => '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
      'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
    const copyIcon = icon('<rect x="9" y="9" width="11" height="11" rx="2.5"/>' +
      '<path d="M5.5 15A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5"/>');
    const doneIcon = icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>');
    const failIcon = icon('<path d="M7 7l10 10M17 7L7 17"/>');
    const boxes = $$('.code-box, .terminal__cmd');
    const status = doc.createElement('p');           // tells screen readers that the copy worked
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    if (boxes.length) doc.body.append(status);

    boxes.forEach((box) => {
      const isFile = box.classList.contains('code-box');
      const label = isFile ? 'Copy code' : 'Copy command';
      const button = doc.createElement('button');
      let timer = 0;
      const show = (svg, text) => {
        const word = svg === failIcon ? 'Failed' : text.split(' ')[0];         // "Copy" or "Copied"
        button.innerHTML = isFile ? svg : svg + '<span>' + word + '</span>';
        button.title = text;
        button.setAttribute('aria-label', text);
      };
      const say = (svg, text) => {
        show(svg, text);
        button.classList.toggle('is-copied', svg === doneIcon);
        status.textContent = text;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          show(copyIcon, label);
          button.classList.remove('is-copied');
          status.textContent = '';
        }, 1600);
      };
      button.type = 'button';
      button.className = 'copy';
      show(copyIcon, label);
      button.addEventListener('click', () => {
        const code = $('code', box).cloneNode(true);
        $$('.terminal__note, .terminal__prompt', code).forEach((node) => node.replaceWith(''));
        let text = code.textContent.trimEnd();
        if (!isFile) text = text.split('\n').filter((line) => line.trim()).join('\n');
        navigator.clipboard.writeText(isFile ? text + '\n' : text)
          .then(() => say(doneIcon, 'Copied'), () => say(failIcon, 'Could not copy'));
      });
      box.append(button);
    });
  }

  /* ---------- small things ---------- */

  $$('[data-year]').forEach((node) => { node.textContent = String(new Date().getFullYear()); });
  $$('[data-term-open]').forEach((button) => {
    button.addEventListener('click', () => doc.dispatchEvent(new CustomEvent('site:terminal')));
  });
})();
