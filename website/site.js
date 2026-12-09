// rizobot.com: menu, copy buttons, and analytics consent.
//
// Google Analytics loads only after the visitor chooses "Accept". It never
// loads when the browser sends Global Privacy Control or Do Not Track, and
// it runs with Google signals and ad personalization off. The choice is
// kept in localStorage and can be changed from "Cookie settings" in the
// footer. See /privacy.
(function () {
  'use strict';

  var GA_ID = 'G-S37XL7PTJH';
  var KEY = 'rizo-analytics-consent';

  // ---------- mobile menu ----------
  var toggle = document.querySelector('.menu-toggle');
  var nav = document.getElementById('site-nav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  // ---------- Team mode animation ----------
  // Plays only when the visitor hasn't asked for reduced motion, and always
  // with a Pause button (WCAG 2.2.2). Without JavaScript the poster, the
  // still screenshot, stays.
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.querySelectorAll('video[data-anim]').forEach(function (video) {
    var btn = video.parentNode.querySelector('.anim-toggle');
    if (!btn) return;
    var show = function () {
      var paused = video.paused;
      btn.textContent = paused ? 'Play' : 'Pause';
      btn.setAttribute('aria-label', (paused ? 'Play' : 'Pause') + ' the Team mode animation');
    };
    btn.addEventListener('click', function () {
      if (video.paused) { video.play().catch(function () {}); } else { video.pause(); }
    });
    video.addEventListener('play', show);
    video.addEventListener('pause', show);
    btn.hidden = false;
    show();
    if (!reduceMotion) video.play().catch(show);
  });

  // ---------- copy buttons ----------
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var text = btn.getAttribute('data-copy') || '';
      var done = function () {
        var old = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = old; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      }
    });
  });

  // ---------- support form ----------
  // Sends the form without leaving the page. Without JavaScript the form
  // posts normally and /api/support answers with a result page. This
  // script sends nothing from the form to analytics. The result goes in
  // a live region (role="status"), which screen readers announce.
  var form = document.getElementById('support-form');
  var status = document.getElementById('support-status');
  if (form && status && window.fetch) {
    var showStatus = function (ok, lines) {
      status.textContent = '';
      status.classList.toggle('error', !ok);
      var p = document.createElement('p');
      p.textContent = ok ? 'Message sent.' : 'Your message was not sent.';
      status.appendChild(p);
      if (lines && lines.length) {
        var ul = document.createElement('ul');
        lines.forEach(function (l) {
          var li = document.createElement('li');
          li.textContent = String(l);
          ul.appendChild(li);
        });
        status.appendChild(ul);
      }
    };
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var button = form.querySelector('button[type="submit"]');
      var fields = {};
      ['name', 'email', 'topic', 'message', 'hp_extra'].forEach(function (k) {
        fields[k] = form.elements[k] ? form.elements[k].value : '';
      });
      button.disabled = true;
      button.textContent = 'Sending...';
      fetch(form.action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(fields),
      })
        .then(function (res) {
          return res.json().then(
            function (body) { return { ok: res.ok && body && body.ok === true, body: body }; },
            function () { return { ok: false, body: null }; }
          );
        })
        .then(function (r) {
          if (r.ok) {
            form.reset();
            showStatus(true, ["Thanks. We'll reply to the address you gave, usually within 2 business days."]);
          } else {
            var errors = r.body && Array.isArray(r.body.errors) ? r.body.errors : ['Please try again, or email support@rizobot.com.'];
            showStatus(false, errors);
          }
        }, function () {
          showStatus(false, ['Check your connection and try again, or email support@rizobot.com.']);
        })
        .then(function () {
          button.disabled = false;
          button.textContent = 'Send message';
        });
    });
  }

  // ---------- consent ----------
  function storage(get, value) {
    try {
      if (get) return window.localStorage.getItem(KEY);
      window.localStorage.setItem(KEY, value);
    } catch (e) {
      return null;
    }
    return null;
  }

  var optedOut =
    navigator.globalPrivacyControl === true ||
    navigator.doNotTrack === '1' ||
    window.doNotTrack === '1';

  var loaded = false;
  function loadAnalytics() {
    if (loaded || optedOut) return;
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('consent', 'default', {
      analytics_storage: 'granted',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    });
    window.gtag('js', new Date());
    window.gtag('config', GA_ID, {
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
    document.head.appendChild(s);
  }

  // Named events for the links that matter (install, GitHub, npm).
  document.addEventListener('click', function (e) {
    var a = e.target.closest ? e.target.closest('[data-event]') : null;
    if (a && loaded && window.gtag) {
      window.gtag('event', a.getAttribute('data-event'), { label: a.getAttribute('data-label') || '' });
    }
  });

  var banner = document.getElementById('consent');
  function showBanner() {
    if (!banner) return;
    var gpcNote = banner.querySelector('[data-gpc]');
    if (gpcNote) gpcNote.hidden = !optedOut;
    var accept = banner.querySelector('[data-consent="accept"]');
    if (accept) accept.hidden = optedOut;
    banner.hidden = false;
  }
  function decide(value) {
    storage(false, value);
    if (banner) banner.hidden = true;
    if (value === 'granted') loadAnalytics();
    else if (loaded) {
      // Already running this visit: stop storing and reload without it.
      window.gtag('consent', 'update', { analytics_storage: 'denied' });
      window.location.reload();
    }
  }

  if (banner) {
    banner.querySelector('[data-consent="accept"]').addEventListener('click', function () { decide('granted'); });
    banner.querySelector('[data-consent="reject"]').addEventListener('click', function () { decide('denied'); });
  }
  document.querySelectorAll('[data-cookie-settings]').forEach(function (b) {
    b.addEventListener('click', showBanner);
  });

  var choice = storage(true);
  if (optedOut) {
    // The browser already said no: respect it without asking.
  } else if (choice === 'granted') {
    loadAnalytics();
  } else if (choice !== 'denied') {
    showBanner();
  }
})();
