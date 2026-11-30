import { describe, expect, it } from 'vitest';
import { challengeHost } from '../src/channels/general-browser-observation';

describe('the bot-verification host fence', () => {
  it.each([
    'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc',
    'https://www.google.com/recaptcha/api2/anchor?k=fixture',
    'https://www.recaptcha.net/recaptcha/api2/bframe',
    'https://newassets.hcaptcha.com/captcha/v1/fixture/static/hcaptcha.html',
    'https://hcaptcha.com/checkcaptcha/fixture',
    'https://geo.captcha-delivery.com/captcha/?initialCid=fixture',
    'https://client-api.arkoselabs.com/fc/gc/?token=fixture',
  ])('refuses acting on %s', (url) => expect(challengeHost(url)).toBe(true));

  it.each([
    'https://www.google.com/search?q=recaptcha',
    'https://public-pages.fixture.invalid/recaptcha/api2/anchor',
    'https://notcloudflare.com/challenges.cloudflare.com',
    'https://hcaptcha.com.fixture.invalid/',
    'https://www.cloudflare.com/products/turnstile/',
    'not a url',
  ])('lets %s through', (url) => expect(challengeHost(url)).toBe(false));
});
