// Sets <html data-theme> before the first paint (a file, not inline, like lang.js).
// Same rule as lib/theme.ts: a stored 'light' or 'dark' wins, otherwise the device; dark when it says nothing.
(function () {
  var mode = 'system';
  try {
    var stored = localStorage.getItem('theme');
    if (stored === 'light' || stored === 'dark') mode = stored;
  } catch {}
  var light = false;
  try {
    light = window.matchMedia('(prefers-color-scheme: light)').matches;
  } catch {}
  var theme = mode === 'system' ? (light ? 'light' : 'dark') : mode;
  var root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-theme-mode', mode);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f2f3f5' : '#0b0c0e');
})();
