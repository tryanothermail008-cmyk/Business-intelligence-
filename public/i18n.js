'use strict';
/* ============================================================
   i18n scaffold — plain-language strings, English first.
   Missing keys fall back to English (never blank, never a code).
   Language persists per device (dl_lang) and sets <html lang>.
   ============================================================ */
(() => {
  const STRINGS = {
    en: {
      'app.name': 'Decision Layer',
      'welcome.promise': 'Find the money your company is losing, decide what to do, and prove it came back.',
      'welcome.sub': 'Decision Layer sits on top of your existing data and reports — it does not replace them. It turns them into clear cases people can review, approve and close.',
      'welcome.signin': 'Sign in',
      'welcome.sampleCta': 'See a sample case',
      'welcome.how': 'How it works',
      'welcome.step1t': 'Bring your data',
      'welcome.step1d': 'Upload spreadsheets and reports. We clean them and check every row.',
      'welcome.step2t': 'Review the findings',
      'welcome.step2d': 'See what looks unusual, in plain words, with the source row behind every number.',
      'welcome.step3t': 'Approve and track the money',
      'welcome.step3d': 'Nothing happens without the right person’s approval. Every decision is recorded and proved.',
      'welcome.audience': 'Who it is for',
      'welcome.audience finance': 'Finance teams',
      'welcome.audience sales': 'Sales and billing',
      'welcome.audience ops': 'Operations',
      'welcome.audience exec': 'Executives',
      'welcome.samples': 'Preview the sample cases',
      'welcome.samplesSub': 'Three cases built from public annual reports. Clearly labelled as sample — not verified findings.',
      'welcome.trust': 'Trust and safety, in plain words',
      'welcome.trust1': 'Your data stays inside your company.',
      'welcome.trust2': 'Every action is recorded in a history that cannot be quietly changed.',
      'welcome.trust3': 'Nothing happens without approval.',
      'welcome.help': 'Help',
      'welcome.contact': 'Contact',
      'welcome.legal': 'Legal',
      'welcome.langLabel': 'Language',
      'welcome.themeLabel': 'Theme',
      'welcome.themeLight': 'Light',
      'welcome.themeDark': 'Dark',
      'welcome.themeContrast': 'High contrast',
      'welcome.viewAll': 'Open the full workspace',
      'login.title': 'Sign in',
      'login.tagline': 'Decision intelligence for large companies.',
      'login.invite': 'Have an invite link? Open it',
      'login.login': 'Log in',
      'login.signup': 'Get Started',
      'welcome.statLabel': 'SAMPLE cases from public filings',
      'welcome.navProduct': 'Product',
      'welcome.navSolutions': 'Solutions',
      'welcome.navAbout': 'About',
      'welcome.capTitle': 'One platform, four jobs',
      'welcome.cap1t': 'Find revenue leakage',
      'welcome.cap1d': 'Executable rules over invoices, contracts and payments — every figure cites the source rows behind it.',
      'welcome.cap2t': 'Decide with a paper trail',
      'welcome.cap2d': 'Stage-gated cases, two-person approvals and a hash-chained Decision Ledger for every money decision.',
      'welcome.cap3t': 'Report to stakeholders',
      'welcome.cap3d': 'Board-grade reports per case: KPI band, charts, print/PDF and CSV — SAMPLE data always labelled.',
      'welcome.cap4t': 'Screen the companies you deal with',
      'welcome.cap4d': 'Public-filing figures ranked for risk, with honest fallbacks when the data is not there.',
      'welcome.closeTitle': 'See it on your own numbers',
      'welcome.closeSub': 'Start with a guided setup, or explore the labelled sample cases first. Invite-only accounts — no open signup, no credit card.',
      'sample.title': 'A sample case, no account needed',
      'sample.sub': 'This is how Decision Layer presents a case: plain words, every figure with its source, nothing presented as proven.',
      'sample.back': 'Back to the welcome page',
      'sample.signinCta': 'Sign in to open the full workspace',
      'sample.stage': 'Stage',
      'sample.severity': 'Severity',
      'sample.found': 'Money we may be losing (found)',
      'sample.foundHint': 'Found by the checks — not proven, not recovered.',
      'sample.source': 'Source: public annual report',
      'invite.pasteTitle': 'Open your invite link',
      'invite.pasteSub': 'Paste the invite link you were given, or just the code at the end of it.',
      'invite.pasteLabel': 'Invite link or code',
      'invite.open': 'Open invite',
      'invite.acceptTitle': 'Accept your invitation',
      'invite.acceptSub': 'Choose your name and a password to finish signing up.',
      'invite.name': 'Your name',
      'invite.password': 'Password',
      'invite.hint': 'At least 10 characters with upper, lower, number and symbol — and it must not appear in known data breaches.',
      'invite.submit': 'Create my account',
      'common.loading': 'Loading…',
    },
    fr: {
      'app.name': 'Decision Layer',
      'welcome.promise': 'Trouvez l’argent que votre entreprise perd, décidez quoi faire, et prouvez qu’il est revenu.',
      'welcome.sub': 'Decision Layer se pose par-dessus vos données et rapports existants — il ne les remplace pas. Il les transforme en dossiers clairs que l’on peut examiner, approuver et clôturer.',
      'welcome.signin': 'Se connecter',
      'welcome.sampleCta': 'Voir un dossier d’exemple',
      'welcome.how': 'Comment ça marche',
      'welcome.step1t': 'Ajoutez vos données',
      'welcome.step1d': 'Téléversez tableaux et rapports. Nous nettoyons et vérifions chaque ligne.',
      'welcome.step2t': 'Examinez les constats',
      'welcome.step2d': 'Voyez ce qui paraît inhabituel, en mots simples, avec la ligne source derrière chaque chiffre.',
      'welcome.step3t': 'Approuvez et suivez l’argent',
      'welcome.step3d': 'Rien ne se fait sans l’approbation de la bonne personne. Chaque décision est enregistrée et prouvée.',
      'welcome.audience': 'Pour qui',
      'welcome.audience finance': 'Équipes financières',
      'welcome.audience sales': 'Ventes et facturation',
      'welcome.audience ops': 'Opérations',
      'welcome.audience exec': 'Direction',
      'welcome.samples': 'Aperçu des dossiers d’exemple',
      'welcome.samplesSub': 'Trois dossiers construits à partir de rapports annuels publics. Clairement étiquetés exemple — pas des constats vérifiés.',
      'welcome.trust': 'Confiance et sécurité, en mots simples',
      'welcome.trust1': 'Vos données restent dans votre entreprise.',
      'welcome.trust2': 'Chaque action est enregistrée dans une histoire qui ne peut pas être modifiée en cachette.',
      'welcome.trust3': 'Rien ne se fait sans approbation.',
      'welcome.help': 'Aide',
      'welcome.contact': 'Contact',
      'welcome.legal': 'Mentions légales',
      'welcome.langLabel': 'Langue',
      'welcome.themeLabel': 'Thème',
      'welcome.themeLight': 'Clair',
      'welcome.themeDark': 'Sombre',
      'welcome.themeContrast': 'Contraste élevé',
      'welcome.viewAll': 'Ouvrir l’espace complet',
      'login.title': 'Se connecter',
      'login.tagline': 'Intelligence décisionnelle pour grandes entreprises.',
      'login.invite': 'Vous avez un lien d’invitation ? Ouvrez-le',
      'login.login': 'Se connecter',
      'login.signup': 'Commencer',
      'welcome.statLabel': 'dossiers SAMPLE issus de rapports publics',
      'welcome.navProduct': 'Produit',
      'welcome.navSolutions': 'Solutions',
      'welcome.navAbout': 'À propos',
      'welcome.capTitle': 'Une plateforme, quatre missions',
      'welcome.cap1t': 'Trouvez les fuites de revenus',
      'welcome.cap1d': 'Des règles exécutables sur factures, contrats et paiements — chaque chiffre cite les lignes sources.',
      'welcome.cap2t': 'Décidez avec une trace',
      'welcome.cap2d': 'Dossiers par étape, validations à deux personnes et un Decision Ledger chaîné pour chaque décision d’argent.',
      'welcome.cap3t': 'Rapportez aux parties prenantes',
      'welcome.cap3d': 'Des rapports dignes du comité de direction : bandeau KPI, graphiques, impression/PDF et CSV — données SAMPLE toujours étiquetées.',
      'welcome.cap4t': 'Surveillez vos contreparties',
      'welcome.cap4d': 'Chiffres des dépôts publics classés par risque, avec des alternatives honnêtes quand les données manquent.',
      'welcome.closeTitle': 'Voyez-le sur vos propres données',
      'welcome.closeSub': 'Commencez par la configuration guidée, ou explorez d’abord les cas SAMPLE étiquetés. Comptes sur invitation — pas d’inscription ouverte, pas de carte bancaire.',
      'sample.title': 'Un dossier d’exemple, sans compte',
      'sample.sub': 'Voici comment Decision Layer présente un dossier : mots simples, chaque chiffre avec sa source, rien présenté comme prouvé.',
      'sample.back': 'Retour à la page d’accueil',
      'sample.signinCta': 'Se connecter pour ouvrir l’espace complet',
      'sample.stage': 'Étape',
      'sample.severity': 'Gravité',
      'sample.found': 'Argent que nous pourrions perdre (repéré)',
      'sample.foundHint': 'Repéré par les contrôles — pas prouvé, pas recouvré.',
      'sample.source': 'Source : rapport annuel public',
      'invite.pasteTitle': 'Ouvrez votre lien d’invitation',
      'invite.pasteSub': 'Collez le lien d’invitation reçu, ou seulement le code à la fin.',
      'invite.pasteLabel': 'Lien ou code d’invitation',
      'invite.open': 'Ouvrir l’invitation',
      'invite.acceptTitle': 'Acceptez votre invitation',
      'invite.acceptSub': 'Choisissez votre nom et un mot de passe pour terminer l’inscription.',
      'invite.name': 'Votre nom',
      'invite.password': 'Mot de passe',
      'invite.hint': 'Au moins 10 caractères avec majuscule, minuscule, chiffre et symbole — et il ne doit pas figurer dans les fuites de mots de passe connues.',
      'invite.submit': 'Créer mon compte',
      'common.loading': 'Chargement…',
    },
  };

  let lang = 'en';
  try {
    const saved = localStorage.getItem('dl_lang');
    if (saved && STRINGS[saved]) lang = saved;
  } catch (e) { /* private mode */ }

  const listeners = [];
  function t(key) {
    const table = STRINGS[lang] || STRINGS.en;
    return table[key] !== undefined ? table[key]
      : (STRINGS.en[key] !== undefined ? STRINGS.en[key] : key);
  }
  function setLang(next) {
    if (!STRINGS[next]) return;
    lang = next;
    try { localStorage.setItem('dl_lang', next); } catch (e) { /* private mode */ }
    document.documentElement.lang = next;
    listeners.forEach(fn => { try { fn(next); } catch (e) { /* ignore */ } });
  }
  function onChange(fn) { listeners.push(fn); }
  function languages() { return [{ id: 'en', label: 'English' }, { id: 'fr', label: 'Français' }]; }

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = lang;
  }
  window.__I18N = { t, setLang, onChange, languages, get lang() { return lang; } };
})();
