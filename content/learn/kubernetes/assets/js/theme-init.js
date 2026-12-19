/*
 * theme-init.js: runs in <head> before first paint. Applies the stored theme (or the system
 * one) as data-theme on <html> and marks the page as scripted (html.js) so CSS can hide
 * things that only make sense with JavaScript (quiz answers, stepper steps, …).
 */
(function () {
  'use strict';

  var KEY = 'theme'; // shared with the main site
  var root = document.documentElement;

  function storedTheme() {
    try {
      var value = localStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch (e) {
      return null;
    }
  }

  function systemTheme() {
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      return 'light';
    }
  }

  root.classList.add('js');
  root.setAttribute('data-theme', storedTheme() || systemTheme());
})();
