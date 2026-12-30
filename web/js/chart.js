// Small hand-written charts (stage 9): no library, no inline style attributes (CSP 'self'), colours from
// tokens through classes (web/css/components.css «charts (code team, stage 9)»).
//   barChart(opts)   vertical bars, one or two series; time runs right → left (RTL); value labels on top
//   stackedBar(opts) one horizontal stacked bar with a legend of counts
// Both: role="img" with a summary aria-label, plus a visually hidden table with every number.
import { h } from './util.js';

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const k of kids) if (k != null) el.append(k);
  return el;
};
const sum = (a) => a.reduce((x, n) => x + n, 0);
// rough text width (px) for deciding whether a value label fits above its bar
const textWidth = (s, px) => String(s).length * px * 0.58;

function hiddenTable(caption, head, rows) {
  return h('table', { class: 'visually-hidden' },
    h('caption', {}, caption),
    h('thead', {}, h('tr', {}, ...head.map((x) => h('th', { scope: 'col' }, x)))),
    h('tbody', {}, ...rows.map((r) => h('tr', {}, h('th', { scope: 'row' }, r[0]), ...r.slice(1).map((x) => h('td', {}, x))))));
}

function legend(items) {
  return h('ul', { class: 'chart__legend' }, ...items.map((x) => h('li', { class: 'chart__key' },
    h('span', { class: `chart__swatch chart__swatch--${x.tone}`, 'aria-hidden': 'true' }),
    h('span', {}, x.label), x.value != null ? h('span', { class: 'chart__key-value num' }, x.value) : null)));
}

/**
 * barChart({ label, caption, series: [{ key, label, tone }], rows: [{ label, full, values: {key: n}, current, empty }],
 *            format(n) -> string (value labels and the table), short(n) -> string (label when the full one does not fit),
 *            emptyText, height })
 * rows are oldest first; the oldest is drawn on the right (RTL). tone: primary | soft | gray.
 */
