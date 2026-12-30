# باصنا للمدارس — UX spec

Owner: UX team. Companion file: `web/js/copy.js` (every Arabic string lives there).
Read with: `docs/BRIEF.md` (source of truth), `docs/design.md` (visual), `docs/security.md` (rules R-xx / P-xx).

How to read this doc

- Text keys are written `parent.home.title` = `t.parent.home.title` in `copy.js`. The Arabic shown here is copied from `copy.js`; if they ever differ, `copy.js` wins and this doc gets fixed.
- `{name}` = placeholder, filled with `fill()` from `copy.js`.
- Stage marks: **[S2]** parent screens built now, **[S3]** other screens after approval, **[S4]** child-safety features fully working, **[LATER]** not in the current plan; do not build or mention in the UI until scheduled.
- "Server" means a SECURITY DEFINER function or edge function. The UI never decides permissions, amounts or payment status.

---

## 1. Glossary and tone

One word per idea, everywhere (UI, push, docs, support). Do not use synonyms.

| Idea | Use | Never use | Notes |
|---|---|---|---|
| Bus | **الباص** | الحافلة، الأتوبيس | Company-given bus name shown as is, e.g. «باص 3». |
| Trip | **الرحلة** | المشوار، الجولة | Two kinds: **رحلة الذهاب** (home → school), **رحلة العودة** (school → home). Short forms in lists: «ذهاب» / «عودة». |
| Bus attendant | **المرافق** | المشرف/ة، المرافقة (in UI) | Role name, used for men and women. |
| Driver | **السائق** | الكابتن | |
| Driver + attendant | **طاقم الباص** | الطاقم الميداني | Short «الطاقم» only in owner screens. |
| Parent | **ولي الأمر** (plural أولياء الأمور) | الوالد، العميل | Address the parent directly as «أنت». |
| Company | **الشركة** / «شركة النقل» on first mention | المؤسسة، المزوّد | Show the company's own name when known. |
| Company owner | **صاحب الشركة** | المدير، الأدمن | |
| Platform owner | **مالك المنصة** | السوبر أدمن | |
| Child | **الطالب** (staff/owner screens). Parent screens use the **child's name**; plural «أبناؤك». | الطفل، العيال | Never a gendered verb next to a child name (we do not store gender): «ركوب سارة» not «ركبت سارة». |
| Stop | **المحطة** (staff). Parent side: «محطتكم» / «منكم» | نقطة التوقف، البيت | Stops may be the door or a corner; «منكم» stays true for both. |
| Board / get off | **ركوب** / **نزول** | صعود/هبوط | Buttons for crew: «ركب» / «ما ركب» / «نزل». |
| Handover (way home) | **تسليم** | توصيل | Only on رحلة العودة, at a home stop. |
| Person allowed to receive | **المستلم المعتمد** (list: «المستلمون المعتمدون») | المفوّض، الوكيل | Plus the parent(s) themselves, always allowed. |
| Absence | **غياب** / «تبليغ غياب» | إجازة (that is a company day off) | |
| Day without trips | **إجازة** | عطلة | Set by the company in the calendar. |
| OTP | **رمز التحقق** | كود، OTP | |
| Invite code (parent ↔ child) | **رمز الربط** | كود الدعوة | Always 8 digits. |
| Student QR | **بطاقة الطالب** | الباركود | What the attendant scans. |
| Medical note | **الملاحظة الصحية** | الملف الطبي | |
| Fees / invoice / pay | **رسوم النقل** / **فاتورة** / **الدفع** | | Currency «ر.س». |
| Company → parents | **إعلان** | تعميم | |
| Parent ↔ company | **الرسائل** (parent) / **المحادثات** (owner) | الشات | |
| Notification | **إشعار** | تنبيه (reserved for safety alerts to crew/owner) | «تنبيه» = safety alert in owner/crew UI. |
| Emergency | **طوارئ** | SOS | |

Tone

- Short, simple Saudi Arabic: «الحين»، «بكرة»، «شوي»، «وش»، «هالرحلة». No heavy slang, no heavy formal MSA.
- Buttons: verbal noun or short imperative («إرسال الرمز»، «تأكيد الغياب»، «ابدأ الرحلة»). One idea per button.
- Facts, not promises. We say what was **recorded** («ما تم تسجيل الركوب»), never what we cannot know («ابنك ما ركب»). Status lines carry the hint «حسب تسجيل طاقم الباص».
- No exclamation marks in safety text. No red words like «خطر»، «عاجل جدًا». Safety alerts are calm and say exactly what to do next.
- No emoji in the UI.
- Never mention a feature that is not built (no "coming soon" in the UI).

---

## 2. Principles

1. **One glance for parents.** The first screen answers «وين ولدي/بنتي الحين؟». Each child = one card whose headline is the current state, in big text, with the time it was recorded. Everything else is one tap away.
2. **Calm, honest status.** Parents are busy and often anxious. Show what was recorded and when. When data is old, say so (`parent.track.stale`). Never show a guessed state as fact.
3. **Drivers drive.** One hand, minimal taps, targets ≥ 56 px (main action 64 px), primary actions in the bottom third of the screen, no typing ever on the driver's path, recording locked while the bus moves. Works offline; sync is visible but never blocks the driver.
4. **Attendants are fast.** At the bus door: scan or tap a name → done, with a 10-second undo. No confirmation dialogs on the happy path.
5. **Owners see trouble first.** Top tabs. Overview lists alerts that need action first, then trips running now, then numbers.
6. **Safety cannot be skipped.** A trip cannot end with a child recorded on board. A child is handed over only to someone on the list. The UI makes the safe path the easy path, and the server refuses the unsafe one (R-31, R-32).
7. **Minimum data.** No national ID, no photos, no gender, no birth date. We ask only what a screen needs, at the moment it needs it, and say why.
8. **Every state designed.** Each screen below lists loading, empty, error, offline and success.

---

## 3. Information architecture

### 3.1 Entry and roles

- One sign-in (phone + OTP) for everybody → server returns the caller's roles.
- One role → go straight to that role's home. Several roles (e.g. a driver who is also a parent) → role picker (`auth.rolePickerTitle`) once; remembered; changeable in settings (`parent.settings.switchRole`).
- A new phone with no role → parent first-run (staff are invited by the company, R-53).

### 3.2 Parent — bottom tab bar (5 tabs)

| Tab | Key | Screens inside |
|---|---|---|
| الرئيسية | `parent.tabs.home` | Home (child cards) → Child details → Track / Absence / History / Receivers; Add child; Request child |
| الإشعارات | `parent.tabs.notifications` | Notifications list (badge = unread) |
| المدفوعات | `parent.tabs.payments` | Invoices → Invoice → Pay (Tap) → Result |
| الرسائل | `parent.tabs.messages` | Conversations (one per company) → Thread |
| حسابي | `parent.tabs.settings` | Account, appearance, notifications, privacy, delete request, sign out |

Tab bar: icons + labels always visible, active tab in Primary, labels never hidden. Tracking opens full screen (map) with a back button; the tab bar is hidden there.

### 3.3 Driver — single task flow (no tab bar)

Today's trips → Start sheet → Running trip (next stop) → At stop → (Handover sheet) → … → End check → Done.
Always visible on a running trip: sync pill (top), emergency button (top corner).

### 3.4 Attendant — single task flow

Today's trips → Trip roster (scan / tap name) → Medical note sheet (on demand). Ends when the driver ends the trip.

### 3.5 Company owner — top tabs (scrollable row under the top bar)

نظرة عامة · الرحلات · الطلاب · المسارات · الباصات · الطاقم · المدارس · المدفوعات · التقويم · الإعلانات · المحادثات · التقارير · الإعدادات (`owner.tabs.*`).
Order = how often it is used. Badges: الطلاب (join requests), المحادثات (unread). The active tab scrolls into view. On wide screens all tabs fit on one row. No side menu.

### 3.6 Platform owner — top tabs

الشركات · الباقات · الاشتراكات · الفواتير (`platform.tabs.*`). Lists with search, add, and a detail page. No children, positions or medical data anywhere (R-62); a one-line note says so (`platform.privacyNote`).

---

## 4. Parent screens (full detail) — [S2] unless marked

Common to every parent screen

- Top bar: translucent with blur, title centered, back chevron on the **right** (RTL), actions on the left.
- Loading: skeleton cards in the same shape as the content (no spinners on full screens). Spinner only inside a pressed button, with the button text changed to the `…ing` key (e.g. `auth.sendingCode`).
- Offline: a thin banner under the top bar: «ما فيه اتصال. المعلومات اللي تشوفها ممكن تكون قديمة.» (`common.offlineStale`). Actions that need the server are disabled and say `errors.offlineAction` when tapped. When back: toast «رجع الاتصال» (`common.backOnline`) and auto-refresh.
- Error (load failed): inline card «ما قدرنا نتصل. تأكد من الإنترنت وجرّب مرة ثانية.» (`errors.network`) + button «جرّب مرة ثانية» (`common.retry`). Server error → `errors.server`. Refused by server → `errors.notAllowed` (never reveal why, R-10).
- Session expired: go to sign-in with toast `auth.sessionExpired`.
- Toasts: bottom, above the tab bar, 4 s, announced to screen readers (`role="status"`).

### 4.1 Sign-in: phone

Layout (top → bottom)
1. Logo (`web/assets/logo.svg`), 72 px, centered. aria-label «باصنا للمدارس».
2. Title «أهلًا في باصنا» (`auth.welcomeTitle`).
3. Body «سجّل دخولك برقم جوالك.» (`auth.welcomeBody`).
4. Field label «رقم الجوال» (`auth.phoneLabel`). Input `type="tel"`, `inputmode="tel"`, `autocomplete="tel-national"`, `dir="ltr"`, placeholder «05XXXXXXXX». No country picker (Saudi only).
5. Hint «بنرسل لك رمز تحقق برسالة نصية.» (`auth.phoneHint`).
6. Primary button «إرسال الرمز» (`auth.sendCode`), full width, 50 px.
7. Small text «بالدخول توافق على شروط الاستخدام وسياسة الخصوصية.» with the two links (`auth.terms`, `auth.termsLink`, `auth.privacyLink`). Policy pages are provided by the owner [LATER content; link targets must exist before launch].

