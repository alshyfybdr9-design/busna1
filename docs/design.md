# باصنا للمدارس: design system

Owner: Design team. Plain CSS, no framework, no build step. Apple-like, Arabic RTL, mobile first.
Live reference: `web/design-gallery.html` shows every component in light and dark. Serve it over http (see "Icons" for why).

**Hard rules:** no gradients anywhere (including shimmer skeletons), and no green. "On the bus", "arrived", "paid" and "done" all use blue. Never show a status by color alone: always add an icon and text.

---

## 1. Setup

```html
<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#F2F2F7" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">
  <link rel="icon" href="assets/app-icon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="assets/apple-touch-icon.png">
  <link rel="stylesheet" href="css/tokens.css">
  <link rel="stylesheet" href="css/base.css">
  <link rel="stylesheet" href="css/components.css">
</head>
<body class="has-tabbar"> <!-- has-tabbar only on screens with the parent tab bar -->
```

Load order matters: `tokens.css`, then `base.css`, then `components.css`. Do not load `css/gallery.css` in the app.

**Theme:** follows the system. To force a theme, set `document.documentElement.dataset.theme = "light" | "dark"`. Remove the attribute to go back to the system theme.

**Direction:** all CSS uses logical properties (`margin-inline-start`, `inset-inline-end`, `padding-block`...). Never write `left` or `right` in screen CSS. In RTL, "start" is the right side.

---

## 2. Tokens (`web/css/tokens.css`)

### Colors

| Token | Light | Dark | Use |
|---|---|---|---|
| `--color-bg` | #F2F2F7 | #000000 | Page background |
| `--color-card` | #FFFFFF | #1C1C1E | Cards, lists, sheets |
| `--color-card-elevated` | #FFFFFF | #2C2C2E | Dialogs |
| `--color-fill` | #E9E9EE | #2C2C2E | Neutral controls: segmented track, neutral button, skeleton |
| `--color-fill-strong` | #D9D9DF | #3A3A3C | Pressed fill, switch off |
| `--color-border` | #E5E5EA | #38383A | Hairlines, separators |
| `--color-border-strong` | #C7C7CC | #48484A | Input borders |
| `--color-text` | #1D1D1F | #F5F5F7 | Main text |
| `--color-text-secondary` | #66666B | #A1A1A6 | Secondary text (AA on bg and card) |
| `--color-text-tertiary` | #6E6E73 | #8E8E93 | Placeholders, chevrons |
| `--color-primary` | #0071E3 | #0A6FE0 | **Fills only**: primary button, active states |
| `--color-on-primary` | #FFFFFF | #FFFFFF | Text on primary |
| `--color-primary-soft` | #E8F2FD | #0A2A4A | Soft blue background |
| `--color-on-primary-soft` | #0058B0 | #6CB4FF | Text on soft blue |
| `--color-primary-text` | #0058B0 | #6CB4FF | Blue text or icons on any surface |
| `--color-link` | #0058B0 | #6CB4FF | Links, plain buttons |
| `--color-danger` | #C4281C | #FF6961 | Danger text and icons |
| `--color-danger-fill` | #C4281C | #D93A2E | Filled danger buttons (white text passes AA) |
| `--color-danger-soft` / `--color-on-danger-soft` | #FBEAE8 / #B0241A | #3B1512 / #FF8A84 | Soft danger |
| `--color-warning-soft` / `--color-on-warning-soft` | #FFF4DE / #7A4F00 | #3A2A08 / #FFC56B | Delays, due payments |
| `--color-warning-icon` | #C27C00 | #FFB340 | Warning icons |
| `--color-neutral-soft` / `--color-on-neutral-soft` | #E9E9EE / #55555A | #2C2C2E / #A1A1A6 | Neutral statuses |
| `--color-bar-bg` | rgba(249,249,251,.78) | rgba(22,22,24,.78) | Translucent bars |
| `--color-overlay` | rgba(0,0,0,.40) | rgba(0,0,0,.60) | Dialog backdrop |
| `--color-map-bg` / `--color-map-road` | #E6E9EF / #FFFFFF | #1A1D22 / #30343C | Map placeholder before tiles load |
| `--avatar-1..5-bg` / `-fg` | blue, indigo, purple, pink, orange | dark versions | Child initials |

**Contrast rule:** `#0071E3` is only 4.2:1 on the grey page background, so never use `--color-primary` for small text. Use `--color-primary-text` or `--color-link` instead. Every text pair in the gallery passes WCAG AA in both themes, and with forced `data-theme` too. This was checked with an automated script.

### Type (system font, tuned for Arabic)

`--font-sans: -apple-system, BlinkMacSystemFont, "SF Arabic", "SF Pro Text", "IBM Plex Sans Arabic", "Segoe UI", "Noto Sans Arabic", Tahoma, system-ui, sans-serif`. No web fonts are downloaded. IBM Plex Sans Arabic is only used if it is already installed.

| Token | Size | Class |
|---|---|---|
| `--text-large-title` | 32px, line-height 1.3, bold | `.text-large-title` |
| `--text-title-1` | 26px bold | `.text-title-1` |
| `--text-title-2` | 22px bold | `.text-title-2` |
| `--text-title-3` | 19px semibold | `.text-title-3` |
| `--text-headline` | 17px semibold | `.text-headline` |
| `--text-body` | 17px, line-height 1.6 | `.text-body` (default) |
| `--text-callout` | 16px | `.text-callout` |
| `--text-subhead` | 15px | `.text-subhead` |
| `--text-footnote` | 13px | `.text-footnote` |
| `--text-caption` | 12px, **the smallest size allowed** | `.text-caption` |

Colour helpers: `.text-secondary`, `.text-tertiary`, `.text-primary`, `.text-danger`. Alignment helpers: `.text-center`, `.text-start`, `.text-end`. Weight helpers: `.weight-semibold`, `.weight-bold`.

**Numbers:** use Western digits (0-9) for times, amounts and counts in the UI. Add `.num` (tabular digits) to values that update live so they don't jump. Wrap phone numbers, plates and codes in `.ltr` (`<span class="ltr num">05X XXX 4821</span>`).

### Spacing, radius, size, shadow, z-index, motion

- Spacing (4pt grid): `--space-1` 4, `-2` 8, `-3` 12, `-4` 16, `-5` 20, `-6` 24, `-7` 32, `-8` 40, `-9` 48, `-10` 64. `--gutter` is 16px on phones and 24px from 768px up.
- Radius: `--radius-input` 12, `--radius-button` 14, `--radius-md` 16 (banners, toasts), `--radius-card` 20, `--radius-sheet` 28, `--radius-pill`.
- Sizes: `--tap-min` 44, `--button-height` 50, `--input-height` 50, `--topbar-height` 52, `--tabbar-height` 56, `--icon-size` 24.
- Shadows (very light): `--shadow-1` for cards, `--shadow-2` for floating controls, `--shadow-3` for dialogs and toasts. In dark mode they become a faint hairline.
- Z-index: `--z-sticky` 10, `--z-map-controls` 50, `--z-bar` 100, `--z-sheet` 200, `--z-overlay` 300, `--z-dialog` 310, `--z-toast` 400, `--z-offline` 450.
- Safe areas: `--safe-top`, `--safe-right`, `--safe-bottom`, `--safe-left` (need `viewport-fit=cover`).
- Motion: `--dur-fast` 120ms, `--dur` 220ms, `--dur-slow` 380ms, `--ease-out`, `--ease-in-out`, `--ease-sheet`. With `prefers-reduced-motion: reduce`, all durations become close to zero and looping animations stop.

