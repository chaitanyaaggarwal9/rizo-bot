// POST /api/support: the support form on /support. See _support.mjs.

import { handleSupport, makeLimiter } from './_support.mjs';

// Per running instance: 5 messages an hour from one address, and a high
// overall backstop. The Vercel Firewall rule is the real limit.
const allow = makeLimiter({ perKey: 5, overall: 200 });

export default {
  fetch(request) {
    return handleSupport(request, { env: process.env, fetch: globalThis.fetch, allow });
  },
};