Input rules
- Accept Arabic-Indic (٠-٩) and Persian (۰-۹) digits, spaces, dashes, `+966`, `00966`, `966`, `5XXXXXXXX`, `05XXXXXXXX`. Normalize while typing to Western digits and show `05X XXX XXXX` grouping. Send E.164 `+9665XXXXXXXX` (server normalizes again, R-50).
- Button enabled when the normalized number is valid (`05` + 8 digits). If the user taps while invalid: field error «اكتب رقم جوال سعودي يبدأ بـ 05 ومكوّن من 10 أرقام.» (`auth.phoneInvalid`) under the field, field border Danger, focus stays.

States
- Sending: button «جاري إرسال الرمز…», disabled.
- Success → 4.2. The answer is the same whether the number is registered or not (R-52).
- Too many SMS: `auth.smsTooMany` under the button.
- Offline / network: `errors.network`.

### 4.2 Sign-in: OTP

Layout
1. Back chevron → 4.1 (keeps the number).
2. Title «اكتب رمز التحقق» (`auth.otpTitle`).
3. Body «أرسلنا رمز من 6 أرقام إلى {phone}» (`auth.otpBody`); phone shown `05X XXX XXXX` inside `<bdi dir="ltr">`. Link «تغيير الرقم» (`auth.changePhone`) → 4.1.
4. One input (not 6 boxes — better for paste, autofill and screen readers): `inputmode="numeric"`, `autocomplete="one-time-code"`, `dir="ltr"`, letter-spaced, max 6 digits after normalization. aria-label `a11y.otpInput`.
5. Primary «دخول» (`auth.verify`). Auto-submits when 6 digits are entered.
6. Resend row: «تقدر تطلب رمز جديد بعد {time}» (`auth.resendIn`, `{time}` = `seconds(n)`), counting down from 60 s; then link «إرسال رمز جديد» (`auth.resend`) → toast `auth.resent`.

States: verifying (`auth.verifying`); wrong (`auth.otpWrong`, input cleared, focus kept); expired (`auth.otpExpired`); too many (`auth.otpTooMany`, input disabled until resend allowed).
Success → existing parent with consent → Home (4.9). New parent → 4.3.

### 4.3 First run: name

1. Title «وش نناديك؟» (`onboarding.nameTitle`).
2. Body «اسمك يظهر للشركة ولطاقم الباص لما تستلم أبناءك.» (`onboarding.nameBody`).
3. Field «اسمك» (`onboarding.nameLabel`), placeholder «مثال: محمد العتيبي», `autocomplete="name"`, max 60 chars.
4. Primary «التالي» (`common.continue`). Error `onboarding.nameInvalid`.

Why only a name: handover screens show the parent as «ولي الأمر بنفسه» with this name. Nothing else is asked.

### 4.4 First run: consent (P-02, P-07)

Full screen, scrollable, plain words, one card per section. Headings are short questions.

1. Title «قبل نبدأ» (`consent.title`).
2. Intro (`consent.intro`): «هذي البيانات اللي نستخدمها عشان أبناءك يروحون ويرجعون بأمان. اقرأها وبعدين وافق.»
3. Card «وش نجمع» (`consent.collectTitle`) — bullet list `consent.collect`:
   - اسمك ورقم جوالك.
   - أسماء أبنائك ومدارسهم ومكان ركوبهم ونزولهم.
   - وقت الركوب والنزول، واسم المستلم.
   - الأشخاص اللي تسمح لهم يستلمون أبناءك: الاسم وصلة القرابة، والجوال إذا أضفته.
   - موقع الباص وقت الرحلة فقط.
   - رسائلك مع الشركة وحالة فواتيرك.
4. Card «ليش نجمعها» (`consent.whyTitle`, `consent.why`).
5. Card «مين يشوفها» (`consent.whoTitle`, `consent.who`): أنت · شركة النقل · سائق ومرافق رحلة أبنائك · موقع الباص لأولياء أمور نفس الرحلة ووقت الرحلة فقط.
6. Card «وش ما نطلبه» (`consent.notTitle`, `consent.not`): ما نطلب رقم الهوية · ما نطلب صور · بيانات البطاقة في صفحة Tap وما تنحفظ عندنا.
7. Card «حقوقك» (`consent.rightsTitle`, `consent.rights`).
8. Link «سياسة الخصوصية كاملة» (`consent.fullPolicy`).
9. Sticky bottom: checkbox «قرأت وأوافق» (`consent.checkbox`) + primary «موافق، كمّل» (`consent.accept`, disabled until checked) + text button «ما أوافق» (`consent.decline`).

Taps
- Accept → server stores consent (purposes `transport`, `location_sharing`, `notifications`, policy version, time) → 4.5.
- Decline → sheet «ما نقدر نكمّل بدون موافقتك» / `consent.declineBody` with «رجوع للموافقة» and «تسجيل الخروج».
- Medical-note consent is **not** asked here. It is asked per child, after linking (4.7), only if the parent chooses.
- Shown again read-only from settings with «وافقت بتاريخ {date}» (`consent.acceptedOn`).
- When the policy version changes, this screen is shown again before Home.

### 4.5 Home — empty, and adding a child

Empty home layout
1. Top bar: «أبناؤك» (`parent.home.title`), small greeting above it «هلا {name}» (`parent.home.greeting`).
2. Illustration-free card: title «أضف أول طالب» (`parent.home.emptyTitle`), body (`parent.home.emptyBody`) «إذا عندك رمز ربط من شركة النقل، أضف ابنك أو بنتك الحين وتابع الباص من هنا.», primary «إضافة طالب» (`parent.home.emptyCta`).

**Add child — code screen** (`parent.link.*`)
1. Title «إضافة طالب».
2. Intro «شركة النقل تعطيك رمز ربط لكل طالب. اكتبه هنا.»
3. Field «رمز الربط», placeholder «1234 5678», `inputmode="numeric"`, `dir="ltr"`, grouped 4+4, Arabic digits accepted. Hint «8 أرقام، وصلك من الشركة برسالة أو ورقة.»
4. Primary «التالي» → «جاري التحقق…».
5. Divider, small card «ما عندك رمز؟» / «اطلب من الشركة رمز ربط، أو أرسل لها طلب إضافة.» + text button «طلب إضافة طالب» → 4.6.

Deep link: the company can share a link `…/join#12345678` (code in the URL fragment, not the query, so it is never sent to a server log; R-97). Opening it after sign-in pre-fills the field; nothing is linked until the parent confirms.

**Confirm screen**
- Title «تأكد من البيانات», body «هذا الطالب اللي تبي تضيفه؟»
- Rows: الطالب = first name + family name · المدرسة · الشركة.
- Primary «نعم، كمّل الإضافة» (`parent.link.confirmYes`), secondary «لا، مو هذا» (`parent.link.confirmNo`, back to code field, code cleared).
- Success: toast «تمت إضافة {name}.» → sheet «الحين أضف الأشخاص اللي يستلمون {name} عند الرجوع للبيت.» with «إضافة المستلمين» (→ 4.14) and «بعدين». Then 4.7 (medical consent) and, on the first child only, 4.8 (notifications).