export function barChart({ label, caption, series, rows, format = String, short = null, unit = null, emptyText, height = 168 }) {
  const fig = h('figure', { class: 'chart' });
  const total = sum(rows.map((r) => sum(series.map((s) => r.values[s.key] || 0))));
  if (!total) {
    fig.append(h('p', { class: 'chart__empty' }, emptyText));
    return fig;
  }
  const box = h('div', { class: 'chart__plot', role: 'img', 'aria-label': label });
  const unitNote = unit ? h('p', { class: 'chart__unit', hidden: true }, unit) : null;
  box.style.minBlockSize = `${height + 40}px`;   // CSSOM (not a style attribute): no jump before the first draw
  fig.append(box);
  if (unitNote) fig.append(unitNote);
  if (series.length > 1) fig.append(legend(series));
  fig.append(hiddenTable(caption, ['', ...series.map((s) => s.label)], rows.map((r) => [r.full || r.label, ...series.map((s) => format(r.values[s.key] || 0))])));

  const max = Math.max(...rows.flatMap((r) => series.map((s) => r.values[s.key] || 0)));
  const TOP = 18;     // room for value labels
  const AXIS = 22;    // room for the labels under the bars
  let lastW = 0;
  const draw = () => {
    const W = Math.floor(box.clientWidth);
    if (!W || W === lastW) return;
    lastW = W;
    const n = rows.length;
    const slot = W / n;
    const group = Math.min(slot * (series.length > 1 ? 0.78 : 0.62), series.length > 1 ? 40 : 44);
    const gap = series.length > 1 ? 2 : 0;
    const bw = (group - gap * (series.length - 1)) / series.length;
    const plotH = height;
    const fs = series.length > 1 ? 9 : 11;
    // one label style for the whole chart: the full one («350 ر.س») if every label fits, else the short one
    const room1 = series.length > 1 ? bw + gap + 6 : slot - 4;
    const useShort = !!short && rows.some((r) => !r.empty && series.some((s) => textWidth(format(r.values[s.key] || 0), fs) > room1));
    if (unitNote) unitNote.hidden = !useShort;
    const root = svg('svg', { class: 'chart__svg', width: W, height: TOP + plotH + AXIS, viewBox: `0 0 ${W} ${TOP + plotH + AXIS}`, 'aria-hidden': 'true', focusable: 'false' });
    root.append(svg('line', { class: 'chart__base', x1: 0, x2: W, y1: TOP + plotH + 0.5, y2: TOP + plotH + 0.5 }));
    rows.forEach((r, i) => {
      const cx = W - (i + 0.5) * slot;          // RTL: the oldest on the right
      series.forEach((s, j) => {
        const v = r.values[s.key] || 0;
        const x = cx + group / 2 - (j + 1) * bw - j * gap;   // the first series on the right of its group
        const bh = max ? Math.round((v / max) * (plotH - 4)) : 0;
        if (v > 0) {
          root.append(svg('rect', { class: `chart__bar chart__bar--${s.tone}${r.current && s.tone === 'soft' ? ' chart__bar--current' : ''}`,
            x: x.toFixed(1), y: TOP + plotH - bh, width: Math.max(bw, 1).toFixed(1), height: bh, rx: Math.min(3, bw / 2) }));
        }
        if (!r.empty && (v > 0 || series.length === 1)) {
          const text = useShort ? short(v) : format(v);
          if (textWidth(text, fs) <= room1) {
            root.append(svg('text', { class: `chart__value${r.current ? ' chart__value--current' : ''}`, x: (x + bw / 2).toFixed(1),
              y: TOP + plotH - bh - 4, 'text-anchor': 'middle', 'font-size': fs }, text));
          }
        }
      });
      root.append(svg('text', { class: `chart__axis${r.current ? ' chart__axis--current' : ''}`, x: cx.toFixed(1), y: TOP + plotH + 16,
        'text-anchor': 'middle', 'font-size': 11 }, r.label));
    });
    box.replaceChildren(root);
  };
  new ResizeObserver(draw).observe(box);
  queueMicrotask(draw);
  return fig;
}

/**
 * stackedBar({ label, caption, segments: [{ key, label, value, tone }], format(n), emptyText })
 * tone: primary | soft | gray | danger | warning | neutral
 */
export function stackedBar({ label, caption, segments, format = String, emptyText }) {
  const fig = h('figure', { class: 'chart' });
  const total = sum(segments.map((s) => s.value));
  if (!total) {
    fig.append(h('p', { class: 'chart__empty' }, emptyText));
    return fig;
  }
  const bar = h('div', { class: 'stackbar', role: 'img', 'aria-label': label });
  for (const s of segments) {
    if (!s.value) continue;
    const seg = h('span', { class: `stackbar__seg chart__swatch--${s.tone}` });
    seg.style.flexGrow = String(s.value);   // CSSOM, not a style attribute (CSP)
    bar.append(seg);
  }
  fig.append(bar, legend(segments.map((s) => ({ ...s, value: format(s.value) }))),
    hiddenTable(caption, ['', caption], segments.map((s) => [s.label, format(s.value)])));
  return fig;
}

// ------------------------------------------------------------- labels (Riyadh, Western digits)
const MONTH = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { month: 'long', timeZone: 'UTC' });
const MONTH_YEAR = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const DAY_FULL = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
/** '2026-12' → { label: 'ديسمبر', full: 'ديسمبر 2026' } */
export const monthLabel = (ym) => {
  const d = new Date(`${ym}-15T00:00:00Z`);
  return { label: MONTH.format(d), full: MONTH_YEAR.format(d) };
};
/** '2026-12-30' → { label: '30', full: 'الأربعاء 30 ديسمبر' } */
export const dayLabel = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return { label: String(d.getUTCDate()), full: DAY_FULL.format(d) };
};
