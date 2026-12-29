/* Runs before the first paint so the saved theme is applied without a flash.
   It used to be an inline <script>, which the Content-Security-Policy
   (script-src 'self') blocks - the theme then snapped back after load. */
try {
  var t = localStorage.getItem('dl-theme');
  document.documentElement.setAttribute('data-theme', t || 'dark');
} catch (e) { /* private mode: keep the default theme */ }
