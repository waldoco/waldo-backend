// Trusted observation code; page content supplies evidence, never owner authority.
export type GeneralSelectOption = Readonly<{ value: string; label: string; disabled: boolean; selected: boolean }>;
export type GeneralElement = Readonly<{ selector: string; tag: string; role: string; name: string; href: string; value: string; type: string; disabled: boolean; selected: boolean; checked: boolean; inForm: boolean; formMethod?: string; formAction?: string; editable?: boolean; readOnly?: boolean; secret?:boolean; challenge?: true; options?: readonly GeneralSelectOption[] }>;
export type GeneralPageState = Readonly<{ url: string; title: string; text: string; width: number; height: number; scrollX: number; scrollY: number; elements: readonly GeneralElement[]; challenge?: true }>;
// Typed page facts the model decides on. Their meaning is structural (a password field, a known challenge widget
// or Cloudflare's mitigation header), never a reading of the page's words.
export type GeneralPageSignal = 'password_field' | 'verification_challenge';
export type GeneralObservation = Readonly<{ revision: string; tab_ref: string; url: string; title: string; text: string; viewport: Readonly<{ width: number; height: number }>; accessibility_snapshot?: string; page_signals?: readonly GeneralPageSignal[]; image_omitted?: 'oversize'; elements: readonly Readonly<{ ref: string; role: string; name: string; tag: string; disabled: boolean; checked?: boolean; options?: readonly GeneralSelectOption[] }>[]; tabs: readonly Readonly<{ ref: string; url: string; title: string }>[] }>;
export type GeneralSnapshot = Readonly<{ ownerId: string; sessionId: string; generation: number; targetId: string; digest: string; state: GeneralPageState; observation: GeneralObservation; image?: Readonly<{ mime_type: 'image/png' | 'image/jpeg'; bytes: Uint8Array }> }>;
export type GeneralActionSnapshot = Omit<GeneralSnapshot, 'image'>;