Errors (one generic message for invalid, used, expired, or wrong phone — no existence oracle, R-10): «الرمز غير صحيح أو انتهت صلاحيته. تأكد منه أو اطلب رمز جديد من الشركة.» (`parent.link.codeInvalid`). Rate limited: `parent.link.codeTooMany`. Already linked: `parent.link.alreadyLinked` (go to that child's card).

### 4.6 Request a new child [S3]

For a parent whose company has not registered the child yet.
Fields (`parent.request.*`): شركة النقل (search by name or city; list shows only active companies: name + city), اسم الطالب, المدرسة, الحي (hint: «عشان الشركة تعرف إذا البيت على مساراتها.»), ملاحظة للشركة (optional, 300 chars). Intro states «ما نطلب رقم الهوية.» Primary «إرسال الطلب».
Success: toast «وصل طلبك للشركة. بنبلغك إذا وافقت.» → Home shows a pending card «طلب إضافة {name}» / «بانتظار موافقة {company}.» with «إلغاء الطلب».
Approved → push `notifications.childAdded`, the pending card becomes a child card. Rejected → `notifications.requestRejected`, card text `parent.home.requestRejected`, dismissible.
No tracking, absence or receivers for a pending child.

### 4.7 Medical-note consent per child [S2 screen, note content S3]

Sheet after linking, also from Child details → «الملاحظة الصحية».
- Title «ملاحظة صحية عن {name}» (`consent.medicalTitle`).
- Body `consent.medicalBody`: «إذا عند {name} حالة صحية يحتاج طاقم الباص يعرفها (مثل حساسية أو ربو)، تقدر تسمح للشركة تحفظ ملاحظة عنها.»
- Who: `consent.medicalWho`: «الملاحظة يشوفها طاقم رحلة {name} وصاحب الشركة فقط، وكل مرة أحد يفتحها تنسجل.»
- Primary «أسمح بحفظ ملاحظة صحية», secondary «ما يحتاج».
- After allowing: «أرسل الملاحظة للشركة من الرسائل، وهي تضيفها.» (`consent.medicalHowToSend`) with a button to the company thread.
- Withdraw (Child details): «إلغاء السماح بالملاحظة الصحية» → confirm `consent.medicalWithdrawBody`.
- The parent does **not** see the note's text in the app (brief rule 5 lists only crew and owner). See requests §15.

### 4.8 Notifications permission and install

Shown once after the first child is linked, and from settings.
- iPhone in Safari (not installed): card «أضف باصنا للشاشة الرئيسية» + `onboarding.installBodyIos` + the 3 numbered steps (`onboarding.installStepsIos`) + «تمام، فهمت». Do not call the permission API there (it fails on iOS outside an installed PWA).
- Installed iPhone / Android / desktop: pre-prompt «خلك على علم» / `onboarding.notifyBody` → «تفعيل الإشعارات» (calls the browser prompt) · «بعدين».
- Denied: `onboarding.notifyDenied`; Home shows nothing extra, Settings shows «مقفلة» with help.
- Android not installed: optional install card with `onboarding.installBodyAndroid` + «تثبيت» (uses `beforeinstallprompt`).

### 4.9 Home — child cards (the main screen)

Layout (top → bottom)
1. Top bar: small «هلا {name}», large title «أبناؤك». Left: refresh is pull-to-refresh (no button); after refresh «آخر تحديث {ago}» (`parent.home.updatedAgo`) under the title.
2. Announcement banner (only if an unread announcement exists): «إعلان من {company}» + first line of text + «عرض» → notification detail. Dismiss marks it read.
3. Child cards, one per child. Order: children with something happening now first (on a running trip, a safety state), then by name.
4. Pending request cards (4.6).
5. Text button «+ إضافة طالب» (`parent.home.addChild`).

Child card layout
- Row 1: initial-letter avatar (first letter of the name, decorative, `aria-hidden`), child name (17 pt semibold), school (secondary text). Chevron (pointing left in RTL) → Child details.
- Row 2 — **headline** (22 pt semibold): the current state (table below), with an icon. Never color alone.
- Row 3 — caption (15 pt secondary): time / receiver / next trip; then «حسب تسجيل طاقم الباص» (`parent.home.statusSource`) when the line comes from a crew record.
- Row 4 — actions (pill buttons, ≥ 44 px): «تتبع الباص» (only when the server says tracking is allowed now), «تبليغ غياب», «السجل».
- Delayed: a chip «متأخرة» (`parent.home.statusDelayed`) next to the headline.
- Whole card has one accessible name: `a11y.childCard` = «{name}، {status}».

Status table (first matching row wins; computed from server data, Asia/Riyadh "today")

| # | Situation | Headline | Caption | Tone | Track button |
|---|---|---|---|---|---|
| 1 | Way home, no one to receive, child with crew | «مع طاقم الباص» `statusWithCrew` | «ما كان فيه أحد يستلم. تواصل مع الشركة.» + button «رسالة للشركة» | attention (Danger icon + text) | if trip running |
| 2 | Trip moved past the child's stop / school with no boarding recorded | «ما تم تسجيل الركوب» `statusDidNotBoard` | «مر الباص الساعة {time}. إذا عندك سؤال تواصل مع الشركة.» | attention | no |
| 3 | Boarded, not yet dropped | «في الباص» `statusOnBoard` | «ركوب الساعة {time}» | info (Primary) | yes |
| 4 | Trip running, not boarded yet, bus near | «الباص قريب منكم» `statusNear` | ETA if available [S4] | info | yes |
| 5 | Trip running, not boarded yet | «الباص في الطريق لكم» `statusOnTheWay` | — | info | yes |
| 6 | Absence reported for the current/next trip | «غياب: {trip}» `statusAbsent` | — | neutral | no |
| 7 | Way home, handed over | «تم التسليم لـ{receiver}» `statusHandedOver` | «{relation} · الساعة {time}» | done (neutral + check icon) | no |
| 8 | Morning, dropped at school | «نزول في المدرسة» `statusAtSchool` | «الساعة {time}» | done | no |
| 9 | Before a trip today | «رحلة الذهاب الساعة {time}» / «رحلة العودة الساعة {time}» | — | neutral | no |
| 10 | Company day off | «إجازة اليوم، ما فيه رحلات» `statusHoliday` | «الرحلة الجاية: {trip} {day} {time}» | neutral | no |
| 11 | No trips today (weekend, no enrollment today) | «ما فيه رحلات اليوم» `statusNoTrips` | next trip as above | neutral | no |
| 12 | Linked but not on any trip yet | «بانتظار الشركة تحدد الرحلة» `statusNotAssigned` | — | neutral | no |

Notes
- Row 8 stays until رحلة العودة becomes relevant (30 min before its scheduled time), then row 9 for the return trip.
- No green anywhere: "done" uses the neutral text color with a check icon; "info" uses Primary; "attention" uses Danger for the icon and headline only, never a red card background.
- Refresh: realtime/polling while any child is on a running trip (every 15 s when visible, stop when hidden). Otherwise on open and pull-to-refresh.

States
- Loading: two skeleton cards. Text for screen readers `parent.home.loading`.
- Error: inline error card above the cards; keep showing the last data with «آخر تحديث {ago}».
- Offline: offline banner; cards stay with their last time.
- Empty: 4.5.

### 4.10 Child details [S2]

Top bar: child's name. Sections (grouped list, iOS style)
1. «المدرسة» · «شركة النقل» · «الباص» (bus name as the company set it).
2. «رحلات اليوم»: «رحلة الذهاب — الساعة {time}» / «رحلة العودة — الساعة {time}» or «ما فيه».
3. Rows with chevrons: «المستلمون المعتمدون» (→ 4.14, with count) · «سجل الرحلات» (→ 4.13) · «الغياب» (→ 4.12) · «الملاحظة الصحية» («مسموح للشركة تحفظها» / «غير مسموح», → 4.7).
4. «تواصل مع الشركة» → company thread.
5. Footnote `parent.child.noDriverCall`: «للسلامة، ما فيه اتصال مباشر بالسائق وقت السواقة. تواصل مع الشركة.» (we never show the driver's phone to parents).

### 4.11 Live tracking [S2 layout, S4 live data]

Visible only when the server allows it: parent of a child enrolled on this trip, trip running (R-21). The app never caches positions (R-92).

Layout
- Map on top (≈ 55 % of the screen). Shows **only** the bus marker and this family's stop marker («محطتكم»). No route line, no other stops (R-22). Map aria-label `a11y.map` «خريطة موقع الباص. الحالة مكتوبة تحت الخريطة.»
- Floating back button (top right) and, if several children are on running trips, a segmented control with their names at the top («اختر الطالب»).
- Bottom sheet (28 px top corners, handle `a11y.sheetHandle`), two heights (half / full):
  1. Headline (22 pt): «الباص في الطريق لكم» / «الباص قريب منكم» / «{name} في الباص».
  2. Sub-line: «في الطريق للمدرسة» or «في الطريق للبيت» when on board.
  3. ETA [S4]: «يوصل بعد حوالي 5 دقائق» (`parent.track.eta` + `minutesAway(n)`) with «الوقت تقريبي». Hidden if the server has no ETA.
  4. «آخر تحديث للموقع {ago}» (`timeAgo`). If older than 2 minutes: replace with «الموقع ما تحدّث من {ago}. ممكن الباص بمكان ما فيه نت.» (`parent.track.stale`), icon, no alarm color.
  5. Rows: «الرحلة» = رحلة الذهاب/العودة · «الباص» = bus name · «حالة {name}» = headline from 4.9.
  6. Delayed: «الرحلة متأخرة شوي».
  7. Secondary button «رسالة للشركة».

When tracking is not allowed (any of these → no map, a simple card)
- Trip not running: «الموقع يظهر وقت الرحلة بس» / «تقدر تشوف الباص هنا أول ما تبدأ الرحلة.» + «الرحلة الجاية: {trip} {day} {time}».
- Trip ended while open: «انتهت الرحلة» / «آخر حالة لـ{name}: {status}»; map removed at once.
- Absence for this trip: «غياب مسجل» / `parent.track.absentBody` (see request to Security §15).
- Refused: `parent.track.noAccess`.
- Map tiles fail (also the case in this sandbox): grey map area with «ما قدرنا نحمّل الخريطة. حالة الرحلة تحت تتحدّث عادي.»; the sheet keeps working.

Refresh every 10 s while visible; pause when the page is hidden.

### 4.12 Report absence [S2]

Layout (`parent.absence.*`)
1. Title «تبليغ غياب».
2. «مين بيغيب؟» — chips with children's names (pre-selected when opened from a card; hidden when one child).
3. «متى؟» — segmented «اليوم» · «بكرة» · «تاريخ ثاني» (native date picker, next 30 days, school days only; a day with no trips shows «ما فيه رحلات في هاليوم.»).
4. «أي رحلة؟» — segmented «رحلة الذهاب» · «رحلة العودة» · «الرحلتين».
   Under each option the cutoff: «آخر وقت للتبليغ: {time}». If passed, the option is disabled with «فات وقت التبليغ لهالرحلة» and the line «تواصل مع الشركة مباشرة.» + link to messages.
5. Primary «تأكيد الغياب» → «جاري التبليغ…».
6. Section «الغياب الجاي»: rows «{name} · {trip} · {date}» each with «إلغاء الغياب» (until the cutoff). Empty: «ما فيه غياب مسجل.»

Rules
- Cutoff = scheduled trip start − company setting (`owner.settings.absenceCutoff`, proposal: 30 min). Server enforces it; the UI only displays it.
- No reason field (minimum data).
- Success: sheet with check icon «تم تسجيل الغياب» / «الغياب يظهر للسائق والمرافق في قائمة الرحلة.»; push `notifications.absenceConfirmed` to every guardian of the child.
- Cancel: confirm «تلغي غياب {name} ({trip}، {date})؟» → toast «تم إلغاء الغياب.»; after cutoff `parent.absence.cancelTooLate`.
- Duplicate: `parent.absence.duplicate`. Offline: button disabled with `errors.offlineAction` (an absence must reach the crew; we never queue it silently).
- Multi-day ranges: [LATER].

### 4.13 History [S2]

Layout (`parent.history.*`)
1. Title «سجل الرحلات»; child chips if several children.
2. Month header with «الشهر اللي قبل» / «الشهر اللي بعد» arrows (RTL: "previous" arrow on the right).
3. Day groups (newest first), header = «الأحد، 3 يناير». Each day: up to two rows:
   - «ذهاب» — «ركوب 6:52 ص» · «نزول في المدرسة 7:20 ص»
   - «عودة» — «ركوب 1:05 م» · «تسليم لـ{receiver} ({relation}) 1:40 م» or «تسليم لولي الأمر {receiver} 1:40 م»
   - or «غياب مبلغ عنه» / «ما تم تسجيل الركوب» / «ما فيه رحلة»
   - Corrections show «تم تصحيح التسجيل {time}» under the row (events are append-only, R-33).
4. Footnote «السجل حسب تسجيل طاقم الباص.» and `parent.history.retentionNote` (only once Security confirms the retention period, P-04).

States: loading skeleton rows; empty «ما فيه سجل لهالشهر.»; error/offline common.

### 4.14 Authorized receivers [S2 screens, S4 enforcement at handover]

Receivers are per child (R-30). Adding someone can be applied to all the parent's children in one go.

Layout (`parent.receivers.*`)
1. Title «المستلمون المعتمدون»; child chips if several.
2. Intro «عند الرجوع للبيت، طاقم الباص يسلّم {name} لأحد من هالقائمة فقط.»
3. First group «ولي الأمر» — the parent («أنت») and any other linked guardian, each with «مسموح دايم». Not removable here.
4. Second group — receivers: row = name (17 pt) + relation (secondary) + phone if any (`dir="ltr"`). Trailing delete icon button (aria-label «حذف {receiver}»).
5. Empty second group: «ما أضفت أحد غيرك. إذا أحد ثاني يستلم أحيانًا، أضفه هنا.»
6. Primary «إضافة مستلم».
7. Footnote «طاقم الباص يشوف الاسم وصلة القرابة فقط.»

Add sheet «مستلم جديد»
- «الاسم» (required, 2–60 chars, placeholder «الاسم الأول واسم العائلة»).
- «صلة القرابة» — chips: الأب · الأم · الأخ · الأخت · الجد · الجدة · العم · العمة · الخال · الخالة · سائق العائلة · غير ذلك (`common.relations`). Required.
- «رقم الجوال (اختياري)» — Saudi phone rules as 4.1; hint «يساعد الشركة في التواصل إذا احتاجت.»
- Checkbox «نفس المستلم لكل أبنائي» (only with 2+ children).
- «حفظ» → toast «تمت إضافة {receiver}.»
- If a trip of this child is running: note «إذا الباص بدون نت، ممكن يتأخر وصول التغيير للطاقم شوي.»

Remove: alert «تحذف {receiver}؟» / «بعد الحذف ما يقدر طاقم الباص يسلّم {name} لـ{receiver}.» → «حذف» (Danger) / «إلغاء» → toast «تم حذف {receiver}.»
Every change notifies the other guardians (`notifications.receiversChanged`) and is audit-logged (R-30, R-60).
Limit: 8 receivers per child (proposal) → `parent.receivers.limitReached`.
Offline: add/remove disabled (`errors.offlineAction`).

### 4.15 Notifications list [S2]

- Title «الإشعارات». Groups «اليوم» / «أمس» / date.
- Row: icon by type, title (bold if unread), body (2 lines), time. Tap → the related screen (child card, tracking if running, invoice, thread, announcement detail).
- Opening the tab marks all as read; the tab badge shows the unread count (`newNotifications(n)` for screen readers).
- Empty: «ما فيه إشعارات للحين.» / «هنا يوصلك وقت الركوب والنزول، وإعلانات الشركة.»
- If push is off on this device: top card «الإشعارات مقفلة على هالجهاز.» + «كيف أفعّلها؟» → 4.8 help.
- Texts: §11.

### 4.16 Payments [S2 list + detail; S3 Tap flow]

Amounts, lines and statuses come only from the server (R-70, R-71). The client never shows "paid" from the Tap redirect (R-75).

Payments tab (`parent.payments.*`)
1. Title «المدفوعات».
2. Summary card «المستحق عليك» — total due «{amount} ر.س» or «ما عليك شي حاليًا.»
3. «الفواتير» list: row = «فاتورة {period}» + «عن: {names}» + amount + status chip: «مستحقة» · «متأخرة» (Danger text) · «قيد التأكيد» · «مدفوعة» · «ملغاة». Due date «آخر موعد: {date}».
4. Empty: «ما فيه فواتير للحين.»

Invoice detail «تفاصيل الفاتورة»: الشركة · رقم الفاتورة · البنود (lines from server) · الإجمالي · آخر موعد. Primary «ادفع {amount} ر.س» + note «بتنتقل لصفحة Tap للدفع، وبعدها ترجع هنا.»

Pay flow (state machine)
1. Tap «ادفع» → server creates the charge for this invoice (amount from server) → button «جاري فتح صفحة الدفع…» → redirect to Tap.
2. Return page (`?tap_id=` only): full-screen «جاري تأكيد الدفع…» / «لا تقفل الصفحة. نتأكد من الدفع مع Tap.» The page asks the server to verify, then polls the invoice status every 3 s up to 30 s.
3. Server says **paid** → check icon «تم الدفع» / «تأكد دفع {amount} ر.س لفاتورة {period}.» + «تاريخ الدفع» + «رقم العملية» + «رجوع للفواتير».
4. Server says **failed** → «ما تم الدفع» / «ما تأكد الدفع. تقدر تحاول مرة ثانية. إذا انخصم مبلغ من حسابك، تواصل مع الشركة.» + «حاول مرة ثانية».
5. Still unknown after 30 s → «الدفع قيد التأكيد» / «ممكن ياخذ التأكيد شوي. بنرسل لك إشعار أول ما يتأكد. لا تدفع مرة ثانية.» The invoice shows «قيد التأكيد» and the pay button is replaced by `parent.payments.cannotPayPending`.
6. User came back without paying (Tap cancel) → «رجعت بدون ما تكمل الدفع.» back on the invoice.
Push `notifications.paymentConfirmed` / `paymentFailed` arrive when the server decides.
Offline: pay disabled.

### 4.17 Messages [S2 list; S3 thread]

- Tab «الرسائل»: one conversation per company the parent's children ride with. Row: company name, last message (1 line), time, unread dot.
- Empty: «ما فيه رسائل.» / «إذا عندك سؤال، اكتب للشركة هنا.» + «رسالة جديدة».
- Thread: top bar = company name + left action «اتصال بالشركة» (tel: company phone, if the company set one). Pinned note at top «للأمور العاجلة اتصل بالشركة.»
- Bubbles: mine on the right (Primary bg, white text), company on the left (card bg). Time under each group. Plain text only; links shown as text (R-95).
- Composer: multiline, placeholder «اكتب رسالتك…», send icon button (aria-label «إرسال»), counter appears after 1800 chars; over 2000 → `parent.messages.tooLong`.
- Send states: «جاري الإرسال…» → «انرسلت» → failure «ما انرسلت. اضغط عشان تعيد الإرسال.» Offline: composer disabled with `errors.offlineAction`. Blocked by company: `parent.messages.blocked`.
- No read receipts, no attachments, no typing indicator.

### 4.18 Settings «حسابي» [S2]

Grouped list (`parent.settings.*`)
1. «الحساب»: الاسم (editable) · رقم الجوال (read-only, `dir="ltr"`) + footnote «لتغيير رقم الجوال تواصل مع الشركة.» (R-54).
2. «أبناؤك»: list → Child details.
3. «المظهر»: segmented «تلقائي» · «فاتح» · «داكن» (default تلقائي, saved on device).
4. «الإشعارات»: status «شغالة» / «مقفلة» + «كيف أفعّل الإشعارات؟» + footnote «تنبيهات الركوب والنزول والتسليم توصلك دايم ما دامت الإشعارات شغالة.» (no per-type switches; [LATER] if asked).
5. «الخصوصية»: «البيانات اللي نجمعها وليش» (→ consent, read-only) · «طلب نسخة من بياناتي» (→ toast `dataExportSent`) [S3] · «طلب حذف الحساب».
6. «تغيير الدور» (only with several roles).
7. «تسجيل الخروج» (Danger text) → alert «تسجيل الخروج؟» / «ما راح توصلك إشعارات على هالجهاز بعد الخروج.»
8. Footer «الإصدار {v}».

Delete account request [S3]
- Screen «طلب حذف الحساب»: `deleteBody` («إذا وافقت، نحذف حسابك وبياناتك الشخصية خلال 30 يوم.»), `deleteKeep` (safety records kept without the name), button «أرسل طلب الحذف» (Danger).
- With unpaid invoices: `deleteBlockedUnpaid` shown above the button (the server decides whether the request is allowed).
- After sending: «وصل طلبك. بنبلغك لما يتم.»; settings row becomes «طلب الحذف قيد المراجعة» + «إلغاء طلب الحذف».

---

## 5. Parent ↔ child linking model (decision)

**Recommended: the company registers the student; the parent claims the student with a one-time invite code. A parent can also send a "request to add a child" that the company approves.**

How it works
1. Company owner adds the student (name, school, grade, route/stop, guardian phone) in «الطلاب».
2. Owner taps «إنشاء رمز ربط» for one guardian phone → server creates an 8-digit code: single use, bound to that student **and** that guardian phone, valid 7 days, revocable. Owner shares it by SMS/WhatsApp (share sheet) or prints it.
3. Parent signs in with OTP (proves the phone), enters the code (or opens the `#code` link), sees name + school + company, confirms. Server checks code + phone match, links, audit-logs.
4. A second guardian gets their own code for their own phone (R-54: company owner decides).
5. Without a code: the parent sends a request (4.6). The company approves (creating/linking the student) or rejects.

Why
- **Safety.** Linking gives access to live bus location and handover rights. If parents could add any child freely, anyone could attach themselves to a stranger's child (T2, T3). The company actually knows the family; it is the right authority.
- **Two factors.** The code (something the company gave) + OTP on the phone the company registered. A leaked code alone is useless on another phone; a recycled phone number alone gets nothing without a code.
- **Not phone auto-match.** Linking automatically by phone number is easy but unsafe: a typo by staff or a recycled number would hand a child's location to a stranger.
- **Practical.** 8 digits are easy on an Arabic numeric keyboard (no Latin letters to type), easy to read on the phone, and work by link, SMS or paper.
- **Minimum data.** The parent types nothing about the child in the main path.
- **No oracle.** Every failure shows the same message; attempts are rate-limited (R-56).

---

## 6. Driver flow [S3 screens, S4 safety]

Design rules: targets ≥ 56 px, main action 64 px full width at the bottom, 20 pt+ text for the next stop, high contrast, no typing, no scrolling needed for the main action. Screen wake lock while a trip runs. Recording buttons disabled while GPS speed > 10 km/h, with overlay «وقّف الباص عشان تسجّل» (`driver.trip.moving`). Every action that changes data gets a short haptic (if supported).

### D1 Today's trips «رحلات اليوم»
- Cards: «رحلة الذهاب · {route}», time, «الباص: {bus}», status chip «ما بدأت» / «جارية» / «انتهت».
- Main action on the next trip: «ابدأ الرحلة» (or «كمّل الرحلة» if running). Before the start window: disabled with «الرحلة تبدأ الساعة {time}» (window proposal: 60 min before).
- Empty: «ما عندك رحلات اليوم.» Offline: list from the last sync, marked with «آخر تحديث {time}».

### D2 Start sheet
- Title «تبدأ {trip}؟», «المسار: {route} · الباص: {bus}».
- Checks (icons, not checkboxes): «خدمة الموقع شغالة» (or `checkLocationOff` with a button to retry), «خلّ التطبيق مفتوح طول الرحلة عشان يوصل موقع الباص للأهالي.», «تأكد إن الجوال مشحون.»
- Primary «ابدأ» → «جاري بدء الرحلة…» → toast «بدأت الرحلة». Starting offline is allowed (queued); the sync pill shows it.
- The trip roster, receivers lists and guardian phones for this trip are downloaded at start (minimum data, cleared at end and on logout, R-85). Medical notes are **not** downloaded (R-44).

### D3 Running trip
- Top bar: trip name, sync pill (`crew.syncOnline` / `syncOffline` / `syncSending` / `syncAllSaved`, tap → «باقي 3 تسجيلات ما انرسلت» via `unsynced(n)`), emergency button «طوارئ» in the top **left** corner (away from the thumb's main zone, outlined Danger).
- Offline banner (when offline): `crew.offlineBanner` + `crew.offlineParentsNote`.
- Big card «المحطة الجاية»: stop name (24 pt), «ركوب: {n}» / «نزول: {n}», «في الباص: {n}».
- Line «باقي 4 محطات» (`stopsLeft(n)`); text button «كل المحطات» opens the ordered list (done stops dimmed with time).
- Bottom main button «وصلت المحطة» (64 px). [LATER: auto-arrival by GPS]
- When there is an attendant: note «المرافق يسجّل الركوب والنزول في هالرحلة.» The driver can still record when stopped (fallback); both see the same list when online.
- After the last stop: the main button becomes «إنهاء الرحلة».

### D4 At a stop
- Header «أنت في المحطة» + stop name.
- One row per child expected here (name 20 pt). Medical badge «ملاحظة صحية» if the child has one (opens the medical sheet, §7).
  - Morning: two big buttons per row «ركب» / «ما ركب». Reported absence: row greyed, «غياب مبلغ عنه», no buttons needed.
  - Way home: «تسليم» per child → handover sheet (§8). Also «ما فيه أحد يستلم».
  - School stop, morning: one button «نزول الكل في المدرسة» → confirm «تسجيل نزول {count} في المدرسة؟» (list with names to uncheck one if needed).
  - School stop, way home: rows with «ركب» / «ما ركب» for every child of the trip.
- Each record shows a toast «تم تسجيل {action}: {name}» with «تراجع» for 10 s. Notifications to parents are sent **after** the undo window closes.
- Bottom «المحطة اللي بعدها» — disabled until every child has a state; tapping it while disabled shows «حدد حالة كل طالب قبل ما تتحرك.» Leaving the stop sends `didNotBoard` / `didNotBoardSchool` for children marked «ما ركب».

### D5 End trip (rule 1, R-32)
1. «إنهاء الرحلة» → server check (or local check when offline).
2. **Blocked** (any child boarded without a drop/handover) → full-screen sheet that cannot be swiped away:
   - Icon (person + bus, Danger color), title «باقي طالب في الباص» (`crew.end.blockedTitle`), body «ما تقدر تنهي الرحلة لين يتسجل نزول كل الطلاب.»
   - «مسجّل إنهم في الباص:» then one row per child, name 22 pt, with the action needed: «تسليم» (way home → handover sheet) or «تسجيل النزول» (morning, at school).
   - Status line: «وصل تنبيه لصاحب الشركة.» (after server ack) or «بنرسل التنبيه لصاحب الشركة أول ما يرجع النت.»
   - Secondary «اتصال بالشركة».
   - Strong vibration pattern once; no looping sound (the driver may be driving when it appears late — it only appears after he taps end, i.e. when stopped).
   - Push `notifications.leftOnBoardDriver` to the driver and `leftOnBoardOwner` to the owner (R-32).
3. Not blocked → «تفقّد الباص قبل الإنهاء» / «امش لآخر الباص وشيّك على كل المقاعد. تأكد ما فيه طالب نايم أو باقي.» + checkbox «تفقّدت الباص وما فيه أحد» + «إنهاء الرحلة» (enabled after the checkbox). The check is recorded with the end event (request to Code).
4. Done → «انتهت الرحلة» / «يعطيك العافية.» → D1. Location sharing stops immediately.
5. Unresolved stops (a child with no state) → `crew.end.unresolvedStops`, back to the stop list.

### D6 Emergency
- Tap «طوارئ» → sheet «طوارئ» with three big buttons:
  1. «اتصال 911» (`tel:911`; the number is a config value, owner confirms).
  2. «اتصال بالشركة» (`tel:` company phone).
  3. «إرسال بلاغ للشركة» — **hold 2 s** to send (ring fills; `crew.emergency.holdHint`) to avoid pocket taps. Sends time + last location to the owner (`notifications.emergencyOwner`).
- After server ack: «وصل البلاغ للشركة الساعة {time}، مع موقع الباص.» Offline: «ما فيه نت والبلاغ ما وصل. اتصل بالشركة أو 911.» and the alert is queued («بنرسل البلاغ أول ما يرجع النت.»). Never claim the company got it before the ack.
- Parents are not notified automatically; the company decides (announcement/message).

### D7 Offline and sync
- Everything on D3–D5 works offline; each record gets a client id and time (R-80, R-82).
- Pill states as above; failed sync «ما قدرنا نرسل. بنحاول تلقائيًا.»; rejected events → `errors.syncRejected` (owner is told by the server).
- Handover lists come from trip start when offline: the handover sheet shows «القائمة من بداية الرحلة. تحتاج نت عشان تتحدّث.»
- Location: `driver.trip.locationLost` when GPS fails; `driver.trip.keepOpenReminder` when the app returns from background.

---

## 7. Attendant flow [S3 screens, S4 safety]

### A1 Today's trips
Same cards as D1 with «فتح الرحلة». Before the driver starts: «بانتظار السائق يبدأ الرحلة.» and recording is disabled (`attendant.trip.notStarted`, R-34).

### A2 Trip roster
- Top: trip name, sync pill.
- Segmented filter with counts: «في الباص» · «ما ركبوا» · «نزلوا» · «غياب».
- Search field «ابحث بالاسم» (typing is fine; the attendant is not driving).
- List rows: name (20 pt), stop name, state chip, medical badge if any. Tap row → the one action that makes sense now (morning: ركب → later نزل at school; way home: ركب at school → «تسليم» at the stop). Long-press → all actions incl. «تصحيح».
- Floating bottom button «مسح بطاقة الطالب» (64 px) → camera scanner (QR on the student card), continuous scan: each valid scan records and shows the toast; the scanner stays open for the next child.
- Toast after each record: «تم تسجيل ركوب {name}» / «تم تسجيل نزول {name}» + «تراجع (10 ثوانٍ)» (`attendant.trip.undoIn` with `seconds(n)`). After 10 s: `attendant.trip.undoExpired` → «تصحيح» flow (`crew.correction.*`, reason chips, server appends a correction event, R-33).
- Scan errors: «ما تعرفنا على البطاقة. سجّل بالاسم.» · «هذا الطالب مو على هالرحلة.» · «ركوب {name} مسجّل من قبل.» · absence: «فيه غياب مبلغ عنه لـ{name}. تسجّل الركوب؟» (confirm). Camera denied: `attendant.trip.cameraDenied`.

### A3 Medical note sheet (rule 5, R-42..R-44)
- Opened from the badge. Title «ملاحظة صحية · {name}».
- **Before** showing the text: notice «يتسجل اسمك ووقت فتح هالملاحظة.» + button «عرض الملاحظة». Only this tap calls the server (which logs the view).
- Then the text (17 pt) + «الملاحظة تتقفل لما تسكّر الصفحة.» The text is kept only in memory; closing the sheet clears it.
- Offline: «تحتاج نت عشان تفتح الملاحظة الصحية. إذا الحالة طارئة اتصل 911 أو بالشركة.» (see §15 for the trade-off).
- No note: «ما فيه ملاحظة صحية.» Refused: «ما تقدر تفتح هالملاحظة.»

---

## 8. Handover on the way home (rule 3, R-31) [S4]

At a home stop, for each child on board for this stop: «تسليم» → sheet:

1. Title «تسليم {name}», question «مين استلم؟»
2. Group «أولياء الأمر»: each linked guardian by name, and the option «ولي الأمر بنفسه» (records the guardian's name).
3. Group «المستلمون المعتمدون»: rows «الاسم · صلة القرابة», 56 px each.
4. Separate, lower: «الشخص مو في القائمة» and «ما فيه أحد يستلم».

Tapping a person records the handover with the receiver's name and the **server time** (client time kept for offline) → toast «تم التسليم لـ{receiver} الساعة {time}» + «تراجع» 10 s → push `notifications.handedOver` to the guardians after the undo window.

«الشخص مو في القائمة» → no record, the child stays on board:
- Title «لا تسلّم {name}», body «نسلّم بس لأحد من القائمة. اطلب من ولي الأمر يضيف الشخص في التطبيق، وبعدها حدّث القائمة.»
- Buttons «اتصال بولي الأمر» (tel: guardian phone) · «تحديث القائمة» (online only; offline → `refreshOffline`).
- Status «وصل تنبيه لصاحب الشركة.» (`notifications.unknownReceiverOwner`, R-31).
- Once the parent adds the person (4.14) and the crew refreshes, the name appears and can be chosen. No free-text name path for crew — this is what keeps rule 3 strict.

«ما فيه أحد يستلم» → confirm sheet «خلّ {name} في الباص» / «بنبلغ ولي الأمر وصاحب الشركة. كمّل الرحلة، والشركة تحدد مكان التسليم.» → push `notifications.noReceiver` (guardians) + `noReceiverOwner`. The child stays «في الباص», so the trip cannot end until a handover is recorded later (e.g. to a guardian who comes to the company, or a receiver added meanwhile).

Who does it: the attendant if the trip has one; otherwise the driver (bus stopped).

---

## 9. Company owner dashboard [S3]

### 9.1 Overview «نظرة عامة» (top → bottom)
1. **«تنبيهات تحتاج تصرّف»** — red-bordered cards, newest first, each with the main action:
   - «باقي طالب في الباص: {name}» / «{bus} · {route} · حاول السائق ينهي الرحلة الساعة {time}» → «اتصال بالسائق» · «عرض الرحلة».
   - «بلاغ طوارئ من {bus}» → map with location, «اتصال بالسائق».
   - «ما فيه أحد يستلم {name}» · «محاولة تسليم {name} لشخص مو في القائمة».
   - «{trip} · {route} ما بدأت» (15 min after schedule, proposal).
   - «ما يوصل موقع {bus}» (no position for 5 min on a running trip, proposal).
   An alert clears itself when the cause is resolved (child dropped, trip started…). Empty: «ما فيه تنبيهات الحين.»
2. **«رحلات شغالة الحين»** — one row per running trip: «{bus} · {route}», «في الباص: {n} · باقي 3 محطات», sync/location freshness, → live trip view (all stops, roster, map).
3. **«اليوم بالأرقام»** — four tiles: «رحلات اليوم» · «في الباصات الحين» · «غياب اليوم» · «ما تم تسجيل ركوبهم».
4. **«تحتاج متابعة»** — «طلبات إضافة طلاب» · «فواتير متأخرة» · «محادثات جديدة» with counts → the tab.

Live updates every 15 s while visible. Alerts also arrive by push (§11).

### 9.2 Manage tabs (each: list + search + «إضافة» + detail/edit sheet; empty state = the `empty` key)
- **الرحلات**: «اليوم» (status, crew, progress) · «الجدول» (route, bus, driver, attendant or «بدون مرافق», start time, days).
- **الطلاب**: list with «مربوط بولي أمر» / «بانتظار الربط»; detail: name, school, grade, route, stop, guardian phone(s), receivers (read, with phones), medical note (only if the guardian allowed it; viewing it shows «فتح الملاحظة يتسجل.»), «رمز الربط» (create/share/revoke: «صالح لين {date}، ولمرة وحدة.»), «بطاقة الطالب» print (QR) [S4]. Sub-section «طلبات الإضافة» with «قبول» / «رفض».
- **المسارات**: stops in order (drag to reorder, «اسحب المحطات لترتيبها.»).
- **الباصات**: name, plate, seats.
- **الطاقم**: add driver or attendant by phone (R-53), deactivate.
- **المدارس**: name, district.
- **المدفوعات**: fees, issue invoices, statuses; note «المبالغ تنحسب من الرسوم المحفوظة، والحالة تتحدّث بعد تأكيد Tap فقط.»
- **التقويم**: days without trips with a reason shown to parents (feeds 4.9 row 10).
- **الإعلانات**: audience (all / route / school) + text → push to parents.
- **المحادثات**: threads per parent; «إيقاف الرسائل من هذا الحساب» (R-57).
- **التقارير**: attendance, trips, payments, «سجل فتح الملاحظات الصحية», «سجل التغييرات» (R-60). CSV export [LATER].
- **الإعدادات**: company name, «جوال الشركة للأهالي», «آخر وقت لتبليغ الغياب» (minutes before trip start).

---

## 10. Platform owner [S3]
Tabs: الشركات (add with owner phone, city; «فعّالة»/«موقوفة»; suspend confirm «توقف {company}؟ ما يقدر أحد منها يدخل لين تفعّلها.») · الباقات (name, monthly price, max students, max buses) · الاشتراكات (company, plan, period, «فعّال»/«منتهي», «تجديد») · الفواتير (list, «مدفوعة»/«مستحقة»). Footnote `platform.privacyNote`.

---

## 11. Notifications (push + in-app)

Same text for push and the in-app list. Push bodies never contain medical info or exact addresses (R-44). `{time}` = Riyadh time «1:40 م». `{trip}` = «رحلة الذهاب» / «رحلة العودة». Sent to **every** linked guardian of the child.

| Event | To | Key | Title / body | When |
|---|---|---|---|---|
| Bus near | guardians | `busNear` | «الباص قريب منكم» / «جهّزوا {name}، الباص قرّب يوصل.» | Once per child per trip, when the server decides the bus is near (proposal: the stop before, or ~1 km). Siblings at one stop → one push with `joinNames()`. |
| Boarded | guardians | `boarded` | «{name} في الباص» / «تم تسجيل الركوب الساعة {time} · {trip}.» | After the 10 s undo window. |
| Dropped at school | guardians | `droppedSchool` | «نزول {name} في المدرسة» / «تم تسجيل النزول الساعة {time}.» | After undo window. |
| Handed over (home) | guardians | `handedOver` | «تم تسليم {name}» / «المستلم: {receiver} ({relation}) الساعة {time}.» | After undo window. |
| Did not board (home stop) | guardians | `didNotBoard` | «ما تم تسجيل ركوب {name}» / «مر الباص على محطتكم الساعة {time}. إذا عندك سؤال تواصل مع الشركة.» | When the crew leaves the stop. Not sent if absence was reported. |
| Did not board (school, way home) | guardians | `didNotBoardSchool` | «ما تم تسجيل ركوب {name} من المدرسة» / «تحرك الباص من المدرسة الساعة {time}. تواصل مع الشركة أو المدرسة للتأكد.» | When the bus leaves school. |
| No receiver | guardians | `noReceiver` | «{name} مع طاقم الباص» / «ما كان فيه أحد يستلم عند المحطة. تواصل مع الشركة عشان تتفقون على الاستلام.» | On «ما فيه أحد يستلم». |
| Trip delayed | guardians on the trip | `tripDelayed` / `tripDelayedBy` | «الرحلة متأخرة» / «{trip} لـ{name} متأخرة شوي. بنبلغك لما يقرب الباص.» (or «…متأخرة حوالي {minutes}.» with `minutes(n)` when the server knows) | When the trip has not started 10 min after schedule (proposal), once. |
| Absence confirmed | guardians | `absenceConfirmed` | «تم تسجيل الغياب» / «{name} · {trip} · {date}.» | On report. |
| Announcement | audience | `announcement` | «إعلان من {company}» / «{text}» | On send. |
| Invoice issued | guardians | `invoiceIssued` | «فاتورة جديدة» / «فاتورة {period} بمبلغ {amount} ر.س. آخر موعد {date}.» | On issue. |
| Payment confirmed | payer | `paymentConfirmed` | «تم الدفع» / «تأكد دفع {amount} ر.س لفاتورة {period}. شكرًا لك.» | Only after server verification with Tap. |
| Payment failed | payer | `paymentFailed` | «ما تم الدفع» / «ما تأكد دفع فاتورة {period}. تقدر تحاول مرة ثانية من المدفوعات.» | On server failure. |
| New message | parent | `newMessage` | «رسالة من {company}» / «{text}» (first 100 chars) | On message. |
| Child added / request rejected | requester | `childAdded` / `requestRejected` | see copy | On decision. |
| Receivers changed | other guardians | `receiversChanged` | «تغيّرت قائمة المستلمين» / «{by} {action} {receiver} لـ{name}.» | On change (R-30). |
| Child left on board | driver | `leftOnBoardDriver` | «باقي طالب في الباص» / «ما تسجّل نزول {name}. تأكد قبل إنهاء الرحلة.» | On blocked end (R-32). |
| Child left on board | owner | `leftOnBoardOwner` | «باقي طالب في الباص» / «{bus} · {route}: حاول السائق ينهي الرحلة وما تسجّل نزول {name}. تواصل مع السائق.» | Same. |
| No receiver / unknown receiver | owner | `noReceiverOwner` / `unknownReceiverOwner` | see copy | On event. |
| Emergency | owner | `emergencyOwner` | «بلاغ طوارئ» / «{bus} · {driver} · الساعة {time}. افتح التطبيق تشوف الموقع.» | On hold-to-send. |
| Trip not started | owner | `tripNotStartedOwner` | «رحلة ما بدأت» / «{trip} · {route} كان موعدها الساعة {time}.» | Proposal: 15 min late. |
| Join request | owner | `joinRequestOwner` | «طلب إضافة طالب» / «وصل طلب جديد من ولي أمر.» | On request. |

Push tap → deep link to the related screen (never containing personal data in the URL, R-97).

---

## 12. Global patterns and states

| State | Pattern |
|---|---|
| Loading (screen) | Skeleton of the real layout; `aria-busy="true"`; SR text `common.loading`. Show cached-in-memory data first if any. |
| Loading (button) | Button text → `…ing` key, disabled, keeps width. |
| Empty | Short title + one sentence + one primary action if there is one. |
| Error | Inline card with `errors.*` + «جرّب مرة ثانية». Never raw server messages. |
| Offline | Banner under the top bar. Parent: read-only. Crew: full function with queue. |
| Success | Toast (4 s) for small actions; full sheet with check icon only for: absence reported, payment confirmed, trip ended, child added. |
| Destructive | Native-style alert with Danger button text, Cancel as default. |
| Undo | Toast with «تراجع» for 10 s for crew records. |
| Pull to refresh | Parent home, notifications, payments, messages. |

---

## 13. Accessibility, RTL and formatting

RTL
- `<html lang="ar" dir="rtl">`. Use logical CSS properties (`margin-inline-start`, `inset-inline-end`).
- Back chevron on the right pointing right; disclosure chevrons point left. Progress and sliders fill right → left. Icons that mean direction are mirrored; icons that do not (clock, check, phone, play) are not.
- Phones, codes, amounts with Latin text, and plate numbers are wrapped in `<bdi>` or `dir="ltr"` so they do not reorder. Inputs for phone/OTP/code: `dir="ltr"`, text aligned to the right edge of the field for visual consistency.
- Tab bar order (right → left): الرئيسية، الإشعارات، المدفوعات، الرسائل، حسابي.

Digits, time, dates, money
- **Display Western digits 0-9** for times, dates, phones, codes and amounts: clearer on small screens, matches SMS codes and bank cards, and avoids mixed-digit confusion. Words stay Arabic («ص»/«م», month names).
- **Accept** Arabic-Indic (٠-٩) and Persian (۰-۹) digits in every input; normalize before validation and before sending.
- Use `Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { timeZone: 'Asia/Riyadh', … })`. Browsers default `ar-SA` to the Hijri (Umm al-Qura) calendar and Arabic-Indic digits, so `ca-gregory` and `nu-latn` must be explicit.
  - Time: `{ hour: 'numeric', minute: '2-digit' }` → «6:45 ص».
  - Day: `{ weekday: 'long', day: 'numeric', month: 'long' }` → «الأحد، 3 يناير».
- Amounts: `Intl.NumberFormat('ar-SA-u-nu-latn', { maximumFractionDigits: 2 })` + « ر.س» → «1,250.5 ر.س»; show 2 decimals only when not whole.
- Phones displayed as `05X XXX XXXX`.
- Relative time with `timeAgo()`; above 24 h show the date.

Type and size (with Design's tokens)
- Body 17 px minimum; captions 15 px; never below 13 px. Parent headline 22 px; driver next stop 24 px.
- Respect the user's text size (rem units); layouts must survive 200 % zoom without clipping Arabic diacritics (line-height ≥ 1.5 for Arabic).

Contrast and color
- Text ≥ 4.5:1, large text and icons ≥ 3:1, in light and dark. Secondary text on cards must pass too.
- State is never color alone: icon + word. No green (brand rule) — "done" = neutral + check icon.

Targets
- ≥ 44 × 44 px everywhere; crew ≥ 56 px; main crew action 64 px; 8 px minimum gap between targets.

Screen readers (VoiceOver / TalkBack)
- Every icon-only button has an `aria-label` from `t.a11y` (`back`, `close`, `emergency`, `scanButton`, `removeReceiver`, `callPhone`, `medicalButton`…).
- Child card = one focusable element named «{name}، {status}» with actions after it.
- Status changes on Home and Tracking go to an `aria-live="polite"` region; crew blocked-end sheet uses `role="alertdialog"` and moves focus to its title.
- Map is `aria-hidden` except its label; all map info is also in the sheet text.
- Toasts `role="status"`; errors linked to fields with `aria-describedby`.
- Hold-to-send has an accessible alternative: with VoiceOver on, a double-tap opens a confirm dialog instead of the hold (`a11y.holdToSend`).

Motion
- `prefers-reduced-motion: reduce` → no map panning animation (jump), no sheet spring, no skeleton shimmer (static), no countdown ring animation (text countdown instead).
- No autoplaying or flashing content.

Haptics and sound (crew)
- Light haptic on each record, success pattern on scan, strong single pattern on blocked end. No looping sounds.

---

## 14. Copy rules for anyone adding strings

1. Add the string to `copy.js` under the right screen; never hard-code Arabic in other files.
2. Use the glossary words (§1). Check: no «حافلة», «مشرف», «الطفل», «كود».
3. Gender-neutral around child names (nouns: ركوب، نزول، تسليم، غياب).
4. Say what was recorded, not what happened in the world.
5. No promise the system cannot keep: no exact ETAs without «حوالي/تقريبي», no "the company will call you", no "delivered" before a server ack.
6. Safety alerts: calm, specific, with the next action.
7. Keep it short: headlines ≤ 5 words, bodies ≤ 2 short sentences.

---

## 15. Requests to other teams

To **Code**
1. Use `copy.js` for all text; insert only via `textContent` (`fill()` does not escape).
2. Linking: definer functions `create_invite(student_id, guardian_phone)` → 8-digit code (single use, 7 days, bound to student + phone, revocable), `claim_invite(code)` (rate-limited, one generic error), `request_child(company_id, name, school, district, note)`, `list_active_companies(query)` (name + city only), owner `approve/reject` request.
3. A single parent RPC that returns, per child, everything the home card needs (status row of §4.9, times, receiver name/relation, `trackable` boolean, next trip, delayed flag), so Home is one call.
4. Crew: delay parent pushes until the 10 s undo window closes; store the end-of-trip "تفقّدت الباص" confirmation with the end event; stop-leave event triggers `didNotBoard*`.
5. Handover: options = guardians («ولي الأمر بنفسه») + authorized receivers only; `refresh_receivers(trip_id)` for the crew; unknown-receiver and no-receiver events create owner alerts.
6. Driver: Screen Wake Lock during a trip; GPS speed check to lock recording above 10 km/h (driver role only); hold-to-send emergency with VoiceOver alternative.
7. Formatting helpers with `ar-SA-u-ca-gregory-nu-latn` + `Asia/Riyadh` (see §13). Digit normalization for every input (phone, OTP, invite code, amounts in owner forms).
8. iOS install hint: detect iOS Safari not standalone and show `onboarding.installStepsIos` instead of calling `Notification.requestPermission()`.
9. Sign-out must unsubscribe the device's push subscription (copy promises «ما راح توصلك إشعارات على هالجهاز بعد الخروج»).
10. Company profile needs a phone field for parents (`owner.settings.companyPhone`) — used by «اتصال بالشركة».
11. Student card QR (owner print) for attendant scanning [S4]; the QR holds an opaque token, not the name.

To **Security**
1. Confirm the linking model (§5) and the generic error for every invite failure.
2. Tracking window: R-21 allows the whole running trip. UX recommends also hiding the bus when the child has a reported absence for that trip, and (optional, stricter) after the child's own drop-off/handover. Please decide.
3. Medical notes offline: R-42/R-44 make them online-only. UX accepts this, with the offline text pointing to 911/the company. Please confirm that the safety trade-off is acceptable, or define a logged offline cache for the running trip only.
4. Should a parent see their own child's medical note (PDPL access right)? Brief rule 5 does not list parents, so the UI does not show it. Please decide with the owner.
5. Confirm retention periods shown to users (`parent.history.retentionNote` = one school year, `deleteBody` = 30 days) match P-04/P-05.
6. Receiver phone is optional (R-30); crew sees name + relation only; owner sees phone. Confirm.
7. Push payloads include the child's first name (needed to be useful). Confirm acceptable, or we switch to generic titles.
8. Company search in «طلب إضافة طالب» exposes active company names + city to signed-in parents. Confirm acceptable.

To **Design**
1. Status tones for the child card: info (Primary), done (neutral + check icon), attention (Danger icon + headline only, no red backgrounds), neutral.
2. Components: child card, status headline, segmented control, chips, bottom sheet (28 px), toast with undo + countdown, sync pill, hold-to-send button with progress ring, full-screen blocked-end sheet, top scrollable tabs with badges, skeletons.
3. Crew sizes: 56 px rows, 64 px main button, 24 px next-stop title.
4. Icons needed: bus, child/person, school, home-stop, check, clock, warning (calm, not a skull/siren), phone, message, scan/QR, medical (cross without red-cross emblem), emergency, sync states, map pin.

To **the lead / owner**
1. Confirm the emergency number (911) and whether parents should be told automatically after an emergency (UX: no, company decides).
2. Provide the privacy policy and terms pages linked from sign-in and consent.
3. Default proposals to confirm: absence cutoff 30 min, receivers limit 8, invite code validity 7 days, bus-near ≈ previous stop / 1 km, trip-not-started alert after 15 min, delayed push after 10 min, driver start window 60 min.

---

## 16. Stage 7 review (2026-12-30)

How it was done: demo mode (`?demo=1`), Playwright at 390×844, light theme, Riyadh time zone. I walked every role: parent (0500000105 and a new parent who linked with code 12345678 typed as Arabic digits ١٢٣٤٥٦٧٨), driver (0500000102), attendant (0500000104), owner (0500000101), staff (0500000111) and platform owner (0500000001). I also read the whole `t.added` block that the Code team added over 6 stages.

### 16.1 What works as specified
- Sign-in: Arabic digits are accepted in the phone and code fields, the OTP field auto-submits, and the resend countdown works.
- First run: name → consent → empty home → link with code → confirm screen → «تمت إضافة…» → prompt to add receivers.
- Parent home cards: headline + time + «حسب تسجيل طاقم الباص». No green anywhere.
- Tracking: the map failed to load (tiles are blocked here) but the bottom sheet kept working. Outside the trip it shows «الموقع يظهر وقت الرحلة بس».
- Absence (with cutoff), history, receivers (guardians always allowed, phone optional), notifications, payments, messages.
- Payments: the slow-confirmation path ends on «الدفع قيد التأكيد… لا تدفع مرة ثانية». Nothing is marked paid from the redirect.
- Driver: start sheet, next-stop card, the handover sheet (guardians + list only), «الشخص مو في القائمة» → «لا تسلّم» + owner alert, «ما فيه أحد يستلم» → the child stays on board.
- End-trip block: the full-screen «باقي طالب في الباص» appears before the walk-through check and cannot be dismissed. The bus walk-through check comes before ending.
- Emergency: 911 / company call, and the alert to the company needs a 2-second press.
- Attendant: roster filters with counts, the medical note behind «يتسجل اسمك ووقت فتح هالملاحظة.»
- Owner: alerts first, «حل الموقف» (return to school / office / handed over at the office), 13 top tabs. Staff see the alert but resolving is for the owner only.
- Platform: suspend sheet with the correct text (`added.platform.suspendText`), and the privacy footnote on every tab.
- No hard-coded Arabic outside `copy.js` (checked by script).

### 16.2 Findings

| # | Rank | Screen | Finding | Fix | Status |
|---|---|---|---|---|---|
| 1 | **Major** | Consent «حقوقك» | It promised «تطلب نسخة من بياناتك أو تطلب حذف حسابك من الإعدادات», but Settings has neither (P-05 not built). This is a promise the system can't keep. | Copy now says «لطلب نسخة من بياناتك أو حذف حسابك، تواصل مع الشركة من «الرسائل».» Code: build `request_data_export` / `request_account_deletion` and the §4.18 rows (keys `parent.settings.delete*`, `dataExport*` are ready), then restore the old wording. | Copy **fixed**; feature open (Code) |
| 2 | **Major** | Attendant / driver roster | There is no correction after the 10 s undo window (§7 A2, R-33). A wrong «ركب» / «نزل» / handover stays wrong, and a wrong «نزل» could let a trip end with a child on board. | Code: long-press → «تصحيح» sheet with `crew.correction.*` (reason chips) → an appended correction event, logged and shown to the owner. | Open (Code) |
| 3 | **Major** | Owner banners and errors | «تواصلوا مع باصنا / معنا» (`added.errors.planLimit`, `added.subscription.bannerSuspended`, `bannerCanceled`) but the app shows no platform contact anywhere, so the owner hits a dead end. | Code/owner: add a platform contact row (phone or email) to owner «الإعدادات» → «اشتراك باصنا», and link it from these banners. `inviteKeyMissing` now says «بلّغ مالك المنصة». | Partly fixed (copy) |
| 4 | **Major** | Driver end-trip block | When a child was kept on board («ما فيه أحد يستلم»), the block screen did not say how it ends. The driver saw only «تسليم» and «اتصال بالشركة». | `crew.end.blockedOwner` now says «…سلّم الطالب لأحد من القائمة، أو انتظر الشركة تحدد وين يتسلم.» (matches the owner's «حل الموقف»). | **Fixed** |
| 5 | Minor | Platform company (unused key) | `platform.companies.suspendConfirm` said nobody from the company could sign in. That is wrong: suspension only blocks adding students, buses, trips and invoices, never sign-in or safety. | Reworded to match `added.platform.suspendText`. `errors.companySuspended` was also reworded («…فما تقدر تضيف جديد. الرحلات والتتبع والتنبيهات شغّالة.»). | **Fixed** |
| 6 | Minor | Notifications copy | `notifications.newMessage.body` was `{text}`, which would put the message text on a lock screen if reused. | Now «افتح المحادثة عشان تقرأ الرسالة.». A comment on `notifications.handedOver` says its body (receiver name) is in-app only; push uses `added.push.handedOverBody`. The push mirror test (`tests/db/14`) still passes. | **Fixed** |
| 7 | Minor | Payments | The parent footnote «المبالغ شاملة ضريبة القيمة المضافة.» is a VAT claim the platform can't know is true for every company. | `added.pay.vatIncluded` → «المبالغ نهائية وشاملة الضريبة إن وُجدت.» Subscription/platform amounts (Busna is the seller) unchanged. | **Fixed** |
| 8 | Minor | Payments, refund states | `added.payRefund.returnBody` promised «الشركة بترجع لك المبلغ», but the refund is manual in Tap. Owner wording was too terse («ما تم» / «ما كمل»). | Parent: «…الشركة تشوف إن المبلغ يحتاج استرجاع، وتقدر تتواصل معها.» Owner: `needsRefundNote` now explains the steps (refund in Tap, then record here); `payStatus.failed` → «ما تم الدفع», `canceled` → «ما اكتمل». | **Fixed** |
| 9 | Minor | Owner counts | «انضافت 3 رحلة», «انلغت 3 رحلة», «على هالرحلة 3 تنبيه مفتوح», «2 طلبات إضافة»: a number put straight into a noun gives wrong Arabic plurals. | Reworded as label + number («رحلات جديدة: {n}.», «الرحلات اللي انلغت: {n}.», «تنبيهات مفتوحة على هالرحلة: {n}.», «طلبات إضافة: {n}»). | **Fixed** |
| 10 | Minor | Status labels (Design request) | Trip status was «جارية» for crew but «جارية الحين» for the owner. | `added.owner.tripStatus.in_progress` → «جارية». Final labels in §16.3. | **Fixed** |
| 11 | Minor | Gender wording | «باقي في الباص» (crew row) and staff texts used «له / يدخل» for people who may be women (attendants). | `added.crew.keptOnBus` → «في الباص · ما فيه مستلم»; `staffPhoneHint`, `staffInviteSent`, `deactivateText` now refer to «صاحب الرقم» / «الحساب». | **Fixed** |
| 12 | Minor | Driver today → start | «ابدأ الرحلة» is enabled long before the trip. The server then refuses with «باقي وقت على بداية الرحلة.» (a wasted tap plus an error). | Code: disable the button and show `driver.today.notTimeYet` using the same window as the server. Copy `added.errors.tooEarly` now adds «جرّب قرب موعدها.» | Copy fixed; UI open (Code) |
| 13 | Minor | Owner overview, «رحلات شغالة الحين» | The heading shows twice (section title + visible table caption). | Code: make the caption visually hidden (`.sr-only`). | Open (Code) |
| 14 | Minor | Owner payments summary | «8,900ر.س», «0ر.س»: no space before the currency. | Code: use the same `money()` formatter as the parent side («350 ر.س»). | Open (Code) |
| 15 | Minor | Owner students «طلبات الإضافة» | Pending students are listed as parent requests, but parents have no way to send a request (§4.6 not built; the link screen says «اطلب من الشركة رمز ربط»). The two screens tell different stories. | Either build §4.6 or rename the section to the real source. Until then, keep it out of «تحتاج متابعة». | Open (Code/lead) |
| 16 | Minor | Parent home, unassigned child | A child «بانتظار الشركة تحدد الرحلة» still shows «تبليغ غياب», which leads to «ما فيه رحلات في هاليوم» (a dead end). | Code: hide the absence and history actions until the child is on a route. | Open (Code) |
| 17 | Minor | Parent tracking sheet | The row «حالة سارة» repeats the headline, and there is no «رسالة للشركة» button (§4.11). | Code: show the child's own state (e.g. «في الباص · ركوب 1:05 م») and add `parent.track.messageCompany`. | Open (Code) |
| 18 | Minor | After linking a child | The medical-note consent (§4.7) and notification prompt (§4.8) did not appear right after linking. The medical note is reachable from child details, and notifications from «حسابي». | Code: show them once after the «إضافة المستلمين / بعدين» sheet, for the first child only. | Open (Code) |
| 19 | Info | Consent screen | The title «قبل نبدأ» is shown twice (compact top bar + large title). | Design/Code: drop one. | Open |
| 20 | Info | Announcement push | Push shows the first 140 characters of an announcement on the lock screen. Company-written, no child data: acceptable. | None. | Accepted |

No blockers found: every brief safety rule I could exercise in demo mode held (end blocked with a child on board, handover only to the list, tracking only while running, medical view logged with notice, payment never "paid" from the redirect).

### 16.3 Spec updates from what was built
- **Medical note (§4.7):** parents now write the note themselves, write-only (`added.medicalNote.*`): they can replace or delete it but never read it back. `consent.medicalHowToSend` was updated to match. The messages screen warns against putting health data in chat (`added.messages.healthWarning`).
- **Parent relation at linking:** the confirm screen asks «صلتك بالطالب» (الأب / الأم / ولي الأمر / غير ذلك). Accepted.
- **Location sharing per child:** parents can turn off live location per child in «حسابي» (`added.settings.location*`). Accepted, wording OK.
- **Company resolves a stuck trip (F-3):** «حل الموقف» with three outcomes, which the parent sees as `added.resolved.*`. This replaces "the company decides where to hand over" in §8.
- **Glossary additions:** «موظف الشركة» (company staff, owner-like dashboard without owner-only actions), «حل الموقف» (owner resolves a blocked trip), «استرجاع» (refund), «اشتراك باصنا» (company's plan).
- **Final status labels** (answer to Design's request in `docs/design.md`):
  - Child: «بانتظار الباص» · «في الباص» · «تم النزول» (owner) / «نزول في المدرسة» or «تم التسليم لـ…» (parent) · «ما تم تسجيل الركوب» · «غياب».
    - Not «وصل/وصلت» or «غائب» (gendered).
    - «ما ركب» stays only as the crew's action button.
  - Trip: «مجدولة» (owner) / «ما بدأت» (crew) · «جارية» · «تحتاج تصرّف» · «انتهت» · «ملغاة» · «متأخرة» (chip).
  - Payment: «مستحقة» · «متأخرة» · «قيد التأكيد» · «مدفوعة» · «ملغاة» · «مسترجعة», plus «تحتاج استرجاع» (owner, for a payment that arrived after the invoice changed).
    - Feminine forms, because they agree with «فاتورة».

### 16.4 Copy changes made in this stage
22 values changed in `web/js/copy.js`. No key was added, removed or renamed, so every `t.*` path the code uses still works (checked by script against HEAD 387043d). Changed keys:
- `consent.rights[1]`, `consent.medicalHowToSend`
- `crew.end.blockedOwner`
- `platform.companies.suspendConfirm`, `errors.companySuspended`
- `notifications.newMessage.body`
- `added.errors.tooEarly`, `added.errors.inviteKeyMissing`
- `added.crew.keptOnBus`
- `added.owner.pendingBadge`, `added.owner.tripStatus.in_progress`, `added.owner.trips.created`, `added.owner.trips.openAlerts`, `added.owner.holidaySavedTrips`, `added.owner.staffPhoneHint`, `added.owner.deactivateText`, `added.owner.staffInviteSent`
- `added.pay.vatIncluded`
- `added.ownerPay.needsRefundNote`, `added.ownerPay.payStatus.failed`, `added.ownerPay.payStatus.canceled`
- `added.payRefund.returnBody`

`tests/db/14-push-send` (push copy mirror) still passes.
