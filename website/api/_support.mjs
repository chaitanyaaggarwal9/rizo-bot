// The support form's logic, shared by api/support.mjs and the tests.
// Files in api/ that start with "_" are not functions of their own, and
// nothing in api/ is served as a static file.
//
// A message is sent through Resend (https://resend.com) from
// noreply@rizobot.com to the support inbox, with Reply-To set to the
// visitor's address so a reply goes straight to them. The API key is
// only in the RESEND_API_KEY environment variable on Vercel.
//
// Protection, all on the server:
// - a hidden honeypot field ("hp_extra") people never fill in, with a
//   name browsers don't autofill (a hit is answered as if it was sent,
//   so a bot learns nothing),
// - the request must come from a page on the same site (Origin header,
//   or Sec-Fetch-Site when a browser leaves Origin out). This stops other
//   sites posting through a visitor's browser; it does not stop bots,
//   which can send any header,
// - size and format limits on every field, and on the body as it is read,
// - a per-address and an overall limit. These live in memory, so they
//   only hold within one running instance; a Vercel Firewall rate-limit
//   rule on /api/support is the real limit.

export const LIMITS = {
  name: 100,
  email: 254,
  message: 5000,
  minMessage: 10,
  // Generous: without JavaScript the form is URL-encoded, and one CJK
  // character takes 9 bytes there. The field limits still apply.
  bodyBytes: 64_000,
};

export const TOPICS = {
  rizo: 'Rizo for VS Code',
  rizolang: 'Rizo Lang',
  website: 'The website',
  other: 'Something else',
};

const DEFAULT_TO = 'support@rizobot.com';
const DEFAULT_FROM = 'Rizo website <noreply@rizobot.com>';
const RESEND_URL = 'https://api.resend.com/emails';
const RESEND_TIMEOUT_MS = 8000;

// A plain, strict address check: no spaces, no line breaks, no angle
// brackets or quotes, one @, and a dot in the domain.
const EMAIL_RE = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[^\s@<>"(),;:\\[\]]+$/;
// Control characters other than tab, line feed and carriage return.
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// Anything that could read as a line break or control in a subject line.
const SUBJECT_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function field(fields, key) {
  const v = fields[key];
  return typeof v === 'string' ? v : '';
}

// Checks a submission. Returns { spam: true } for a honeypot hit,
// { errors } for something the visitor must fix, or { data }.
export function validate(fields) {
  if (field(fields, 'hp_extra').trim()) return { spam: true };
  const name = field(fields, 'name').trim();
  const email = field(fields, 'email').trim();
  const topic = field(fields, 'topic').trim();
  const message = field(fields, 'message').replace(/\r\n?/g, '\n').trim();
  const errors = [];
  if (name.length > LIMITS.name || /[\r\n]/.test(name) || CONTROL_RE.test(name)) errors.push('Use a name of one line and at most 100 characters.');
  if (!email || email.length > LIMITS.email || !EMAIL_RE.test(email)) errors.push('Enter a valid email address, so we can reply.');
  if (!Object.prototype.hasOwnProperty.call(TOPICS, topic)) errors.push('Choose what your message is about.');
  if (message.length < LIMITS.minMessage) errors.push('Write a message of at least 10 characters.');
  else if (message.length > LIMITS.message) errors.push('Keep the message under 5,000 characters.');
  else if (CONTROL_RE.test(message)) errors.push('The message contains characters that can not be sent.');
  if (errors.length) return { errors };
  return { data: { name, email, topic, message } };
}

// The email to the support inbox. Plain text only, so nothing the
// visitor wrote can become HTML.
export function buildEmail(data, env = {}) {
  // Whole characters only, so an emoji is never cut in half.
  const firstLine = Array.from(data.message.split('\n')[0].replace(SUBJECT_STRIP_RE, ' ')).slice(0, 60).join('').trim();
  return {
    from: env.SUPPORT_FROM || DEFAULT_FROM,
    to: [env.SUPPORT_TO || DEFAULT_TO],
    reply_to: data.email,
    subject: `[Rizo support] ${TOPICS[data.topic]}: ${firstLine}`,
    text: [
      `Name: ${data.name || '(not given)'}`,
      `Email: ${data.email}`,
      `About: ${TOPICS[data.topic]}`,
      '',
      data.message,
      '',
      '--',
      'Sent from the support form on rizobot.com. Reply to this email to answer the visitor.',
    ].join('\n'),
  };
}

// Same-site check. A browser sends Origin on a cross-site POST, so a
// missing Origin is only accepted when Sec-Fetch-Site says same-origin.
export function sameSite(request) {
  const host = request.headers.get('host');
  const origin = request.headers.get('origin');
  if (origin) {
    try {
      return !!host && new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return request.headers.get('sec-fetch-site') === 'same-origin';
}

// A sliding-window limiter kept in memory.
export function makeLimiter({ perKey = 5, overall = 60, windowMs = 60 * 60 * 1000 } = {}) {
  const hits = new Map();
  let all = [];
  return function allow(key, now = Date.now()) {
    const since = now - windowMs;
    all = all.filter((t) => t > since);
    // Forget quiet addresses so the map can't grow without end, whether
    // or not this request is allowed.
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > since)) hits.delete(k);
    const mine = (hits.get(key) || []).filter((t) => t > since);
    if (mine.length >= perKey || all.length >= overall) {
      if (mine.length) hits.set(key, mine);
      else hits.delete(key);
      return false;
    }
    mine.push(now);
    all.push(now);
    hits.set(key, mine);
    return true;
  };
}

function clientKey(request) {
  const real = request.headers.get('x-real-ip');
  if (real) return real.trim();
  const fwd = request.headers.get('x-forwarded-for');
  return fwd ? fwd.split(',')[0].trim() : 'unknown';
}

// The body as text, or undefined once it passes max bytes. Read in
// pieces, so a large body without a Content-Length is never held whole.
async function readCapped(request, max) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readFields(request) {
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > LIMITS.bodyBytes) return { tooLarge: true };
  const body = await readCapped(request, LIMITS.bodyBytes);
  if (body === undefined) return { tooLarge: true };
  if (type === 'application/x-www-form-urlencoded') return { fields: Object.fromEntries(new URLSearchParams(body)), form: true };
  if (type === 'application/json') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { fields: parsed, form: false };
    } catch {
      /* falls through */
    }
    return { fields: null };
  }
  return { unsupported: true };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// The reply for a browser without JavaScript, which posted the form
