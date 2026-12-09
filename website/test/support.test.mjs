// Tests for the support form. Run with: node --test website/test/
// No network: Resend is a fake fetch, so no email is ever sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEmail, handleSupport, makeLimiter, sameSite, validate } from '../api/_support.mjs';

const good = { name: 'Ada', email: 'ada@example.com', topic: 'rizo', message: 'Team mode stopped after the plan.', hp_extra: '' };

function request(fields, { json = false, origin = 'https://rizobot.com', host = 'rizobot.com', headers = {}, method = 'POST', body } = {}) {
  const h = new Headers({ host, ...headers });
  if (origin) h.set('origin', origin);
  if (json) {
    h.set('content-type', 'application/json');
    h.set('accept', 'application/json');
  } else h.set('content-type', 'application/x-www-form-urlencoded');
  const payload = body ?? (json ? JSON.stringify(fields) : new URLSearchParams(fields).toString());
  return new Request('https://rizobot.com/api/support', { method, headers: h, body: method === 'POST' ? payload : undefined });
}

function deps(over = {}) {
  const calls = [];
  return {
    calls,
    env: { RESEND_API_KEY: 're_test_key' },
    allow: () => true,
    fetch: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return new Response('{"id":"x"}', { status: 200 });
    },
    ...over,
  };
}

test('sends a valid message through Resend with Reply-To set to the visitor', async () => {
  const d = deps();
  const res = await handleSupport(request(good, { json: true }), d);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(d.calls.length, 1);
  const { url, init, body } = d.calls[0];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(init.headers.authorization, 'Bearer re_test_key');
  assert.equal(body.from, 'Rizo website <noreply@rizobot.com>');
  assert.deepEqual(body.to, ['support@rizobot.com']);
  assert.equal(body.reply_to, 'ada@example.com');
  assert.equal(body.subject, '[Rizo support] Rizo for VS Code: Team mode stopped after the plan.');
  assert.match(body.text, /Name: Ada\nEmail: ada@example.com/);
  assert.equal(body.html, undefined);
});

test('a browser without JavaScript gets a result page', async () => {
  const res = await handleSupport(request(good), deps());
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /<h1>Message sent<\/h1>/);
});

test('answers a honeypot hit as sent, without sending', async () => {
  const d = deps();
  const res = await handleSupport(request({ ...good, hp_extra: 'Acme' }, { json: true }), d);
  assert.equal(res.status, 200);
  assert.equal(d.calls.length, 0);
});

test('refuses a post from another site, and one with no Origin unless same-origin', async () => {
  const d = deps();
  assert.equal((await handleSupport(request(good, { json: true, origin: 'https://evil.example' }), d)).status, 403);
  assert.equal((await handleSupport(request(good, { json: true, origin: null }), d)).status, 403);
  const ok = await handleSupport(request(good, { json: true, origin: null, headers: { 'sec-fetch-site': 'same-origin' } }), d);
  assert.equal(ok.status, 200);
  assert.equal(d.calls.length, 1);
});

test('sameSite compares the Origin host with the Host header', () => {
  const r = (origin, host) => new Request('https://x/api', { method: 'POST', headers: { origin, host } });
  assert.equal(sameSite(r('https://rizobot.com', 'rizobot.com')), true);
  assert.equal(sameSite(r('https://rizobot.com.evil.example', 'rizobot.com')), false);
  assert.equal(sameSite(r('null', 'rizobot.com')), false);
});

test('lists what the visitor must fix', async () => {
  const d = deps();
  const res = await handleSupport(request({ name: 'a\nb', email: 'not-an-email', topic: 'billing', message: 'short' }, { json: true }), d);
  assert.equal(res.status, 400);
  const { errors } = await res.json();
  assert.equal(errors.length, 4);
  assert.equal(d.calls.length, 0);
});

test('validate: addresses that could add headers or recipients are refused', () => {
  for (const email of ['a@b.com\nBcc: x@y.com', 'a@b.com, c@d.com', 'A <a@b.com>', 'a@b', 'a b@c.com', `${'a'.repeat(250)}@b.com`]) {
    assert.ok(validate({ ...good, email }).errors, email);
  }
  assert.ok(validate({ ...good, message: 'x'.repeat(5001) }).errors);
  assert.ok(validate({ ...good, message: 'hello there\u0007 bell' }).errors);
  assert.ok(validate({ ...good, topic: 'constructor' }).errors);
  assert.deepEqual(validate({ ...good, message: '  line one\r\nline two  ' }).data.message, 'line one\nline two');
});