---

## 3. Layout rules

- **Page:** `<main class="page">` gives a centred column of up to 640px with gutters and safe areas. The company dashboard uses `<main class="page page--wide">` (up to 1200px).
- **Vertical rhythm:** 16px between cards (`.stack`). 24px between sections (`.stack--lg`, `.section-title`, `.list-group`). 8–12px inside a card between related lines (`.stack--sm`, `.stack--md`).
- **Card padding:** 16px (`.card`), or 20px for hero cards (`.card--lg`).
- **Utility classes:** `.stack` (with `--xs`, `--sm`, `--md`, `--lg`, `--xl`), `.cluster` (wrapping row), `.row` and `.row--between`, `.grow`, `.grid`, `.grid--2`, `.grid--auto`, `.truncate`, `.visually-hidden`, `.divider`, `.section-title`.
- **Tap targets:** everything tappable is at least 44×44. `.btn--sm` is 44px high and chips extend their hit area. Don't put two tappable things closer than 8px.
- **Screen roles:**
  - Parent: large top bar plus bottom tab bar.
  - Driver and attendant: compact top bar, no tab bar, big buttons. The emergency button is always visible on the active trip screen.
  - Company owner: compact top bar plus `.toptabs`, never a side menu.
  - Platform owner: same as the company owner.

```html
<section>
  <h2 class="section-title">أطفالي <a href="#/children">الكل</a></h2>
  <div class="stack"> …cards… </div>
</section>
```

---

## 4. Components (`web/css/components.css`)

### Icons (`web/assets/icons.svg`)

```html
<svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-bus"></use></svg>
```

Available icons: `i-bus i-child i-pin i-bell i-chat i-card i-calendar i-settings i-check i-check-circle i-x i-minus i-plus i-chevron-forward (alias i-chevron) i-chevron-back i-chevron-down i-phone i-alert i-info i-home i-school i-qr i-user i-users i-user-check i-logout i-clock i-wifi-off i-refresh i-shield i-lock i-medical i-route i-locate i-search i-more i-megaphone i-chart i-play i-stop`.

- Size modifiers: `.icon--sm` 18, `.icon--md` 20, default 24, `.icon--lg` 28, `.icon--xl` 40. All icons use `currentColor`.
- **RTL direction:**
  - `i-chevron-forward` points left (the "go into" direction in Arabic). Use it for list rows.
  - `i-chevron-back` points right. Use it for the back button.
  - On an LTR page, add `.icon--dir` to these so they flip.
  - `i-logout` is drawn LTR. Add `.icon--mirror` in RTL.
- An icon-only button needs an `aria-label`. Decorative icons get `aria-hidden="true"`.
- External `<use href="assets/icons.svg#…">` works only over http(s) from the same origin, not from `file://`. The service worker must precache `assets/icons.svg`.

### Top bar

```html
<!-- Large title (parent main tabs). JS adds .is-scrolled when the large title scrolls away. -->
<header class="topbar topbar--large">
  <div class="topbar__row">
    <div class="topbar__lead"></div>
    <h1 class="topbar__title" aria-hidden="true">أطفالي</h1>
    <div class="topbar__trail">
      <button class="topbar__btn" aria-label="الإشعارات"><svg class="icon"><use href="assets/icons.svg#i-bell"/></svg></button>
    </div>
  </div>
  <div class="topbar__large">
    <h1 class="topbar__large-title">أطفالي</h1>
    <p class="topbar__subtitle">الأحد ١٢ جمادى الآخرة</p>
  </div>
</header>

<!-- Compact (inner screens, driver, dashboard) -->
<header class="topbar topbar--compact">
  <div class="topbar__row">
    <div class="topbar__lead">
      <a class="topbar__btn topbar__btn--back" href="#/"><svg class="icon"><use href="assets/icons.svg#i-chevron-back"/></svg><span>رجوع</span></a>
    </div>
    <h1 class="topbar__title">سجل الركوب</h1>
    <div class="topbar__trail"></div>
  </div>
</header>
```

- The top bar is sticky, translucent (`backdrop-filter` blur), and respects the safe area.
- `.topbar__lead` is the right side in RTL and holds the back button. `.topbar__trail` is the left side and holds actions, at most 2.
- To toggle `.is-scrolled`, use an `IntersectionObserver` on `.topbar__large`, or `scrollY > 8`.

### Tab bar (parent, bottom)

```html
<nav class="tabbar" aria-label="التنقل الرئيسي">
  <a class="tabbar__item" href="#/" aria-current="page"><svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-home"/></svg><span>الرئيسية</span></a>
  <a class="tabbar__item" href="#/chat"><svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-chat"/></svg><span>الرسائل</span><span class="tabbar__badge">2</span></a>
</nav>
```

- Use 3–5 items. Mark the active item with `aria-current="page"`. Add `class="has-tabbar"` on `<body>` so the content and toasts clear the bar.

### Top tabs (company owner dashboard)

```html
<nav class="toptabs" aria-label="أقسام اللوحة">
  <div class="toptabs__list" role="tablist">
    <a class="toptabs__item" role="tab" aria-selected="true" href="#/owner">الرئيسية</a>
    <a class="toptabs__item" role="tab" aria-selected="false" href="#/owner/trips">الرحلات <span class="toptabs__count">8</span></a>
  </div>
</nav>
```

- The tabs sit directly under the compact top bar and stay sticky. They scroll sideways on phones.
- Suggested order: الرئيسية، الرحلات، الطلاب، المسارات، الباصات، الطاقم، المدفوعات، التقويم، الإعلانات، الرسائل، التقارير.

### Cards

```html
<article class="card">
  <div class="card__header"><div class="grow"><h3 class="card__title">رحلة الصباح</h3><p class="card__subtitle">٦:٣٠ ص · ١٤ طالب</p></div></div>
  …
  <div class="card__footer"><button class="btn btn--secondary">التفاصيل</button></div>
</article>
```

- Modifiers: `.card--flush` (no padding, for lists or images), `.card--lg` (20px padding), `.card--interactive` (the whole card is an `<a>`, with a pressed state).

### Grouped list (iOS inset grouped)

```html
<section class="list-group">
  <h2 class="list-group__header">الحساب</h2>
  <ul class="list">
    <li><a class="list-row" href="#/children">
      <span class="list-row__icon"><svg class="icon"><use href="assets/icons.svg#i-child"/></svg></span>
      <span class="list-row__body"><span class="list-row__title">أطفالي</span><span class="list-row__subtitle">٣ أطفال</span></span>
      <span class="list-row__value num">3</span>
      <svg class="icon list-row__chevron" aria-hidden="true"><use href="assets/icons.svg#i-chevron-forward"/></svg>
    </a></li>
  </ul>
  <p class="list-group__footer">ملاحظة قصيرة تحت المجموعة.</p>
</section>
```

- A row can be an `a`, a `button`, a `label` (for a switch) or a `div` (static).
- Separators are inset automatically after a `.list-row__icon` or `.avatar`.
- Icon tile variants: `.list-row__icon` (solid blue), `--soft`, `--neutral`, `--warning`, `--danger`.
- Row variants: `.list-row--tall` (68px, for rows with an avatar), `.list-row--danger` (logout or delete), `.list-row--action` (blue title).
- Only show a chevron when the row navigates.