// itself: a small page with the result and a way back.
function resultPage(status, ok, lines) {
  const title = ok ? 'Message sent' : 'Message not sent';
  const items = lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title}: Rizo</title><link rel="stylesheet" href="/styles.css"></head>
<body><main id="main"><section class="first"><div class="wrap doc">
<h1>${title}</h1>${items ? `<ul>${items}</ul>` : ''}
<p><a class="text-link" href="${ok ? '/' : '/support'}">${ok ? 'Back to rizobot.com' : 'Back to the support form'}</a></p>
</div></section></main></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

function reply(asForm, status, ok, messages) {
  if (asForm) return resultPage(status, ok, messages);
  return new Response(JSON.stringify(ok ? { ok: true } : { ok: false, errors: messages }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

const SENT = ["Thanks. We'll reply to the address you gave, usually within 2 business days."];

// Handles one request to /api/support. deps: env, fetch, allow (limiter).
export async function handleSupport(request, deps) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  }
  const wantsJson = (request.headers.get('accept') || '').includes('application/json');
  if (!sameSite(request)) return reply(!wantsJson, 403, false, ['Send the form from rizobot.com.']);

  const read = await readFields(request);
  const asForm = !wantsJson && read.form !== false;
  if (read.tooLarge) return reply(asForm, 413, false, ['The message is too long.']);
  if (read.unsupported) return reply(asForm, 415, false, ['Send the form from rizobot.com.']);
  if (!read.fields) return reply(asForm, 400, false, ['The form could not be read.']);

  const checked = validate(read.fields);
  if (checked.spam) return reply(asForm, 200, true, SENT);
  if (checked.errors) return reply(asForm, 400, false, checked.errors);

  if (!deps.allow(clientKey(request))) {
    return reply(asForm, 429, false, ['Too many messages from here. Please try again in an hour, or email support@rizobot.com.']);
  }

  const key = deps.env.RESEND_API_KEY;
  if (!key) return reply(asForm, 503, false, ['The form is not available right now. Please email support@rizobot.com.']);

  let sent = false;
  try {
    const res = await deps.fetch(RESEND_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(buildEmail(checked.data, deps.env)),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
    sent = res.ok;
    // The status only: Resend's error text could echo what was sent.
    if (!sent) console.error(`support form: Resend answered ${res.status}`);
  } catch (err) {
    console.error(`support form: Resend request failed (${err && err.name})`);
  }
  if (!sent) return reply(asForm, 502, false, ['The message could not be sent. Please try again, or email support@rizobot.com.']);
  return reply(asForm, 200, true, SENT);
}