test('the subject is one line even when the message has several', () => {
  const email = buildEmail({ name: '', email: 'a@b.com', topic: 'other', message: 'first\nBcc: x@y.com' });
  assert.equal(email.subject, '[Rizo support] Something else: first');
  assert.match(email.text, /Name: \(not given\)/);
});

test('uses SUPPORT_TO and SUPPORT_FROM when set', () => {
  const email = buildEmail(validate(good).data, { SUPPORT_TO: 'me@rizobot.com', SUPPORT_FROM: 'Rizo <hi@rizobot.com>' });
  assert.deepEqual(email.to, ['me@rizobot.com']);
  assert.equal(email.from, 'Rizo <hi@rizobot.com>');
});

test('refuses a body over the size limit, unknown content types and bad JSON', async () => {
  const d = deps();
  const big = await handleSupport(request({ ...good, message: 'x'.repeat(70_000) }, { json: true }), d);
  assert.equal(big.status, 413);
  const plain = new Request('https://rizobot.com/api/support', {
    method: 'POST',
    headers: { host: 'rizobot.com', origin: 'https://rizobot.com', 'content-type': 'text/plain', accept: 'application/json' },
    body: 'hi',
  });
  const text = await handleSupport(plain, d);
  assert.equal(text.status, 415);
  const bad = await handleSupport(request(null, { json: true, body: '[1,2]' }), d);
  assert.equal(bad.status, 400);
  assert.equal(d.calls.length, 0);
});

test('only POST is allowed', async () => {
  const res = await handleSupport(new Request('https://rizobot.com/api/support', { method: 'GET' }), deps());
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
});

test('rate limited: 429 and nothing sent', async () => {
  const d = deps({ allow: () => false });
  const res = await handleSupport(request(good, { json: true }), d);
  assert.equal(res.status, 429);
  assert.equal(d.calls.length, 0);
});

test('no key configured: 503 and nothing sent', async () => {
  const d = deps({ env: {} });
  const res = await handleSupport(request(good, { json: true }), d);
  assert.equal(res.status, 503);
  assert.equal(d.calls.length, 0);
});

test('a Resend error or network failure is a 502 without details', async () => {
  for (const fetch of [async () => new Response('{"message":"invalid from"}', { status: 422 }), async () => { throw new TypeError('network'); }]) {
    const res = await handleSupport(request(good, { json: true }), deps({ fetch }));
    assert.equal(res.status, 502);
    const { errors } = await res.json();
    assert.doesNotMatch(errors.join(' '), /invalid from|network/);
  }
});

test('the limiter allows 5 per address and 60 overall per window', () => {
  const allow = makeLimiter({ perKey: 5, overall: 6, windowMs: 1000 });
  for (let i = 0; i < 5; i++) assert.equal(allow('a', 0), true);
  assert.equal(allow('a', 0), false);
  assert.equal(allow('b', 0), true);
  assert.equal(allow('c', 0), false);
  assert.equal(allow('a', 1001), true);
});

test('accepts a long message in a non-Latin script posted without JavaScript', async () => {
  const d = deps();
  const res = await handleSupport(request({ ...good, message: '\u4f60'.repeat(3000) }), d);
  assert.equal(res.status, 200);
  assert.equal(d.calls.length, 1);
});

test('stops reading a body without Content-Length once it is too large', async () => {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(16_000).fill(120));
      if (pulled > 100) c.close();
    },
  });
  const req = new Request('https://rizobot.com/api/support', {
    method: 'POST',
    headers: { host: 'rizobot.com', origin: 'https://rizobot.com', 'content-type': 'application/json', accept: 'application/json' },
    body: stream,
    duplex: 'half',
  });
  const res = await handleSupport(req, deps());
  assert.equal(res.status, 413);
  assert.ok(pulled < 10, `read ${pulled} chunks`);
});

test('the subject drops control and line-separator characters and never splits an emoji', () => {
  const email = buildEmail({ name: '', email: 'a@b.com', topic: 'rizo', message: 'Hi\u0085Bcc: x@y.z\u2028more' });
  assert.equal(email.subject, '[Rizo support] Rizo for VS Code: Hi Bcc: x@y.z more');
  const long = buildEmail({ name: '', email: 'a@b.com', topic: 'rizo', message: '\u{1F600}'.repeat(70) });
  assert.equal(Array.from(long.subject.split(': ').pop()).length, 60);
  assert.ok(!/[\uD800-\uDBFF]$/.test(long.subject));
});

test('a denied request from a new address does not count against it later', () => {
  const allow = makeLimiter({ perKey: 1, overall: 1, windowMs: 1000 });
  assert.equal(allow('a', 0), true);
  assert.equal(allow('b', 10), false);
  assert.equal(allow('b', 1001), true);
});
