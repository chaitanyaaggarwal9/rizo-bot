# rizobot.com

The website for Rizo and Rizo Lang. Static HTML, one stylesheet and one
small script: no framework and no build step. Vercel serves this folder
as-is, plus one serverless function for the support form.

```
website/
├── index.html           Home: both products
├── rizobot.html         /rizobot: Rizo for VS Code
├── rizolang.html        /rizolang: Rizo Lang
├── privacy.html         /privacy
├── terms.html           /terms
├── accessibility.html   /accessibility
├── support.html         /support: the support form
├── 404.html
├── styles.css           Light and dark themes (follows the system setting)
├── site.js              Mobile menu, copy buttons, support form, analytics consent
├── api/
│   ├── support.mjs      POST /api/support (a Vercel Function)
│   └── _support.mjs     Its logic: checks, spam protection, the email
├── test/                Tests for the support form (not deployed, see .vercelignore)
├── vercel.json          Security headers (CSP, HSTS), clean URLs, /lang redirect
├── robots.txt, sitemap.xml
├── favicon.png
└── assets/
    ├── logo-word-light.png, logo-word-dark.png, logo-full.png, mascot.png
    ├── rizo-agent.png       The chat panel during a task
    ├── rizo-team.png        A finished Team mode run with its release gate
    ├── rizo-team.mp4        The same run as a 24-second loop (poster: rizo-team.png)
    ├── rizo-film.mp4        The 32-second launch film, with music (poster: rizo-film.jpg)
    ├── rizolang-film.mp4    The 32-second Rizo Lang film, with music (poster: rizolang-film.jpg)
    └── rizo-providers.png   The new-chat provider picker
```

## Rules for editing

- **Shared header and footer.** Every page has the same header, footer and
  consent notice. If you change one, change all of them.
- **No inline scripts or styles.** The Content-Security-Policy in
  `vercel.json` blocks them. Use `site.js` and the classes in `styles.css`
  (the `u-*` utilities cover small spacing tweaks).
- **No em dashes** in any text.
- **Claims must be true.** Model names, versions, feature lists and test
  counts must match the code and releases. Rizo is source-available
  (Apache 2.0 + Commons Clause); Rizo Lang is open source (Apache 2.0).
- **Screenshots are real.** `rizo-agent.png`, `rizo-team.png`, `rizo-team.mp4` and `rizo-providers.png` are
  renders of the extension's actual `media/chat.html`, `chat.css` and
  `chat.js` with a sample conversation. Retake them when the chat view
  changes.
- **The launch films are illustrated.** `rizo-film.mp4` on /rizobot and
  `rizolang-film.mp4` on /rizolang are promotional films, not screenshots:
  their panels are drawn for the films. Their captions say so. They have
  sound, so they never autoplay.

## Analytics and privacy

Google Analytics 4 loads only after a visitor clicks **Accept** in the
consent notice, never when the browser sends Global Privacy Control or Do
Not Track, and with Google signals and ad personalization off. The choice
is stored in `localStorage` under `rizo-analytics-consent`. "Cookie
settings" in the footer reopens the notice.

The privacy policy states that GA4 data is kept for 2 months and that
Google signals and advertising features are off. Keep the GA4 property set
that way: **Admin → Data collection and modification → Data retention: 2
months**, Google signals off, and no Google Ads links.

If you add forms, accounts, ads or another tracker, update `/privacy` first.
The support form is described there under "The support form".

## Support form

`/support` posts to `/api/support`, which emails the message through
[Resend](https://resend.com) from `noreply@rizobot.com` to
`support@rizobot.com`, with Reply-To set to the visitor's address. With
JavaScript the page sends it in the background; without, the form posts
normally and gets a small result page.

Setup in Vercel (Project, Settings, Environment Variables):

| Variable | Required | Value |
|---|---|---|
| `RESEND_API_KEY` | Yes | A Resend API key with **Sending access** for `rizobot.com` only. Mark it Sensitive. |
| `SUPPORT_TO` | No | Inbox for messages. Default `support@rizobot.com`. |
| `SUPPORT_FROM` | No | Sender. Default `Rizo website <noreply@rizobot.com>`. Must be on a domain verified in Resend. |

Without the key the form answers that it isn't available and asks people
to email support@rizobot.com.

Protection: a hidden honeypot field, strict field and body limits, a
same-site check (it stops other sites posting through a visitor's
browser, not bots), and a limit of 5 messages an hour per address (200
overall). Those limits live in each running instance's memory, so add a
**Vercel Firewall** rate-limit rule for `/api/support` (for example 10
requests per 10 minutes per IP): that is the real limit.

In Google Analytics, turn off **Enhanced measurement → Form interactions**
for the web stream, so GA doesn't record form starts and submits.

The tests use Node's built-in runner and a fake Resend, so they never
send email: `node --test "website/test/*.test.mjs"`. CI runs them.

## Local preview

```bash
cd website
python3 -m http.server 8000
```

Then open `http://localhost:8000/index.html`. Clean URLs (`/rizobot`),
the security headers and `/api/support` only work on Vercel (or with
`vercel dev`).

## Deploy

Vercel builds every push to `main` (production) and every pull request
(a preview URL in the PR). The project's Root Directory is `website`.
