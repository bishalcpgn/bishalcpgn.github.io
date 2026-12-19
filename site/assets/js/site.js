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

  /* ---------- small things ---------- */

  $$('[data-year]').forEach((node) => { node.textContent = String(new Date().getFullYear()); });
  $$('[data-term-open]').forEach((button) => {
    button.addEventListener('click', () => doc.dispatchEvent(new CustomEvent('site:terminal')));
  });
})();
