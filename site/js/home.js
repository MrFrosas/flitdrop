/* Flitdrop, page d'accueil. Léger : apparitions au défilement, barre du haut,
   boutons de téléchargement adaptés au système, comparatif, FAQ et contact.
   Pas de bibliothèque, défilement natif du navigateur. */
(function () {
  'use strict';

  var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  function t(k) { return window.FDI18N ? window.FDI18N.t(k) : k; }

  /* captures de l'app dans la langue de la page (prérendu : déjà faites) */
  function localizeShots() {
    var lang = (window.FDI18N && window.FDI18N.lang) || 'en';
    if (['en', 'fr', 'de'].indexOf(lang) === -1) return;
    document.querySelectorAll('img[src^="/assets/app/"]').forEach(function (img) {
      var src = img.getAttribute('src').replace(/^\/assets\/app\/[a-z]{2}\//, '/assets/app/' + lang + '/');
      if (src !== img.getAttribute('src')) img.setAttribute('src', src);
    });
    document.querySelectorAll('[srcset*="/assets/app/"]').forEach(function (el) {
      var set = el.getAttribute('srcset'), to = set.replace(/\/assets\/app\/[a-z]{2}\//g, '/assets/app/' + lang + '/');
      if (to !== set) el.setAttribute('srcset', to);
    });
  }

  /* apparitions : un IntersectionObserver, rien à chaque image */
  function setupReveals() {
    if (reduce || !('IntersectionObserver' in window)) return;
    var els = document.querySelectorAll('.reveal');
    var vh = window.innerHeight;
    document.documentElement.classList.add('anim');
    var io = new IntersectionObserver(function (entries) {
      var batch = 0;
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        en.target.style.setProperty('--rd', (batch++ * 70) + 'ms');
        en.target.classList.add('in');
        io.unobserve(en.target);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
    els.forEach(function (el) {
      // déjà visible au chargement (ancre, retour arrière) : affiché tout de suite
      if (el.getBoundingClientRect().top < vh * 0.9) el.classList.add('in');
      else io.observe(el);
    });
  }


  /* la vraie application, filmée : chargée après la page, jouée seulement à l'écran */
  function setupFilm() {
    var v = document.getElementById('film');
    var save = navigator.connection && navigator.connection.saveData;
    if (!v || reduce || save || !('IntersectionObserver' in window)) return;
    var lang = (window.FDI18N && window.FDI18N.lang) || 'en';
    if (['en', 'fr', 'de'].indexOf(lang) === -1) lang = 'en';
    v.muted = true;
    v.addEventListener('playing', function () { v.classList.add('on'); }, { once: true });
    function load() {
      v.src = '/assets/app/' + lang + (matchMedia('(max-width: 760px)').matches ? '/recu-m.mp4' : '/recu.mp4');
      new IntersectionObserver(function (e) {
        if (e[e.length - 1].isIntersecting) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } else v.pause();
      }, { threshold: 0.1 }).observe(v);
    }
    if (document.readyState === 'complete') load(); else window.addEventListener('load', load);
  }

  /* les objets qui voyagent sur le fil : arrêtée dès que la scène sort de l'écran */
  function setupScene() {
    var svg = document.getElementById('scene');
    if (!svg || !svg.pauseAnimations || !('IntersectionObserver' in window)) return;
    if (reduce) { svg.setCurrentTime(9); svg.pauseAnimations(); return; }
    new IntersectionObserver(function (e) {
      if (e[e.length - 1].isIntersecting) svg.unpauseAnimations(); else svg.pauseAnimations();
    }).observe(svg);
  }

  function setupNav() {
    var nav = document.getElementById('nav');
    if (!nav) return;
    var on = false;
    function state() {
      var s = (window.scrollY || 0) > 12;
      if (s !== on) { on = s; nav.classList.toggle('scrolled', s); }
    }
    window.addEventListener('scroll', state, { passive: true });
    state();
  }

  /* ----- boutons de téléchargement selon le système ----- */
  function plat() { return ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '').toLowerCase(); }
  function isPhone() { return /iphone|ipad|ipod|android/.test(plat()) || /iphone|ipad|android/i.test(navigator.userAgent || ''); }
  function osOf() {
    var p = plat();
    if (/mac/.test(p)) return 'mac';
    if (/win/.test(p)) return 'windows';
    if (/linux|x11|cros/.test(p)) return 'linux';
    return null;
  }
  var LABEL = { mac: 'download.mac', windows: 'download.windows', linux: 'download.linux' };
  // le logo du système remplace la flèche du bouton
  function logo(btn, os) {
    var old = btn.querySelector('svg');
    if (old) old.outerHTML = '<svg class="os-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#os-' + os + '"/></svg>';
  }
  function setupOS() {
    var hero = document.getElementById('ctaDownload');
    if (isPhone()) {
      // sur téléphone, le bouton mène aux explications et au lien à copier ; Android a aussi son app
      var android = /android/i.test(navigator.userAgent || '') || /android/.test(plat());
      var noteKey = android ? 'download.androidnote' : 'download.mobile';
      if (hero) { hero.setAttribute('href', '#download'); hero.removeAttribute('data-dl'); }
      if (hero && android) {
        var hl = hero.querySelector('span');
        if (hl) { hl.setAttribute('data-i18n', 'download.android'); hl.textContent = t('download.android'); }
        logo(hero, 'android');
        var self = document.querySelector('.top-os use[href="#os-android"]');
        if (self) self.closest('a').hidden = true;
      }
      var note = document.querySelector('.dl-note');
      if (note) { note.setAttribute('data-i18n', noteKey); note.textContent = t(noteKey); }
      var buttons = document.querySelector('.dl-buttons');
      if (buttons) {
        buttons.innerHTML = '';
        if (android) {
          var get = document.createElement('a');
          get.className = 'btn btn-light btn-lg';
          get.href = 'https://github.com/MrFrosas/flitdrop/releases/latest';
          get.setAttribute('data-dl', 'android');
          get.innerHTML = '<svg class="os-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#os-android"/></svg><span data-i18n="download.android"></span>';
          get.lastChild.textContent = t('download.android');
          buttons.appendChild(get);
        }
        var copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'btn btn-lg ' + (android ? 'btn-glass' : 'btn-light');
        copy.setAttribute('data-i18n', 'download.copylink');
        copy.textContent = t('download.copylink');
        copy.addEventListener('click', function () {
          function done() {
            copy.removeAttribute('data-i18n');
            copy.textContent = t('download.copied');
            setTimeout(function () { copy.setAttribute('data-i18n', 'download.copylink'); copy.textContent = t('download.copylink'); }, 2200);
          }
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(location.origin + '/').then(done, done);
            else done();
          } catch (_) { done(); }
          if (window.posthog) { try { window.posthog.capture('mobile_copy_link'); } catch (_) {} }
        });
        buttons.appendChild(copy);
      }
      // sur un téléphone, ces fichiers ne serviraient à rien : la rangée informe seulement
      document.querySelectorAll('.dl-os a').forEach(function (a) { if (android && a.getAttribute('data-dl') === 'android') return; a.removeAttribute('href'); a.removeAttribute('data-dl'); var s = a.querySelector('span'); s.setAttribute('data-i18n', 'download.ok'); s.textContent = t('download.ok'); });
      var more = document.querySelector('.dl-more');
      if (more) more.hidden = true;
      if (window.fdLinkDownloads) window.fdLinkDownloads();
      return;
    }
    var os = osOf();
    if (os) {
      var other = os === 'windows' ? 'mac' : 'windows';
      var primary = document.querySelector('.dl-buttons .btn-light');
      var secondary = document.querySelector('.dl-buttons .btn-glass');
      [[primary, os], [secondary, other]].forEach(function (pair) {
        var btn = pair[0], o = pair[1];
        if (!btn) return;
        btn.setAttribute('data-dl', o);
        var span = btn.querySelector('span');
        if (span) { span.setAttribute('data-i18n', LABEL[o]); span.textContent = t(LABEL[o]); }
        logo(btn, o);
      });
      var hs = hero && hero.querySelector('span');
      if (hs) { hs.setAttribute('data-i18n', LABEL[os]); hs.textContent = t(LABEL[os]); }
      if (hero) { hero.setAttribute('data-dl', os); logo(hero, os); }
      // les autres systèmes, sous le bouton : celui-ci est déjà dedans
      var same = document.querySelector('.top-os [data-dl="' + os + '"]');
      if (same) same.hidden = true;
    }
    if (window.fdLinkDownloads) window.fdLinkDownloads();
  }

  /* ----- comparatif ----- */
  function setupCompare() {
    var wrap = document.querySelector('.cmp2');
    if (!wrap) return;
    var tabs = wrap.querySelectorAll('.cmp2-tab');
    tabs.forEach(function (btn) {
      btn.addEventListener('click', function () {
        wrap.setAttribute('data-rival', btn.getAttribute('data-rival'));
        tabs.forEach(function (b) { b.classList.toggle('is-on', b === btn); });
      });
    });
  }

  /* ----- FAQ : une question ouverte à la fois, details natifs gardés ----- */
  function setupFAQ() {
    document.querySelectorAll('.faq-list details').forEach(function (d) {
      d.setAttribute('open', '');
      d.classList.add('js-faq');
      var sum = d.querySelector('summary');
      if (!sum) return;
      sum.setAttribute('aria-expanded', 'false');
      sum.addEventListener('click', function (e) {
        e.preventDefault();
        var willOpen = !d.classList.contains('expanded');
        d.parentNode.querySelectorAll('details.expanded').forEach(function (o) {
          o.classList.remove('expanded');
          var s = o.querySelector('summary'); if (s) s.setAttribute('aria-expanded', 'false');
        });
        if (willOpen) { d.classList.add('expanded'); sum.setAttribute('aria-expanded', 'true'); }
      });
    });
  }

  /* ----- formulaire de contact (fonction Cloudflare /api/contact) ----- */
  function setupContact() {
    var f = document.getElementById('contactForm');
    if (!f) return;
    var status = document.getElementById('contactStatus');
    var btn = f.querySelector('button[type="submit"]');
    function tt(key, fallback) { var v = t(key); return v && v !== key ? v : fallback; }
    function say(msg, kind) {
      if (!status) return;
      status.textContent = msg;
      status.hidden = false;
      status.classList.remove('is-ok', 'is-err');
      if (kind) status.classList.add(kind === 'ok' ? 'is-ok' : 'is-err');
    }
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!f.checkValidity()) { f.reportValidity(); return; }
      var el = f.elements;
      var payload = {
        name: (el['name'].value || '').trim(),
        email: (el['email'].value || '').trim(),
        message: (el['message'].value || '').trim(),
        company: (el['company'] && el['company'].value) || ''
      };
      btn.disabled = true;
      say(tt('support.sending', 'Sending…'), null);
      fetch('/api/contact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        .then(function (r) { return r.json().catch(function () { return { ok: false }; }); })
        .then(function (data) {
          if (data && data.ok) {
            f.reset();
            say(tt('support.ok', 'Thanks, your message is on its way. We usually reply within a day.'), 'ok');
            if (window.posthog) { try { window.posthog.capture('contact_submitted'); } catch (_) {} }
          } else say(tt('support.err', 'Something went wrong. Please email contact@flitdrop.com directly.'), 'err');
        })
        .catch(function () { say(tt('support.err', 'Something went wrong. Please email contact@flitdrop.com directly.'), 'err'); })
        .finally(function () { btn.disabled = false; });
    });
  }

  function start() {
    localizeShots();
    setupScene();
    setupFilm();
    setupReveals();
    setupNav();
    setupOS();
    setupCompare();
    setupFAQ();
    setupContact();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
