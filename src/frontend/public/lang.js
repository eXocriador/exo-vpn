// Sets <html lang> before the first paint, from the same source as the first render (i18n.tsx detectLang).
(function () {
  var lang = 'en';
  try {
    var stored = localStorage.getItem('lang');
    if (stored === 'uk' || stored === 'en') lang = stored;
    else if ((navigator.language || '').toLowerCase().indexOf('uk') === 0) lang = 'uk';
  } catch {
    if ((navigator.language || '').toLowerCase().indexOf('uk') === 0) lang = 'uk';
  }
  document.documentElement.lang = lang;
})();