### Buttons

```html
<button class="btn btn--primary btn--block">بدء الرحلة</button>
<button class="btn btn--secondary"><svg class="icon"><use href="assets/icons.svg#i-phone"/></svg><span>اتصال</span></button>
<button class="btn btn--plain">عرض الكل</button>
<button class="btn btn--danger btn--block">إنهاء الرحلة</button>
<button class="btn btn--secondary btn--icon" aria-label="اتصال"><svg class="icon"><use href="assets/icons.svg#i-phone"/></svg></button>
<button class="btn btn--primary" aria-busy="true">حفظ</button>   <!-- loading spinner -->
```

- Base: 50px high, 14px radius, semibold 17px. `.btn` without a modifier is the neutral grey button ("Cancel").
- Modifiers: `--primary`, `--secondary` (soft blue), `--plain`, `--danger`, `--danger-soft`, `--danger-plain`, `--block`, `--sm` (44px), `--icon` (44px circle), `--lg-icon` (50px circle).
- Layout: `.btn-row` (equal widths side by side) and `.btn-stack` (vertical).
- Disabled: use `disabled` or `aria-disabled="true"`.

**When to use which button:**

| Button | Use for | Examples |
|---|---|---|
| `--primary` | The one main action of the screen. **At most one per screen.** | متابعة، بدء الرحلة، ادفع، تأكيد |
| `--secondary` | Helpful actions next to the primary, or actions inside cards | اتصال، تتبع، تبليغ عن غياب |
| `--plain` | Low-weight actions and text links that look like buttons | عرض الكل، إعادة الإرسال، إلغاء in sheets |
| `.btn` (neutral) | Cancel or close next to a primary | إلغاء |
| `--danger` | Destructive or safety-critical action that the user confirms | إنهاء الرحلة، حذف، إرسال تنبيه الطوارئ (in the dialog) |
| `--danger-soft` / `--danger-plain` | Secondary destructive action | حذف طفل in a list, تسجيل الخروج |
| `.emergency` | **Driver's emergency button only** | طوارئ |

In a two-button row, put the primary on the **start side (right)**, by placing it first in the DOM.

### Emergency button (driver)

```html
<button class="emergency" data-holding style="--hold:.4"><svg class="icon"><use href="assets/icons.svg#i-alert"/></svg><span>طوارئ</span></button>
<p class="emergency__hint">اضغط مطولاً ٣ ثواني</p>
```

- `.emergency--round` gives a 132px circle.
- **Hold to confirm:** while the user presses, JS sets `data-holding` and updates `--hold` from 0 to 1, and the ring grows. After the hold, show the danger `.dialog`. Never send the alert on a single tap.

### Form fields

```html
<div class="field">            <!-- add .field--error, or set aria-invalid="true" on the control -->
  <label class="field__label" for="phone">رقم الجوال <span class="field__optional">(اختياري)</span></label>
  <div class="input-group">
    <span class="input-group__addon">+966</span>
    <input class="input" id="phone" type="tel" inputmode="numeric" autocomplete="tel-national" aria-describedby="phone-hint phone-err">
  </div>
  <p class="field__hint" id="phone-hint">نرسل لك رمز تحقق.</p>
  <p class="field__error" id="phone-err"><svg class="icon"><use href="assets/icons.svg#i-alert"/></svg><span>الرقم ناقص.</span></p>
</div>
<select class="select">…</select>
<textarea class="textarea"></textarea>
<input class="input input--ltr" type="tel">          <!-- LTR value, right aligned -->
<label class="check"><input type="checkbox"><span>أوافق…</span></label>
```

- The label always sits above the control. Don't use placeholders as labels.
- The error replaces the hint and appears only after the user leaves the field or submits.
- Font size is 17px, which avoids zoom on iOS.

### OTP code

```html
<div class="otp" role="group" aria-label="رمز التحقق">
  <input class="otp__cell" inputmode="numeric" autocomplete="one-time-code" maxlength="1" aria-label="الرقم ١">
  … ×6
</div>
```

- The direction is always LTR. Add `.otp--error` for a wrong code.
- JS needs to:
  - move focus to the next cell when a digit is typed,
  - split a pasted code across the cells,
  - normalize Arabic-Indic and Persian digits.

### Segmented control

```html
<div class="segmented" role="radiogroup" aria-label="الرحلة">
  <label class="segmented__item"><input type="radio" name="trip" value="am" checked><span>الذهاب</span></label>
  <label class="segmented__item"><input type="radio" name="trip" value="pm"><span>العودة</span></label>
</div>
```

- Use 2–4 options. No JS is needed for the look.

### Switch (blue when on)

```html
<label class="list-row"><span class="list-row__body"><span class="list-row__title">قرب وصول الباص</span></span>
  <span class="switch"><input type="checkbox" role="switch" checked><span class="switch__track"></span></span></label>
```

### Status pills, badges, chips

```html
<span class="status status--onboard"><svg class="icon"><use href="assets/icons.svg#i-bus"/></svg>في الباص</span>
<span class="status status--running"><span class="status__dot"></span>جارية الآن</span>
<span class="badge">3</span>   <!-- also .badge--primary, .badge--neutral -->
<div class="chips"><button class="chip" aria-pressed="true">الكل</button><button class="chip" aria-pressed="false">غائب</button></div>
```

**Status mapping (no green, always icon + text):**