// Host-authored page evaluation. No script/code is accepted from a model argument.
export function generalPageState(): GeneralPageState {
  const root: any = globalThis;
  const document = root.document;
  const elements: GeneralElement[] = [];
  // The common bot-verification vendors' widgets: Cloudflare Turnstile and its interstitial, reCAPTCHA, hCaptcha, DataDome,
  // PerimeterX and Arkose. Kept inline: this function runs inside the page.
  const widgets = 'iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #challenge-form, .g-recaptcha, iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"], .h-captcha, iframe[src*="hcaptcha.com"], iframe[src*="captcha-delivery.com"], #px-captcha, iframe[src*="arkoselabs.com"]';
  // Open shadow roots participate in the same trusted observation; closed roots
  // remain opaque. CSS paths follow shadow hosts for Playwright's native locator.
  const roots = [document], nodes: any[] = [];
  for (let index=0;index<roots.length;index++) for (const node of roots[index].querySelectorAll('*')) {
    if(node.shadowRoot) roots.push(node.shadowRoot);
    if(node.matches('a,button,input,textarea,select,[role],[contenteditable="true"]')) nodes.push(node);
  }
  for (const node of nodes) {
    const box = node.getBoundingClientRect(), style = root.getComputedStyle(node);
    if (!box.width || !box.height || style.visibility === 'hidden' || style.display === 'none') continue;
    const tag = String(node.tagName).toLowerCase(), type = String(node.type ?? '');
    const secret=type==='password'||String(node.getAttribute('autocomplete')??'').toLowerCase().split(/\s+/).includes('one-time-code');
    // Keep page evaluation self-contained after esbuild's keepNames transform;
    // a named nested function would reference a host-only __name helper.
    const parts: string[] = [];
    let ancestor = node;
    while (ancestor && ancestor.nodeType === 1) {
      const ancestorTag = String(ancestor.tagName).toLowerCase();
      const siblings = ancestor.parentNode?.children ? Array.from(ancestor.parentNode.children).filter((item: any) => item.tagName === ancestor.tagName) : [ancestor];
      parts.unshift(`${ancestorTag}:nth-of-type(${siblings.indexOf(ancestor) + 1})`);
      ancestor = ancestor.parentElement ?? ancestor.getRootNode().host;
    }
    const labels = node.labels ? Array.from(node.labels).map((label: any) => label.innerText).join(' ') : '';
    const labelled = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id: string) => node.getRootNode().getElementById(id)?.textContent ?? '').join(' ');
    const name = node.getAttribute('aria-label') || labelled || labels || node.innerText || node.getAttribute('placeholder') || node.getAttribute('title') || '';
    let nativeRole=tag;
    if(tag==='a' && node.hasAttribute('href')) nativeRole='link';
    else if(tag==='button' || tag==='input' && ['button','submit','reset','image'].includes(type)) nativeRole='button';
    else if(tag==='select') nativeRole=node.multiple || node.size>1?'listbox':'combobox';
    else if(tag==='input' && ['checkbox','radio'].includes(type)) nativeRole=type;
    else if(tag==='input' && type==='number') nativeRole='spinbutton';
    else if(tag==='input' && type==='range') nativeRole='slider';
    else if(['input','textarea'].includes(tag) || node.isContentEditable) nativeRole='textbox';
    const role=node.getAttribute('role') || nativeRole;
    // What submitting from this control would send: a submit button's own formmethod/formaction, otherwise the form's
    // default button's (implicit submission from Enter), otherwise the form's. The browser resolves the action URL.
    const form = node.form;
    const submitter: any = form ? [node, ...Array.from(form.elements)].find((item: any) => item.tagName === 'BUTTON' ? !['button', 'reset'].includes(String(item.type)) : item.tagName === 'INPUT' && ['submit', 'image'].includes(String(item.type))) : undefined;
    const submission = form ? { formMethod: String(submitter?.hasAttribute('formmethod') ? submitter.formMethod : form.method).toLowerCase(), formAction: String(submitter?.hasAttribute('formaction') ? submitter.formAction : form.action) } : {};
    const options = tag === 'select' ? Array.from(node.options).map((option: any) => ({ value: String(option.value), label: String(option.label), disabled: Boolean(option.disabled || option.parentElement?.disabled), selected: Boolean(option.selected) })) : undefined;
    elements.push({ selector: parts.join(' > '), tag, role, name, href: tag === 'a' ? node.href : '', value: secret || type === 'file' ? '' : String(node.value ?? ''), type, ...(secret?{secret:true}:{}),...(node.closest(widgets)?{challenge:true as const}:{}), disabled: Boolean(node.disabled || node.matches(':disabled') || node.getAttribute('aria-disabled')==='true'), selected: Boolean(node.selected), checked: Boolean(node.checked), inForm: Boolean(node.form), ...submission, editable:Boolean(node.isContentEditable), readOnly:Boolean(node.readOnly || node.getAttribute('aria-readonly')==='true'), ...(options ? { options } : {}) });
  }
  // Invisible reCAPTCHA/hCaptcha sit on ordinary pages and ask nothing of anyone, so a zero-size, hidden or
  // invisible-mode widget is not a challenge.
  const challenge = Array.from(document.querySelectorAll(widgets)).some((node: any) => {
    const box = node.getBoundingClientRect(), style = root.getComputedStyle(node), src = String(node.getAttribute('src') ?? '');
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && node.getAttribute('data-size') !== 'invisible' && !src.includes('size=invisible') && !src.includes('checkbox-invisible');
  });
  return { url: root.location.href, title: document.title, text: document.body?.innerText ?? '', width: root.innerWidth, height: root.innerHeight, scrollX: root.scrollX, scrollY: root.scrollY, elements, ...(challenge ? { challenge: true as const } : {}) };
}

// fence: bot verification. A page served by a verification vendor is the widget itself (a challenge frame opened as
// a page); the browser never acts on one. Passing a CAPTCHA is the owner's to do.
const CHALLENGE_HOSTS = ['challenges.cloudflare.com', 'hcaptcha.com', 'captcha-delivery.com', 'arkoselabs.com', 'funcaptcha.com'];
const RECAPTCHA_HOSTS = ['google.com', 'recaptcha.net', 'gstatic.com'];
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
export const challengeHost = (url: string): boolean => {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  const host = parsed.hostname.toLowerCase();
  return CHALLENGE_HOSTS.some(domain => under(host, domain)) ||
    (RECAPTCHA_HOSTS.some(domain => under(host, domain)) && parsed.pathname.startsWith('/recaptcha/'));
};

export async function generalDigest(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
}
