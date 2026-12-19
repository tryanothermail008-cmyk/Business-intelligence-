'use strict';
/* ============================================================
   Case-first layer (build step 2 fills this file in).
   Fallbacks keep the app usable if this loads before the
   full implementation lands.
   ============================================================ */
window.CasesUI = {
  list() { location.hash = '#/home'; },
  wizard() { location.hash = '#/home'; },
  workspace() { location.hash = '#/home'; },
  portfolio() { location.hash = '#/home'; },
  switchUser() { /* wired in step 2 */ },
};
