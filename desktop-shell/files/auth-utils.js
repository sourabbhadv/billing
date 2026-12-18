'use strict';
/* Desktop Google sign-in helpers (pure, unit-testable).
 * Root cause of "login still not working" in v30-loginfix: the bundled HTML
 * itself blocks sign-in unless location.protocol is http/https, and the
 * desktop app runs on app:// — so googleAuth() returned before ever opening
 * Google. The redirect rewrite in main.js was never reached.
 * Fix: patch the served HTML (bundled AND OTA, in the protocol handler) to
 * allow app: and to send Supabase an allow-listed https return address.
 * The token return to that host is intercepted and replayed into app://. */
const APP_URL = 'app://lazybilling/index.html';
const AUTH_RETURN_URL = 'https://app.lazybilling.in/';
const TOKEN_RETURN_HOSTS = ['app.lazybilling.in', 'lazy-billing.pages.dev', 'sourabbhadv.github.io'];

function patchHtmlForDesktopAuth(html) {
  let out = String(html);
  let patched = 0;
  // 1) Allow app: protocol in the googleAuth() guard.
  out = out.replace('!/^https?:$/.test(location.protocol)', () => { patched++; return '!/' + '^(https?|app):$/.test(location.protocol)'; });
  // 2) redirectTo must be allow-listed https, not app://lazybilling/index.html.
  out = out.replace(/redirectTo:location\.origin\+location\.pathname/g, () => {
    patched++;
    return "redirectTo:(location.protocol==='app:'?'" + AUTH_RETURN_URL + "':location.origin+location.pathname)";
  });
  return { html: out, patched };
}

function rewriteAuthUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!/(^|\.)supabase\.co$/.test(u.hostname)) return null;
    if (!/\/auth\/v1\/(authorize|otp|verify)$/.test(u.pathname)) return null;
    const rt = u.searchParams.get('redirect_to') || '';
    if (/^(app|file):/i.test(rt) || !rt) {
      u.searchParams.set('redirect_to', AUTH_RETURN_URL);
      return u.toString();
    }
  } catch { /* ignore */ }
  return null;
}

function tokenReturnTarget(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const payload = (u.hash || '') + (u.search || '');
    const hasToken = /access_token=|[?&#]code=|error_description=/.test(payload);
    if (!hasToken) return null;
    if (u.protocol === 'app:' || TOKEN_RETURN_HOSTS.includes(u.hostname)) {
      return APP_URL + (u.hash || '') + (u.hash ? '' : (u.search || ''));
    }
  } catch { /* ignore */ }
  return null;
}

module.exports = { APP_URL, AUTH_RETURN_URL, TOKEN_RETURN_HOSTS, patchHtmlForDesktopAuth, rewriteAuthUrl, tokenReturnTarget };
