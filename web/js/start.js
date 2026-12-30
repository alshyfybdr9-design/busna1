// One app entry (stage 10): before sign-in, «وين تدرس؟» → «مدرسة» (this app) or «جامعة» → «طالب / طالبة»
// → the separate university app (its URL from web/config.js `universityUrl`, https only). The choice is
// kept on this device (localStorage busna.segment = school | uni-m | uni-f); it is not personal data and
// stays after sign-out. Signed-in users and deep links never see the chooser (app.js decides).
import { t } from './copy.js';
import { h } from './util.js';
import { icon, render } from './ui.js';
import { appConfig } from './supabase.js';

export const SEGMENT_KEY = 'busna.segment';
const SEGMENTS = new Set(['school', 'uni-m', 'uni-f']);
const T = t.added.start;

export function getSegment() {
  try {
    const v = localStorage.getItem(SEGMENT_KEY);
    return SEGMENTS.has(v) ? v : null;
  } catch { return null; }
}
export function setSegment(v) {
  try { if (SEGMENTS.has(v)) localStorage.setItem(SEGMENT_KEY, v); else localStorage.removeItem(SEGMENT_KEY); } catch { /* storage blocked */ }
}

/** The university app's address for this gender, or null when not configured / not https. */
export async function universityUrl(segment) {
  const cfg = await appConfig();
  const raw = typeof cfg.universityUrl === 'string' ? cfg.universityUrl.trim() : '';
  if (!raw || /YOUR-/.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    u.searchParams.set('g', segment === 'uni-f' ? 'f' : 'm');
    return u.href;
  } catch { return null; }
}

function brand() {
  // «ب» + «باصنا» (not the «للمدارس» lockup: this screen is for schools and universities)
  return h('div', { class: 'start__brand' }, h('img', { class: 'start__mark', src: 'assets/logo.svg', alt: '' }),
    h('span', { class: 'start__name' }, t.app.short));
}

function choice(iconName, title, hint, value, onPick) {
  const b = h('button', { class: 'start-choice', type: 'button', 'data-choice': value },
    h('span', { class: 'start-choice__icon', 'aria-hidden': 'true' }, icon(iconName)),
    h('span', { class: 'start-choice__text' },
      h('span', { class: 'start-choice__title' }, title),
      hint ? h('span', { class: 'start-choice__hint' }, hint) : null),
    h('span', { class: 'start-choice__chevron', 'aria-hidden': 'true' }, icon('i-chevron-forward')));
  b.addEventListener('click', () => onPick(value, b));
  return b;
}

/** «وين تدرس؟» */
export function viewStart() {
  const title = h('h1', { class: 'text-large-title', tabindex: '-1' }, T.title);
  render(h('main', { class: 'page start', 'data-start': 'segment' },
    h('div', { class: 'stack stack--xl' },
      brand(),
      h('div', { class: 'stack stack--sm' }, title, h('p', { class: 'text-callout text-secondary' }, T.body)),
      h('div', { class: 'stack stack--md', role: 'group', 'aria-label': T.title },
        choice('i-school', T.school, T.schoolHint, 'school', () => { setSegment('school'); location.hash = '#/signin'; }),
        choice('i-users', T.uni, T.uniHint, 'uni', () => { location.hash = '#/start/uni'; })))));
  title.focus({ preventScroll: true });
}

/** «أنت طالب ولا طالبة؟» → the university app (or «يوصل قريب» when it has no address yet). */
export function viewUniGender() {
  const title = h('h1', { class: 'text-large-title', tabindex: '-1' }, T.genderTitle);
  const status = h('div', { 'aria-live': 'polite' });
  const pick = async (seg, btn) => {
    setSegment(seg);
    btn.setAttribute('aria-busy', 'true');
    const url = await universityUrl(seg);
    btn.removeAttribute('aria-busy');
    if (url) {
      status.replaceChildren(h('p', { class: 'text-callout text-secondary' }, T.opening));
      location.assign(url);
      return;
    }
    viewUniSoon();
  };
  const back = h('a', { class: 'btn btn--plain btn--sm', href: '#/start' }, icon('i-chevron-back'), h('span', {}, T.back));
  render(h('main', { class: 'page start', 'data-start': 'gender' },
    h('div', { class: 'stack stack--xl' },
      h('div', {}, back),
      brand(),
      title,
      h('div', { class: 'stack stack--md', role: 'group', 'aria-label': T.genderTitle },
        choice('i-user', T.male, null, 'uni-m', pick),
        choice('i-user', T.female, null, 'uni-f', pick)),
      status)));
  title.focus({ preventScroll: true });
}

/** No university address configured yet: a calm note, never a fake link. */
export function viewUniSoon() {
  const change = h('button', { class: 'btn btn--secondary btn--block', type: 'button', 'data-change-segment': '' }, T.changeChoice);
  change.addEventListener('click', () => { setSegment(null); location.hash = '#/start'; });
  const title = h('h1', { class: 'empty__title', tabindex: '-1' }, T.soonTitle);
  render(h('main', { class: 'page start', 'data-start': 'soon' },
    h('div', { class: 'stack stack--xl' },
      brand(),
      h('div', { class: 'empty' }, h('span', { class: 'empty__icon' }, icon('i-clock')), title,
        h('p', { class: 'empty__text' }, T.soonBody)),
      change)));
  title.focus({ preventScroll: true });
}

/** «مو مدرسة؟ غيّر» under the sign-in form. */
export function changeSegmentLink() {
  const a = h('a', { class: 'btn btn--plain btn--sm', href: '#/start', 'data-change-segment': '' }, T.changeLink);
  a.addEventListener('click', () => setSegment(null));
  return a;
}
