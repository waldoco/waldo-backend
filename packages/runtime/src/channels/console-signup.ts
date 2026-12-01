import { APP_PRIVACY_NOTICE_URL_V1, APP_TERMS_URL_V1 } from '../../../contracts/src/app/onboarding';

export const CONSOLE_SIGNUP_PATH = '/console/signup';
// The progress cookie the retired invite sign-up set; cleared on every visit so none outlives it.
const OLD_PROGRESS_COOKIE = `waldo_signup=; Path=${CONSOLE_SIGNUP_PATH}; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
const css = `*{box-sizing:border-box}body{margin:0;background:#FAFAF8;color:#1A1A1A;font-family:system-ui,sans-serif;line-height:1.5;overflow-wrap:anywhere}main{max-width:440px;margin:8vh auto;padding:28px}h1{font-size:30px;line-height:1.2}a{color:#1A1A1A}a:focus-visible{outline:3px solid #5267AF;outline-offset:3px}.eyebrow{font-size:14px;letter-spacing:.08em}.help{font-size:14px}@media(max-width:480px){main{margin:2vh auto;padding:24px}h1{font-size:28px}}`;
const page = (body: string) => {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Join Waldo</title><style nonce="${nonce}">${css}</style></head><body><main><p class="eyebrow">WALDO · SIGN UP</p>${body}</main></body></html>`, { status: 200, headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; script-src 'none'; style-src 'nonce-${nonce}'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  } });
};
// Linked, not accepted here: acceptance is recorded in the app, against the version these pages carry.
export const legalLinks = `<p class="help">Read Waldo's <a href="${APP_TERMS_URL_V1}">Terms of Use</a> and <a href="${APP_PRIVACY_NOTICE_URL_V1}">Privacy Policy</a>.</p>`;
const startInApp = () => page(`<h1>Your Waldo starts in the app.</h1><p>Install Waldo on your iPhone or Android phone and create your account there. Sign up with Apple, Google or your email; no code from anyone is needed.</p><p>Once you have finished setting up in the app, the console opens with the same account.</p><p><a href="/console/signin">Already have a Waldo account? Sign in</a></p>${legalLinks}`);

// Sign-up is open and starts in the app, where the agreements are accepted. Every address under the console's sign-up path,
// including an old invite link and the steps of the retired invite sign-up, answers with the pointer to the app; a form posted
// to an old step is sent there unread.
export const handleSignup = async (request: Request): Promise<Response> => {
  const response = request.method === 'POST'
    ? new Response(null, { status: 303, headers: { location: CONSOLE_SIGNUP_PATH, 'cache-control': 'no-store', 'referrer-policy': 'same-origin' } })
    : startInApp();
  response.headers.append('set-cookie', OLD_PROGRESS_COOKIE);
  return request.method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
};