| Group | Class | Look | Icon | Label (final, docs/ux.md §16.3) |
|---|---|---|---|---|
| Child | `status--waiting` | neutral grey | `i-clock` | بانتظار الباص |
| Child | `status--onboard` | **solid blue** (most important live state) | `i-bus` | في الباص |
| Child | `status--arrived` | soft blue | `i-check` | تم النزول (owner) / نزول في المدرسة or تم التسليم لـ… (parent) |
| Child | `status--missed` | soft red | `i-alert` | ما تم تسجيل الركوب («ما ركب» is only the crew's button) |
| Child | `status--absent` | outline grey | `i-minus` | غياب |
| Trip | `status--scheduled` | neutral | `i-calendar` | مجدولة (owner) / ما بدأت (crew) |
| Trip | `status--running` | solid blue + pulsing dot | `.status__dot` | جارية |
| Trip | `status--attention` | soft red | `i-alert` | تحتاج تصرّف |
| Trip | `status--done` | soft blue | `i-check` | انتهت |
| Trip | `status--cancelled` | outline grey | `i-x` | ملغاة |
| Trip | `status--delayed` (chip) | amber | `i-clock` | متأخرة |
| Payment | `status--due` | amber | `i-clock` | مستحقة |
| Payment | `status--overdue` | soft red | `i-alert` | متأخرة |
| Payment | `status--pending` | neutral grey | `i-clock` | قيد التأكيد |
| Payment | `status--paid` | soft blue | `i-check` | مدفوعة (only after the server confirms) |
| Payment | `status--cancelled` | outline grey | `i-x` | ملغاة |
| Payment | `status--refunded` | outline grey | `i-check` | مسترجعة |
| Payment | `status--refund` | amber | `i-alert` | تحتاج استرجاع (owner) |

No gendered forms (وصل/وصلت، غائب) are used in labels.

**Colour meaning:**
- Red is only for safety problems and money that is overdue.
- Amber is for delays.
- Blue is for normal and good states.
- Grey is for not started, absent or cancelled.

### Avatar (initials)

```html
<span class="avatar avatar--1">س</span>   <!-- sizes: --sm 32, default 44, --lg 64, --xl 88; colors --1..--5 -->
<span class="avatar-stack"><span class="avatar avatar--sm avatar--2">م</span>…</span>
```

- Pick the colour from a stable hash of the child id: `1 + (hash % 5)`.
- Show the first letter of the first name. Prefer initials over photos (collect as little data as possible).

### Child card (parent home)

```html
<article class="card child-card">                       <!-- add .child-card--alert when status is missed -->
  <div class="child-card__head">
    <span class="avatar avatar--1 avatar--lg">س</span>
    <div class="child-card__info"><h3 class="child-card__name">سارة</h3><p class="child-card__school">مدارس الأندلس الأهلية</p></div>
    <span class="status status--onboard"><svg class="icon"><use href="assets/icons.svg#i-bus"/></svg>في الباص</span>
  </div>
  <div class="child-card__next">
    <svg class="icon"><use href="assets/icons.svg#i-school"/></svg>
    <span class="child-card__next-label">الوصول المتوقع للمدرسة</span>
    <span class="child-card__next-time">6:58 ص</span>
  </div>
  <div class="child-card__actions">
    <a class="btn btn--primary" href="#/track">تتبع الباص</a>
    <button class="btn btn--secondary btn--icon btn--lg-icon" aria-label="اتصال بالمرافقة">…i-phone…</button>
  </div>
</article>
```

- Show "تتبع الباص" only while the trip is running (brief rule 4). Otherwise use a secondary action such as "تبليغ عن غياب".

### Timeline (history, trip stops)

```html
<p class="timeline-day">اليوم</p>
<ol class="timeline">
  <li class="timeline__item timeline__item--done">      <!-- --done | --current | --danger | --muted -->
    <span class="timeline__dot"><svg class="icon"><use href="assets/icons.svg#i-bus"/></svg></span>
    <div class="timeline__content"><p class="timeline__title">ركبت الباص</p><p class="timeline__meta">سجّلتها المرافقة نورة</p></div>
    <time class="timeline__time" datetime="2026-12-29T06:42+03:00">6:42 ص</time>
  </li>
</ol>
```

- The line runs on the start side (right in RTL).
- Item states:
  - Done items are solid blue and link to each other with a blue line.
  - The current item has a blue ring.
  - A missed boarding is red.
  - Future items are dashed and grey.
- For a handover, put "المستلم: name" in the meta line.

### Map screen + bottom sheet

```html
<div class="map-screen">
  <div class="map-screen__map" id="map"></div>
  <div class="map-screen__controls">
    <a class="map-fab" href="#/" aria-label="رجوع">…i-chevron-back…</a>
    <button class="map-fab" aria-label="توسيط على الباص">…i-locate…</button>
  </div>
  <section class="sheet" data-snap="half" aria-label="تفاصيل الرحلة">   <!-- data-snap: peek | half | full -->
    <span class="sheet__grabber" aria-hidden="true"></span>
    <div class="sheet__header"><h2 class="sheet__title">الباص في الطريق</h2>…</div>
    <div class="sheet__body">…</div>
  </section>
</div>
<!-- markers (HTML markers in the map library) -->
<span class="map-marker"><svg class="icon"><use href="assets/icons.svg#i-bus"/></svg></span>
<span class="map-marker map-marker--home">…i-home…</span>
<span class="map-marker map-marker--school">…i-school…</span>
<span class="map-marker map-marker--stop"></span>
```

**Layout rules:**
- The map fills the whole screen (`100dvh`). The sheet overlaps the bottom of the map with 28px top corners and a grabber.
- Sheet heights: `peek` is 34dvh, `half` is 62dvh (the default), and `full` is the full screen minus 64px. Set the map library's bottom padding to the current sheet height so the bus is never hidden under the sheet.
- Drag zone: the grabber plus the sheet header. Also give the sheet a real button or tap target to change its size, for keyboard and screen-reader users.
- Floating controls sit at the top, inside the safe area: back on the start side, recenter on the end side.
- The route line is `--color-primary`, 5–6px wide, with round caps. No dashed or gradient lines.
- With no live location (trip not running, or no permission), don't show the map. Show an `.empty` state instead.

### Banners (inline alerts)

```html
<div class="banner banner--info" role="status">
  <svg class="icon"><use href="assets/icons.svg#i-info"/></svg>
  <div class="banner__body"><p class="banner__title">الباص قريب</p><p class="banner__text">باقي ٣ دقائق.</p>
    <div class="banner__actions"><button class="btn btn--secondary btn--sm">تتبع</button></div></div>
  <button class="banner__close" aria-label="إغلاق">…i-x…</button>
</div>
```

| Class | When |
|---|---|
| `banner--info` | Bus near, general info |
| `banner--warning` | Delay, payment due soon |
| `banner--danger` | Child did not board, payment overdue. Use `role="alert"`. |
| `banner--critical` | **Child-safety blocks only**: trip can't end because a child is still on board, emergency sent. Solid red. Not dismissible. |

### Toast

```html
<div class="toast-region" aria-live="polite">
  <div class="toast" role="status"><svg class="icon"><use href="assets/icons.svg#i-check-circle"/></svg><span>تم تبليغ الغياب</span></div>
  <div class="toast toast--danger" role="status">…i-wifi-off…<span>ما قدرنا نحفظ.</span><button class="toast__action">إعادة</button></div>
</div>
```

- A toast appears above the tab bar (`.has-tabbar`) or at the bottom of the screen.
- It auto-hides after 4s. Add `.is-leaving`, then remove it on `animationend`.
- **Never use a toast for safety alerts.** Use a banner or dialog instead.

### Empty state

```html
<div class="empty">
  <span class="empty__icon"><svg class="icon"><use href="assets/icons.svg#i-child"/></svg></span>
  <p class="empty__title">ما أضفت أطفال بعد</p>
  <p class="empty__text">أضف طفلك عشان تتابع الباص.</p>
  <button class="btn btn--primary">إضافة طفل</button>
</div>
```

### Skeleton + spinner

```html
<div class="card" aria-busy="true" aria-label="جاري التحميل">
  <div class="row"><span class="skeleton skeleton--circle"></span><div class="grow"><span class="skeleton skeleton--title"></span><span class="skeleton skeleton--text skeleton--w-60"></span></div></div>
  <span class="skeleton skeleton--block"></span>
</div>
<span class="spinner" role="progressbar" aria-label="جاري التحميل"></span>
```

- The skeleton pulses its opacity. There is no shimmer gradient.

### Offline + sync

```html
<div class="offline-bar" role="status"><svg class="icon"><use href="assets/icons.svg#i-wifi-off"/></svg><span>أنت بدون إنترنت. بنرسل التغييرات أول ما يرجع الاتصال.</span></div>
<span class="sync-pill sync-pill--offline">…i-wifi-off… ٣ بانتظار الإرسال</span>
<span class="sync-pill sync-pill--syncing">…i-refresh… جاري المزامنة</span>
<span class="sync-pill">…i-check… تمت المزامنة</span>
```

- `.offline-bar` sticks under the top bar. Insert it right after `<header class="topbar">`.
- The driver and attendant screens show a `.sync-pill` in `.topbar__trail`. Use a `<button>`; the hit area is 44×44 (see "Additions for stage 3").

### Dialogs

```html
<dialog class="dialog" aria-labelledby="d1-title">
  <div class="dialog__body">
    <span class="dialog__icon dialog__icon--danger">…i-alert…</span>
    <p class="dialog__title" id="d1-title">إرسال تنبيه طوارئ؟</p>
    <p class="dialog__text">بنرسل موقع الباص للشركة فوراً.</p>
  </div>
  <div class="dialog__actions">
    <button class="btn btn--danger btn--block">إرسال التنبيه</button>
    <button class="btn btn--plain btn--block" value="cancel" formmethod="dialog">إلغاء</button>
  </div>
</dialog>

<dialog class="sheet-dialog">
  <span class="sheet__grabber" aria-hidden="true"></span>
  <div class="sheet__header"><h2 class="sheet__title">تبليغ عن غياب</h2><button class="btn btn--plain btn--sm">إلغاء</button></div>
  <div class="sheet__body">…</div>
</dialog>
```

- Open a dialog with `dialog.showModal()`. The backdrop uses `--color-overlay`.
- Use `.dialog` for confirmations, with at most 2 actions and the main action on top.
- Use `.sheet-dialog` for short forms and pickers.
- `.dialog--static` and `.sheet-dialog--static` are for the gallery only.

### Stat tiles + progress (dashboard)

```html
<div class="stats">
  <div class="stat">
    <div class="stat__head"><span class="stat__label">رحلات اليوم</span><span class="stat__icon">…i-bus…</span></div>
    <span class="stat__value">24</span>
    <span class="stat__meta">٨ جارية الآن</span>
  </div>
</div>
<div class="progress" role="progressbar" aria-valuenow="65" aria-valuemin="0" aria-valuemax="100"><span class="progress__bar" style="--value:65%"></span></div>
```

- `.stats` shows 2 columns on phones and 4 from 768px up.
- Variants: `.stat__icon--danger`, `.stat__icon--warning`, `.stat__meta--up` (blue), `.stat__meta--down` (red), `.stat__unit` (e.g. ر.س).
- The progress bar fills from the start side (right in RTL).
- Inline `style="--value:65%"` needs CSP `style-src` to allow inline styles. If Security forbids that, set the value from JS with `el.style.setProperty('--value', '65%')`. CSSOM changes are allowed under a strict CSP.

### Table (dashboard)

```html
<div class="table-wrap">
  <table class="table">
    <caption>رحلات اليوم</caption>
    <thead><tr><th scope="col">المسار</th><th scope="col">الحالة</th><th scope="col" class="num">الطلاب</th></tr></thead>
    <tbody><tr><td class="table__primary">الياسمين ١</td><td><span class="status status--running">…</span></td><td class="num">14/16</td></tr></tbody>
  </table>
</div>
```

- The table scrolls sideways on phones (min width 560px). The header is sticky.
- Number columns use `.num`, which aligns them to the end side.
- To show an avatar next to a name in a cell, use `.table__cell-user`.

### Misc

- `.kv`: a `<dl>` of key/value pairs inside a card (trip details).
- `.logo` (40px high) and `.logo--lg` (72px) are for `<img src="assets/logo.svg">` or `logo-lockup.svg`.

### Additions for stage 3 (crew follow-ups and owner dashboard)

All earlier class names still work. Everything below is in `components.css` section 26 and shown in the gallery: the crew section, the map note, the sync pills, and the full-width dashboard at the end of the page.

#### Map note: `.map-screen__note`

```html
<div class="banner banner--info map-screen__note" role="status">
  <svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-info"></use></svg>
  <div class="banner__body"><p class="banner__text">ما قدرنا نحمّل الخريطة…</p></div>
</div>
```

- Put it inside `.map-screen`, after `.map-screen__map`. It floats under the map controls, respects the safe area, and has a shadow.
- This replaces the JS positioning (`Object.assign(note.style, …)` in `parent.js`).

#### Segmented: disabled option

- Disable one option with `<input type="radio" disabled>` inside `.segmented__item`, or with `aria-disabled="true"` on the `.segmented__item`.
- Disable the whole control with `aria-disabled="true"` on `.segmented`.
- Disabled options are drawn at 40% opacity with a not-allowed cursor.

#### Crew sizes

| Class | Height | Use |
|---|---|---|
| `.btn--lg` | 56px | Crew secondary actions (ux.md: 56px) |
| `.btn--xl` | 64px, title-3 text, 26px icon | Crew main action at the bus door, e.g. «ركبت» |

```html
<button class="btn btn--primary btn--xl btn--block">…i-check… <span>ركبت سارة</span></button>
```

- These replace the `big(el, px)` CSSOM helper in `crew.js`.
- `.icon-line` is a line of text that starts with a small icon, which stays on the first line when the text wraps:

```html
<p class="icon-line text-subhead text-secondary"><svg class="icon">…i-medical…</svg><span>…</span></p>
```

- `.topbar__row--wide-trail` lets the title take the space left over when the trail is wide (sync pill plus emergency). It replaces `row.style.gridTemplateColumns`.

#### Fixed bottom action bar: `.action-bar`

```html
<body class="has-action-bar">              <!-- .has-action-bar--2 when the bar holds two stacked rows -->
…
<div class="action-bar">
  <div class="action-bar__inner">          <!-- centred, max 640px, vertical gap 8px -->
    <div class="action-bar__row">          <!-- optional: side-by-side buttons; primary first = right -->
      <button class="btn btn--primary btn--xl">ركبت</button>
      <button class="btn btn--secondary btn--xl">ما ركبت</button>
    </div>
    <p class="action-bar__note">تقدر تتراجع خلال ١٠ ثواني.</p>
  </div>
</div>
```

- The bar is fixed to the bottom and translucent with blur. It respects the safe areas, including the home indicator.
- `.has-action-bar` pads `.page` and lifts `.toast-region` above the bar. This replaces `bottomBar()`'s inline styles and `liftToasts()`.
- Height: the default is `--action-bar-space` of 96px. Use `.has-action-bar--2` for 168px. For any other height, set the property from JS: `document.body.style.setProperty('--action-bar-space', '…px')`.

#### Sync pill: 44px tap target

- The visual stays 30px high. A transparent `::before` extends the hit area to at least 44×44 (measured at 44×44).
- Use a `<button class="sync-pill">`.
- `.sync-pill--compact` (or the existing `data-compact` attribute) shows the icon only, or the icon plus a count: `…icon…<span aria-hidden="true">3</span>`. Keep the full state in `aria-label`.
- `white-space: nowrap` is now built in, so the JS `pill.style.whiteSpace` can be dropped.

#### Owner dashboard (phone first, desktop from 1024px)

**Header: top bar plus tabs in one sticky block.**

```html
<header class="topbar topbar--dash">
  <div class="topbar__row">
    <div class="topbar__lead"><a class="topbar__brand" href="#/owner"><img src="assets/logo.svg" alt=""><span class="topbar__brand-text">باصنا</span></a></div>
    <h1 class="topbar__title">شركة النخبة للنقل</h1>
    <div class="topbar__trail">…icon buttons…</div>
  </div>
  <nav class="toptabs" aria-label="أقسام اللوحة"><div class="toptabs__list" role="tablist">…</div></nav>
</header>
<main class="container">…</main>          <!-- or .page.page--wide -->
```

- Phone: the tabs are a second row that scrolls sideways.
- From 1024px, a single row: brand, then company name, then tabs, then actions. The content is centred at a maximum of 1200px.
- `.topbar__brand-text` shows only on desktop.

**Layout:**
- `.container` is the centred content column (max 1200px, gutters and safe areas).
- `.page-head` holds the page title and the main actions: `.page-head__title` and `.page-head__meta`. Put the actions in a `.cluster` with `.btn--sm`.
- `.split` is one column on phones and 2fr/1fr from 1024px. `.split--even` makes it 1fr/1fr.

**Filters bar:**

```html
<div class="filters" role="search">
  <div class="search"><svg class="icon">…i-search…</svg><input class="input input--sm search__input" type="search" aria-label="بحث"></div>
  <div class="filters__group">
    <select class="select select--sm" aria-label="المدرسة">…</select>
    <select class="select select--sm" aria-label="المسار">…</select>
  </div>
  <span class="filters__count">٤ من ٣١٢</span>
</div>
```

- Phone: search takes the full width, and the selects sit in a row that scrolls sideways.
- From 768px, everything is on one row and the count sits at the end.
- `.input--sm` and `.select--sm` are 44px high.

**Responsive table (cards on phones):**

```html
<div class="table-wrap table-wrap--responsive">
  <table class="table table--responsive">
    <thead>…</thead>
    <tbody><tr>
      <td class="table__primary"><div class="table__cell-user"><span class="avatar avatar--sm avatar--1">س</span>سارة العتيبي</div></td>
      <td data-label="المدرسة">مدارس الأندلس الأهلية</td>
      <td data-label="الرمز"><span class="ltr num">BS-4821</span></td>
      <td class="table__actions"><button class="btn btn--plain btn--sm">تعديل</button></td>
    </tr></tbody>
  </table>
</div>
```

- Below 768px, each row becomes a card. The `.table__primary` cell becomes the card title, every other cell becomes "label … value" using `data-label`, and `.table__actions` sits at the end.
- Every non-primary, non-action `<td>` needs a `data-label`.
- From 768px it is a normal table.

**Two-column form:**

```html
<div class="card card--lg">
  <section class="form-section">
    <h3 class="form-section__title">بيانات الطالب</h3><p class="form-section__text">…</p>
    <div class="form-grid">
      <div class="field">…</div><div class="field">…</div>
      <div class="field form-grid__full">…textarea…</div>
      <div class="form-actions form-grid__full"><button class="btn btn--primary">حفظ</button><button class="btn">إلغاء</button></div>
    </div>
  </section>
</div>
```

- One column on phones, two from 768px. `.form-grid__full` spans both columns.
- `.form-actions` stacks full-width buttons on phones. On wide screens it is a row with the primary button first (right).

#### Printable student card: `.student-card`

```html
<div class="student-cards">                <!-- screen preview grid, real size -->
  <article class="student-card">
    <div class="student-card__head"><img class="student-card__logo" src="assets/logo.svg" alt=""><span class="student-card__company">شركة النخبة للنقل</span></div>
    <div class="student-card__info"><p class="student-card__name">سارة العتيبي</p><p class="student-card__school">مدارس الأندلس الأهلية</p></div>
    <div class="student-card__foot"><span class="student-card__label">رمز الطالب</span><span class="student-card__code">BS-4821</span></div>
    <div class="student-card__qr"><!-- <img>/<svg>/<canvas> QR, black on white --></div>
  </article>
</div>
```

- The card is ID-1 size: 85.6 × 54 mm with a 3.2mm radius. Layout:
  - Name and school are on the start side (right). Long names clamp to 2 lines.
  - The QR slot (26mm) is on the end side.
  - The code is LTR monospace.
- It always uses light paper colours, even in dark mode. An empty QR slot shows a dashed placeholder.
- **Print:** `@page A4, 8mm margins`. `.student-cards` prints as a grid of 2 columns × 5 rows, **10 cards per A4 page** (verified with a Chromium PDF). Each card has a dashed cut line and won't split across pages. When printing, the top bar, tab bar, tabs, action bar, toasts, filters, buttons and `.no-print` are hidden.
- To print only the cards:
  1. Append `<div class="student-cards print-sheet print-only">…cards…</div>` as a **direct child of `<body>`**. It stays hidden on screen.
  2. Add `.print-only-cards` to `<body>`.
  3. Call `window.print()`.
  4. Remove both on `afterprint`.
- `.print-only` means print-only content. `.no-print` means content that is never printed.

### Messages (stage 5)

This lives in `components.css` section 27, with new tokens in `tokens.css` and new icons `i-share`, `i-add-square` and `i-send`. The gallery shows it in the "الرسائل" section and the full-width `#chats-wide` demo.

**Side rule (RTL):**
- **My messages sit on the end side (left in RTL), in a blue bubble.**
- **The other side's messages sit on the start side (right), in a grey bubble.**

This matches Messages and WhatsApp in Arabic. The CSS sets the side itself, so the order of the bubble and the `.grow` spacer in the DOM no longer matters (the spacer is hidden). The comment in `chat.js` that says "mine on the right" should be updated.

**Tokens:**

| Token | Light | Dark |
|---|---|---|
| `--color-bubble-theirs` | #E4E4EA | #2C2C2E |
| `--color-bubble-theirs-border` | #D1D1D6 | #48484A |
| `--color-on-bubble-theirs` | #1D1D1F | #F5F5F7 |
| `--color-bubble-theirs-meta` | #5E5E63 | #A1A1A6 |
| `--color-bubble-mine` | primary | primary |
| `--color-on-bubble-mine` | #FFFFFF | #FFFFFF |

The grey bubble has a 1px inner border, so it reads on the grey page **and** on a white card. All text passes AA.

**Markup.** This is what `chat.js` already outputs. The extra `card`, `stack`, `badge--primary` and `row` classes are overridden, so they can stay or go.

```html
<div class="chat" role="list">
  <div class="chat__day" role="listitem">اليوم</div>
  <div class="chat__msg" role="listitem">
    <div class="chat__bubble" data-id="…"><p class="chat__text">…</p><p class="chat__meta">نورة · ٦:١١ ص</p></div>
  </div>
  <div class="chat__msg chat__msg--mine" role="listitem">
    <div class="chat__bubble chat__bubble--mine" data-id="…"><p class="chat__text">…</p><p class="chat__meta">عن سارة · ٦:٠٥ ص</p></div>
  </div>
  <p class="chat__notice"><svg class="icon">…i-lock…</svg><span>أُغلقت المحادثة · ٢:٠٠ م</span></p>
</div>
```

**Bubbles:**
- Shape: 20px radius, with a 6px "tail" corner at the bottom on the bubble's own side. Max width is 78% (560px at most).
- `.chat__text` uses `unicode-bidi: plaintext`, so an English line reads left to right. Long links wrap.
- Spacing: consecutive bubbles from the same side are 6px apart, with 8px more when the sender changes.
- Sending: bubbles whose `data-id` starts with `tmp-` get a soft blue ring and keep full contrast. The meta line says «جاري الإرسال».
- Failed: when the meta line is a `button.chat__meta`, the bubble gets a red ring and the button is white, underlined and 44px high.
- `.chat__day` is a centred grey pill. `.chat__notice` is a centred system line, for example "conversation closed or reopened". It's new and optional.

**Composer:**

```html
<div class="composer">
  <select class="select select--sm">…</select>                       <!-- optional "about which child" -->
  <div class="composer__field">
    <div class="grow"><textarea class="input composer__input" rows="1" dir="auto"></textarea></div>
    <button class="btn btn--primary btn--sm composer__send">إرسال</button>
  </div>
  <p class="field__hint composer__counter" hidden>…</p>
  <p class="composer__note">لا تكتب معلومات صحية هنا…</p>          <!-- the health hint -->
  <p class="composer__reason" role="status" hidden>…</p>             <!-- why sending is off -->
</div>
```

- **Docking:**
  - Parent (phone): put the composer in `.action-bar > .action-bar__inner`. The bar is fixed and respects the safe area. `chat.js` already does this and tracks `--action-bar-space`.
  - Owner: put it at the bottom of `.chat-pane`, separated by a hairline.
- **Input:** a pill shape that is 44px at minimum and grows to about 5 lines (150px), then scrolls. `field-sizing: content` makes it grow where supported, and the JS `grow()` still works.
- **Send button:** at least 44×44. When disabled it turns grey with readable text instead of faded blue.
- **Blocked** (offline, or the conversation is closed): the field fades to 50% when the input is disabled. `.composer__reason` shows as a grey rounded note with normal-colour text. `.composer--closed` also blocks the field, for servers that render it closed.

**Closed conversation:**
- At the top of the thread: `banner--warning` with `i-lock`.
- In the thread: an optional `.chat__notice`.
- Composer: disabled input plus `.composer__reason`, optionally `.composer--closed`.
- In lists: the `i-lock` icon with `list-row__icon--neutral`.

**Unread in conversation lists:**
- Add `.list-row--unread` to the row. It makes the title semibold and the preview full-colour.
- Use **`badge badge--primary`** for the unread count. Red `.badge` is kept for safety alerts and the tab bar.
- `.unread-dot` is an optional 10px blue dot.
- For the selected conversation, set `aria-current="true"` on the row. It gets a soft blue background (already supported by `owner.js`).

**Owner desktop: two panes (list | thread), full height:**

```html
<div class="chat-layout">                       <!-- optional style: --chat-layout-offset: <px above it> -->
  <aside class="chat-layout__list">…segmented + list…</aside>
  <section class="card chat-pane" aria-labelledby="chat-title">
    <header class="chat-pane__head"><div><h3 class="card__title" id="chat-title">…</h3><p class="card__subtitle">…</p></div><div class="cluster">…call / close…</div></header>
    <div class="chat-pane__body">…banner + .chat…</div>        <!-- scrolls; start at the bottom -->
    …composer…                                                 <!-- stays docked at the bottom -->
  </section>
</div>
```

- From 1024px:
  - The list is 300–360px wide on the start side (right in RTL) and scrolls on its own.
  - The thread fills the rest.
  - The layout height is `100dvh - --chat-layout-offset` (default 190px, which covers the dashboard header and page head).
  - The composer never scrolls away.
- On phones the layout is one column. Keep the current list-then-thread navigation. `.chat-pane` also works on its own as a card.

**"Add to home screen" (iPhone Safari):**

```html
<div class="card install-card">
  <div class="install-card__head"><img class="install-card__icon" src="assets/app-icon.svg" alt="">
    <div><p class="install-card__title">…</p><p class="install-card__text">…</p></div></div>
  <ol class="install-steps">
    <li><span class="install-steps__text">اضغط زر <strong>المشاركة</strong>…</span><span class="install-steps__key" aria-hidden="true"><svg class="icon">…i-share…</svg></span></li>
    <li><span class="install-steps__text">اختر <strong>إضافة إلى الشاشة الرئيسية</strong></span><span class="install-steps__key" aria-hidden="true">…i-add-square…</span></li>
    <li><span class="install-steps__text">…</span><span class="install-steps__key" aria-hidden="true">…i-bell…</span></li>
  </ol>
</div>
```

- The step numbers come from CSS counters (blue circles). Each step can show the real Safari control as an inline key.
- Don't type the numbers ("1. ") into the text.

---

## 5. Logo and app icons (`web/assets/`)

| File | What |
|---|---|
| `logo.svg` | **Placeholder** mark: the letter «ب» with a bus inside, primary blue on transparent. Replace it 1:1 with the official `busna-logo.svg`, keeping the file name `logo.svg`. |
| `logo-lockup.svg` | Mark plus «للمدارس» (system font text, which turns light in dark mode through the SVG's own media query). It doesn't follow a forced `data-theme`. If you need that, inline the SVG. |
| `app-icon.svg` | Source for the PNG icons. Full-bleed blue with a white mark inside the maskable safe zone (central 80% circle). Can also be used as a favicon. |
| `icon-192.png`, `icon-512.png` | PWA icons. They are safe as both `"purpose": "any maskable"`. |
| `apple-touch-icon.png` | 180×180, for iOS. |
| `chevron-down.svg` | Arrow for `.select`. It's a file, not a `data:` URI, so the CSP `img-src 'self'` is enough. |

To regenerate the PNGs after the official logo arrives, render `app-icon.svg` with Playwright at 512, 192 and 180 px.

---

## 6. Accessibility checklist

- Text contrast meets WCAG AA in light, dark and forced themes. Never put `--color-primary` on small text.
- Focus: `:focus-visible` shows a 2px blue outline. Inputs show a blue border plus a soft ring.
- Statuses always pair an icon with text. Live regions:
  - `role="status"` for info,
  - `role="alert"` for safety alerts.
- Tap targets are at least 44px. `prefers-reduced-motion` is respected.
- Arabic body text is at least 15px, and 12px is the absolute minimum.

---

## Stage 7 QA (visual test of the real app, demo mode)

**How it was tested.** A Playwright crawler signed in as each demo role (parent, driver, attendant, owner, staff, platform) and followed every `#/` link it found: about 130 screens per pass. It ran at 360×740, 390×844 and 1280×800, in light and dark. On every screen it checked:
- WCAG AA contrast of all text (translucent backgrounds blended),
- horizontal overflow and clipped text,
- gradients and green colours,
- missing sprite icons,
- tap targets (hit-tested, so `::before` extensions count).

Extra passes:
- very long Arabic names (child, parent, company, school, driver rewritten to about 60 characters),
- root font size 130%,
- keyboard Tab through key screens (focus ring present),
- print-to-PDF of the owner's student cards.

**Result after fixes**
- Contrast: 0 failures (light and dark, all roles, all viewports).
- Tap targets: all at least 44px except one: platform › invoices at 360px, the company link in the stacked card row is 36px (neighbouring cells overlap its extension). Acceptable; it is a desktop screen.
- Gradients 0, green 0, missing icons 0, JS page errors 0.
- Focus: every Tab stop shows a ring. Top tabs now draw the ring inside, because the scroller clipped it.
- Print: 40 cards print on 4 A4 pages, 10 per page (2 × 5) at the real 85.6 × 54 mm size, white in dark mode too, with nothing else on the page.
- RTL: back chevrons point right and row and forward chevrons point left. Select arrows sit at the inline end, and calendar prev/next use the mirrored icons.

**Fixed in CSS (`components.css` section 28 and small edits)**
| Problem | Where | Fix |
|---|---|---|
| Page scrolled sideways at 360px (367px wide) | Owner › student detail (student card in a narrow column) | `.split/.grid/.form-grid > * { min-inline-size: 0 }`. `.student-cards` is a size container: the card preview scales to 90% or 80% in narrow columns, and print stays at the real size (2 columns). |
| Chips 42px tall hit area | Absence (child picker), owner trip and invoice filters | Chip 38px plus a `::before` of ±4px, so 46px. |
| Table links 27–32px tall | Owner tables, platform tables | `.table td a`, `.table .link`: inline-block plus a `::after` hit area that grows into the cell padding (no layout change). `.link` also gets colour and weight. |
| Table action buttons 40px | Owner/staff/platform tables (فتح، تعديل، إيقاف…) | `.table__actions .btn` min 44px. |
| Map sheet grabber (a button) 22px tall | Parent › track | `button.sheet__grabber` 44px tall, same visual bar. |
| Compact sync pill 41px wide | Driver trip top bar | Wider gap in `.topbar__trail`, so the 44px hit areas no longer overlap. |
| 13 owner tabs did not fit at 1280px (last tab cut) | Owner/staff dashboard bar | From 1024px: tighter tabs. Below 1440px the brand shows the mark only, so all tabs fit. |
| Guardian name squeezed letter by letter by the phone button | Owner › student › أولياء الأمور (360px) | `.list-row` wraps: a wide trailing button drops under the text. |
| 4-option segmented labels overlapped | Attendant roster filter (في الباص / ما ركبوا / نزلوا / غياب) | Smaller padding and footnote size when there are 4 or more options, plus ellipsis. |
| Tab bar labels ran into each other at 130% text | Parent tab bar | Labels ellipsize inside their item (`min-inline-size: 0`). |
| Statuses missing for final labels | — | Added `status--attention`, `--pending`, `--refunded`, `--refund`; table in section 4 updated to ux.md §16.3. |

**Long names and 130% text** (360px, light and dark, 5 roles): after the fixes, no page overflow and no clipped headings. Long names wrap in cards, list rows and the top bar title, which ellipsizes in one line by design. The remaining long-text notes are listed below for Code.

**Empty, loading and error states seen in the app:**
- empty lists (notifications, absences, receivers),
- the map-failed note on track and crew screens («ما قدرنا نحمّل الخريطة»),
- the location-failed banner,
- the OTP error field,
- the overdue-subscription banner.

All of them use the documented components and pass contrast.

**Consent title «قبل نبدأ» shown twice (UX #19).** The cause is markup, not CSS. `viewConsent()` renders `compactTopbar(C.title)`, whose title is already an `<h1>`, and then adds a second `<h1 class="visually-hidden">` with the same text. On screen it appears once, but screen readers read two h1s. Request 9a below.

Screenshots (before and after): `/tmp/claude-0/s/943870034963/scratchpad/design/s7-*.png`.

## Requests to other teams

**Code team**
1. In every app page, use `<html lang="ar" dir="rtl">` and load the three CSS files in the order given in section 1. Don't load `css/gallery.css`.
2. Add the following to `manifest.webmanifest`:
   - `icons`: `assets/icon-192.png` and `assets/icon-512.png`, both with `"purpose": "any maskable"`,
   - `"theme_color": "#F2F2F7"`, `"background_color": "#F2F2F7"`, `"dir": "rtl"`, `"lang": "ar"`.
3. Add `<link rel="apple-touch-icon" href="assets/apple-touch-icon.png">` and the two `theme-color` meta tags.
4. The service worker should precache `css/*.css`, `assets/icons.svg`, `assets/logo.svg` and `assets/chevron-down.svg`. Icons load through external `<use>`, which needs same-origin http, so they won't show over `file://`.
5. Small JS hooks the design relies on:
   - `.is-scrolled` on `.topbar--large`,
   - `data-snap` on the map `.sheet`,
   - hold-to-confirm for `.emergency` (`data-holding` and `--hold`),
   - OTP focus and paste handling,
   - toast `.is-leaving`.
6. `web/design-gallery.html` is for review only. It uses one small inline `<script>` (theme switch) and inline `style` attributes. Leave it out of production, or out of the strict CSP.
7. Stage 3: replace these inline CSSOM styles with classes:
   - `showMapNote` → `.map-screen__note`
   - `big()` → `.btn--lg` / `.btn--xl`
   - `bottomBar()` → `.action-bar` + `.has-action-bar`
   - `liftToasts()` → `.has-action-bar`
   - `iconLine()` → `.icon-line`
   - `crewTopbar` grid → `.topbar__row--wide-trail`
   - `syncPill` `whiteSpace` → built in
   For the owner dashboard, use `.topbar--dash`, `.container`, `.page-head`, `.filters`, `.table--responsive` (with `data-label`), `.form-grid`, and `.student-card` with the print-sheet flow.
8. Stage 5 (messages):
   - In `chat.js`, the `.grow` spacer and the `card`, `stack`, `row` and `badge--primary` classes on bubbles are no longer needed (harmless if kept). Update the "mine on the right" comment: mine is on the end side, which is left in RTL.
   - Conversation lists: use `badge badge--primary` for unread counts and add `list-row--unread` on unread rows (`listRow` needs a `rowClass` option).
   - Owner chats on desktop: replace `.split` with `.chat-layout` > `.chat-layout__list` + `section.card.chat-pane` (`__head`, `__body`, composer last), and scroll `.chat-pane__body` to the bottom on open.
   - Parent iPhone install: use `.install-card` + `ol.install-steps` without typed numbers.
   - Optional: `.chat__notice` for closed/reopened events, `.composer--closed`.

9. Stage 7 (QA):
   - a. Consent: remove the extra `h('h1', { class: 'visually-hidden' }, C.title)` in `viewConsent()` (parent.js); the compact top bar already has the h1.
   - b. Owner overview «رحلات شغالة الحين»: give the table caption `class="visually-hidden"` (UX #13).
   - c. Owner payments: use `money()` so there is a space before «ر.س» (UX #14).
   - d. Use the new status classes where the labels apply: `status--attention` (تحتاج تصرّف), `status--pending` (قيد التأكيد), `status--refunded` (مسترجعة), `status--refund` (تحتاج استرجاع).
   - e. Tables: keep the main link as a direct child of the cell (`td > a`), as it is now, so the bigger hit area works. Don't wrap it in `<p>`.
   - f. Map sheet grabber on non-interactive sheets (`ui.js`, `span.sheet__grabber`): no change needed. Only the parent track `<button>` gets the 44px hit area.

**UX team**
- (Answered in ux.md §16.3, table updated in stage 7.) Please confirm the status labels in the mapping table (بانتظار الباص، في الباص، وصل، غائب، ما ركب، مجدولة، جارية، انتهت، متأخرة، ملغاة، مدفوع، مستحق، متأخر) in `copy.js`.
- Gendered forms (وصل/وصلت، ركب/ركبت) need to come from copy.

**Security team**
- The CSS needs no `data:` or remote URLs: fonts are system fonts and images are local files.
- `style-src 'self'` works for the app, except where a component's docs say to set a custom property such as `--value` or `--hold`. Those should be set from JS through `style.setProperty`, which a CSP without `'unsafe-inline'` allows.
