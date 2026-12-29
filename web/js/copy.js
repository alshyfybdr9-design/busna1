// web/js/copy.js — every Arabic UI string of «باصنا للمدارس».
// Owner: UX team. Spec, glossary and tone rules: docs/ux.md.
//
// How to use (Code team):
//   import { t, fill, minutesAway } from './copy.js';
//   el.textContent = fill(t.parent.home.statusOnBoardSince, { time: '6:52 ص' });
//
// Rules:
// - Insert text with textContent / createElement only. fill() does NOT escape HTML
//   (security R-90). Names, messages and announcements are user data.
// - Placeholders look like {name}. Missing values are left as-is so they are easy to spot.
// - Times, dates, phones and amounts are formatted by the code (Asia/Riyadh, Western
//   digits 0-9, Gregorian calendar) and passed in as ready strings. See docs/ux.md §9.
// - Phones and codes inside Arabic text must be wrapped in a direction-isolated element
//   (<bdi> or dir="ltr") by the code.
// - Child names are used without gendered verbs on purpose (we do not store gender).
//   Keep new strings gender-neutral: «ركوب {name}» not «ركب/ركبت».

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Replace {key} placeholders. Returns a plain string (not HTML). */
export function fill(str, vars = {}) {
  return String(str).replace(/\{(\w+)\}/g, (m, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null ? String(vars[k]) : m
  );
}

/**
 * Arabic counting forms. forms = { zero, one, two, few, many }; {n} is replaced.
 * few = 3..10 (and 103..110 ...), many = 11+ and 100, 200 ...
 */
export function plural(n, forms) {
  const v = Math.abs(Math.trunc(Number(n) || 0));
  const r = v % 100;
  const key = v === 0 ? 'zero' : v === 1 ? 'one' : v === 2 ? 'two' : r >= 3 && r <= 10 ? 'few' : 'many';
  return fill(forms[key] ?? forms.many, { n: v });
}

/** «دقيقة» «دقيقتين» «5 دقائق» «15 دقيقة» */
export function minutes(n) {
  return plural(n, { zero: 'أقل من دقيقة', one: 'دقيقة', two: 'دقيقتين', few: '{n} دقائق', many: '{n} دقيقة' });
}

/** «ساعة» «ساعتين» «3 ساعات» «12 ساعة» */
export function hours(n) {
  return plural(n, { zero: 'أقل من ساعة', one: 'ساعة', two: 'ساعتين', few: '{n} ساعات', many: '{n} ساعة' });
}

/** «ثانية» «ثانيتين» «5 ثوانٍ» «30 ثانية» */
export function seconds(n) {
  return plural(n, { zero: '0 ثانية', one: 'ثانية', two: 'ثانيتين', few: '{n} ثوانٍ', many: '{n} ثانية' });
}

/** «يوم» «يومين» «3 أيام» «30 يوم» */
export function days(n) {
  return plural(n, { zero: '0 يوم', one: 'يوم', two: 'يومين', few: '{n} أيام', many: '{n} يوم' });
}

/** ETA phrase (always approximate): «بعد حوالي 5 دقائق» / «خلال أقل من دقيقة». */
export function minutesAway(n) {
  const v = Math.round(Number(n) || 0);
  if (v < 1) return 'خلال أقل من دقيقة';
  return 'بعد حوالي ' + minutes(v);
}

/** «الحين» «قبل دقيقة» «قبل 5 دقائق» «قبل ساعتين». Over 24 h → show a date instead. */
export function timeAgo(totalMinutes) {
  const m = Math.max(0, Math.floor(Number(totalMinutes) || 0));
  if (m < 1) return 'الحين';
  if (m < 60) return 'قبل ' + minutes(m);
  return 'قبل ' + hours(Math.floor(m / 60));
}

/** «ما فيه طلاب» «طالب واحد» «طالبين» «3 طلاب» «11 طالب» */
export function students(n) {
  return plural(n, { zero: 'ما فيه طلاب', one: 'طالب واحد', two: 'طالبين', few: '{n} طلاب', many: '{n} طالب' });
}

/** Stops remaining on the driver's trip. */
export function stopsLeft(n) {
  return plural(n, {
    zero: 'ما باقي محطات',
    one: 'باقي محطة وحدة',
    two: 'باقي محطتين',
    few: 'باقي {n} محطات',
    many: 'باقي {n} محطة',
  });
}

/** Offline queue size: «باقي 3 تسجيلات ما انرسلت». */
export function unsynced(n) {
  return plural(n, {
    zero: 'كل التسجيلات انرسلت',
    one: 'باقي تسجيل واحد ما انرسل',
    two: 'باقي تسجيلين ما انرسلوا',
    few: 'باقي {n} تسجيلات ما انرسلت',
    many: 'باقي {n} تسجيل ما انرسل',
  });
}

/** Badge label for screen readers: «3 إشعارات جديدة». */
export function newNotifications(n) {
  return plural(n, {
    zero: 'ما فيه إشعارات جديدة',
    one: 'إشعار جديد',
    two: 'إشعارين جدد',
    few: '{n} إشعارات جديدة',
    many: '{n} إشعار جديد',
  });
}

/** «رسالة جديدة» «رسالتين جديدة» «4 رسائل جديدة» */
export function newMessages(n) {
  return plural(n, {
    zero: 'ما فيه رسائل جديدة',
    one: 'رسالة جديدة',
    two: 'رسالتين جديدة',
    few: '{n} رسائل جديدة',
    many: '{n} رسالة جديدة',
  });
}

/** Join a list of names the Arabic way: «سارة وفهد ولمى». */
export function joinNames(names) {
  return (names || []).filter(Boolean).map(String).join(' و');
}

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

export const t = {
  app: {
    name: 'باصنا للمدارس',
    short: 'باصنا',
    logoWord: 'للمدارس',
    tagline: 'تابع باص أبنائك وأنت مرتاح',
  },

  // Shared words. Glossary: docs/ux.md §1.
  common: {
    bus: 'الباص',
    trip: 'الرحلة',
    tripMorning: 'رحلة الذهاب',
    tripReturn: 'رحلة العودة',
    tripBoth: 'الرحلتين',
    tripMorningShort: 'ذهاب',
    tripReturnShort: 'عودة',
    driver: 'السائق',
    attendant: 'المرافق',
    crew: 'طاقم الباص',
    parent: 'ولي الأمر',
    company: 'الشركة',
    student: 'الطالب',
    students: 'الطلاب',
    school: 'المدرسة',
    route: 'المسار',
    stop: 'المحطة',
    receiver: 'المستلم',
    today: 'اليوم',
    tomorrow: 'بكرة',
    now: 'الحين',
    am: 'ص',
    pm: 'م',
    currency: 'ر.س',
    amount: '{amount} ر.س',
    at: 'الساعة {time}',
    lastUpdated: 'آخر تحديث {time}',
    // Buttons
    continue: 'التالي',
    confirm: 'تأكيد',
    save: 'حفظ',
    saved: 'انحفظ',
    cancel: 'إلغاء',
    close: 'إغلاق',
    back: 'رجوع',
    done: 'تم',
    edit: 'تعديل',
    remove: 'حذف',
    add: 'إضافة',
    send: 'إرسال',
    retry: 'جرّب مرة ثانية',
    undo: 'تراجع',
    yes: 'نعم',
    no: 'لا',
    later: 'بعدين',
    seeAll: 'عرض الكل',
    more: 'المزيد',
    call: 'اتصال',
    search: 'بحث',
    optional: '(اختياري)',
    required: 'مطلوب',
    loading: 'جاري التحميل…',
    sending: 'جاري الإرسال…',
    saving: 'جاري الحفظ…',
    // Connection
    offline: 'ما فيه اتصال بالإنترنت',
    offlineStale: 'ما فيه اتصال. المعلومات اللي تشوفها ممكن تكون قديمة.',
    backOnline: 'رجع الاتصال',
    roles: {
      parent: 'ولي أمر',
      driver: 'سائق',
      attendant: 'مرافق',
      owner: 'صاحب الشركة',
      platform: 'مالك المنصة',
    },
    relations: {
      father: 'الأب',
      mother: 'الأم',
      brother: 'الأخ',
      sister: 'الأخت',
      grandfather: 'الجد',
      grandmother: 'الجدة',
      uncle: 'العم',
      aunt: 'العمة',
      maternalUncle: 'الخال',
      maternalAunt: 'الخالة',
      familyDriver: 'سائق العائلة',
      other: 'غير ذلك',
    },
  },

  // Sign-in (all roles). Same answer whether the phone is registered or not (R-52).
  auth: {
    welcomeTitle: 'أهلًا في باصنا',
    welcomeBody: 'سجّل دخولك برقم جوالك.',
    phoneLabel: 'رقم الجوال',
    phonePlaceholder: '05XXXXXXXX',
    phoneHint: 'بنرسل لك رمز تحقق برسالة نصية.',
    sendCode: 'إرسال الرمز',
    sendingCode: 'جاري إرسال الرمز…',
    phoneInvalid: 'اكتب رقم جوال سعودي يبدأ بـ 05 ومكوّن من 10 أرقام.',
    otpTitle: 'اكتب رمز التحقق',
    otpBody: 'أرسلنا رمز من 6 أرقام إلى {phone}',
    otpLabel: 'رمز التحقق',
    changePhone: 'تغيير الرقم',
    verify: 'دخول',
    verifying: 'جاري التحقق…',
    resend: 'إرسال رمز جديد',
    resendIn: 'تقدر تطلب رمز جديد بعد {time}',
    resent: 'أرسلنا رمز جديد.',
    otpWrong: 'الرمز غير صحيح. تأكد منه وجرّب مرة ثانية.',
    otpExpired: 'انتهت صلاحية الرمز. اطلب رمز جديد.',
    otpTooMany: 'محاولات كثيرة. انتظر شوي وجرّب بعدين.',
    smsTooMany: 'طلبت رموز كثيرة. انتظر شوي قبل تطلب رمز جديد.',
    terms: 'بالدخول توافق على شروط الاستخدام وسياسة الخصوصية.',
    termsLink: 'شروط الاستخدام',
    privacyLink: 'سياسة الخصوصية',
    rolePickerTitle: 'تدخل كـ',
    rolePickerBody: 'حسابك له أكثر من دور. اختر واحد، وتقدر تغيّره من الإعدادات.',
    noRoleStaff: 'رقمك ما هو مسجل كسائق أو مرافق. إذا أنت من طاقم شركة، اطلب منها تضيفك.',
    sessionExpired: 'انتهت الجلسة. سجّل دخولك مرة ثانية.',
    signedOut: 'تم تسجيل الخروج.',
  },

  // First run for a parent: name → consent → link first child → notifications.
  onboarding: {
    nameTitle: 'وش نناديك؟',
    nameBody: 'اسمك يظهر للشركة ولطاقم الباص لما تستلم أبناءك.',
    nameLabel: 'اسمك',
    namePlaceholder: 'مثال: محمد العتيبي',
    nameInvalid: 'اكتب اسمك (حرفين على الأقل).',
    notifyTitle: 'خلك على علم',
    notifyBody: 'فعّل الإشعارات عشان يوصلك إذا قرب الباص، ووقت الركوب والنزول.',
    notifyEnable: 'تفعيل الإشعارات',
    notifyLater: 'بعدين',
    notifyDenied: 'الإشعارات مقفلة. تقدر تفعّلها من إعدادات الجوال.',
    notifyOn: 'الإشعارات شغالة.',
    installTitle: 'أضف باصنا للشاشة الرئيسية',
    installBodyIos: 'على الآيفون، الإشعارات ما تشتغل إلا بعد ما تضيف باصنا للشاشة الرئيسية.',
    installStepsIos: [
      'اضغط زر المشاركة أسفل الشاشة.',
      'اختر «إضافة إلى الشاشة الرئيسية».',
      'افتح باصنا من الشاشة الرئيسية وفعّل الإشعارات.',
    ],
    installBodyAndroid: 'ثبّت باصنا على جوالك عشان تفتحه بسرعة وتوصلك الإشعارات.',
    installButton: 'تثبيت',
    installDone: 'تمام، فهمت',
  },

  // Plain-words consent (P-02, P-07). Shown once, and again from settings.
  consent: {
    title: 'قبل نبدأ',
    intro: 'هذي البيانات اللي نستخدمها عشان أبناءك يروحون ويرجعون بأمان. اقرأها وبعدين وافق.',
    collectTitle: 'وش نجمع',
    collect: [
      'اسمك ورقم جوالك.',
      'أسماء أبنائك ومدارسهم ومكان ركوبهم ونزولهم.',
      'وقت الركوب والنزول، واسم المستلم.',
      'الأشخاص اللي تسمح لهم يستلمون أبناءك: الاسم وصلة القرابة، والجوال إذا أضفته.',
      'موقع الباص وقت الرحلة فقط.',
      'رسائلك مع الشركة وحالة فواتيرك.',
    ],
    whyTitle: 'ليش نجمعها',
    why: [
      'عشان الشركة توصل أبناءك وترجّعهم بأمان.',
      'عشان نبلغك إذا قرب الباص، ووقت الركوب والنزول.',
      'عشان تدفع رسوم النقل وتتواصل مع الشركة.',
    ],
    whoTitle: 'مين يشوفها',
    who: [
      'أنت.',
      'شركة النقل اللي يركب معها أبناؤك.',
      'سائق ومرافق رحلة أبنائك: الأسماء ومكان الركوب والمستلمين.',
      'موقع الباص: أولياء أمور الطلاب اللي في نفس الرحلة، ووقت الرحلة فقط.',
    ],
    notTitle: 'وش ما نطلبه',
    not: [
      'ما نطلب رقم الهوية.',
      'ما نطلب صور.',
      'بيانات بطاقتك البنكية تُدخلها في صفحة Tap للدفع، وما تنحفظ عندنا.',
    ],
    rightsTitle: 'حقوقك',
    rights: [
      'تقدر ترجع لهالصفحة من الإعدادات في أي وقت.',
      'تقدر تطلب نسخة من بياناتك أو تطلب حذف حسابك من الإعدادات.',
    ],
    checkbox: 'قرأت وأوافق',
    accept: 'موافق، كمّل',
    decline: 'ما أوافق',
    declineTitle: 'ما نقدر نكمّل بدون موافقتك',
    declineBody: 'بدون هالبيانات ما نقدر نتابع رحلات أبنائك. تقدر ترجع توافق في أي وقت.',
    declineSignOut: 'تسجيل الخروج',
    declineBack: 'رجوع للموافقة',
    acceptedOn: 'وافقت بتاريخ {date}',
    fullPolicy: 'سياسة الخصوصية كاملة',
    // Per-child consent for a medical note (P-02 purpose: medical_note).
    medicalTitle: 'ملاحظة صحية عن {name}',
    medicalBody: 'إذا عند {name} حالة صحية يحتاج طاقم الباص يعرفها (مثل حساسية أو ربو)، تقدر تسمح للشركة تحفظ ملاحظة عنها.',
    medicalWho: 'الملاحظة يشوفها طاقم رحلة {name} وصاحب الشركة فقط، وكل مرة أحد يفتحها تنسجل.',
    medicalAllow: 'أسمح بحفظ ملاحظة صحية',
    medicalSkip: 'ما يحتاج',
    medicalHowToSend: 'أرسل الملاحظة للشركة من الرسائل، وهي تضيفها.',
    medicalWithdraw: 'إلغاء السماح بالملاحظة الصحية',
    medicalWithdrawBody: 'إذا ألغيت، الشركة تحذف الملاحظة الصحية لـ{name}.',
  },

  parent: {
    tabs: {
      home: 'الرئيسية',
      notifications: 'الإشعارات',
      payments: 'المدفوعات',
      messages: 'الرسائل',
      settings: 'حسابي',
    },

    // Home: «where is my child right now?»
    home: {
      title: 'أبناؤك',
      greeting: 'هلا {name}',
      loading: 'جاري جلب حالة أبنائك…',
      emptyTitle: 'أضف أول طالب',
      emptyBody: 'إذا عندك رمز ربط من شركة النقل، أضف ابنك أو بنتك الحين وتابع الباص من هنا.',
      emptyCta: 'إضافة طالب',
      addChild: 'إضافة طالب',
      announcement: 'إعلان من {company}',
      announcementOpen: 'عرض',
      pendingRequest: 'طلب إضافة {name}',
      pendingRequestBody: 'بانتظار موافقة {company}.',
      requestRejected: 'ما تمت إضافة {name}. تواصل مع الشركة للتفاصيل.',
      // Status headline on the child card (one of these at a time).
      statusHoliday: 'إجازة اليوم، ما فيه رحلات',
      statusNoTrips: 'ما فيه رحلات اليوم',
      statusNextTrip: 'الرحلة الجاية: {trip} {day} {time}',
      statusBeforeMorning: 'رحلة الذهاب الساعة {time}',
      statusBeforeReturn: 'رحلة العودة الساعة {time}',
      statusOnTheWay: 'الباص في الطريق لكم',
      statusNear: 'الباص قريب منكم',
      statusOnBoard: 'في الباص',
      statusOnBoardSince: 'ركوب الساعة {time}',
      statusAtSchool: 'نزول في المدرسة',
      statusAtSchoolAt: 'الساعة {time}',
      statusHandedOver: 'تم التسليم لـ{receiver}',
      statusHandedOverAt: '{relation} · الساعة {time}',
      statusDidNotBoard: 'ما تم تسجيل الركوب',
      statusDidNotBoardBody: 'مر الباص الساعة {time}. إذا عندك سؤال تواصل مع الشركة.',
      statusWithCrew: 'مع طاقم الباص',
      statusWithCrewBody: 'ما كان فيه أحد يستلم. تواصل مع الشركة.',
      statusAbsent: 'غياب: {trip}',
      statusDelayed: 'متأخرة',
      statusNotAssigned: 'بانتظار الشركة تحدد الرحلة',
      statusSource: 'حسب تسجيل طاقم الباص',
      // Card actions
      actionTrack: 'تتبع الباص',
      actionAbsence: 'تبليغ غياب',
      actionHistory: 'السجل',
      actionDetails: 'التفاصيل',
      refresh: 'تحديث',
      updatedAgo: 'آخر تحديث {ago}',
    },

    // Child details page (from the card)
    child: {
      title: '{name}',
      school: 'المدرسة',
      company: 'شركة النقل',
      bus: 'الباص',
      todayTrips: 'رحلات اليوم',
      morning: 'رحلة الذهاب',
      return: 'رحلة العودة',
      tripTime: 'الساعة {time}',
      noTripToday: 'ما فيه',
      receivers: 'المستلمون المعتمدون',
      history: 'سجل الرحلات',
      absences: 'الغياب',
      medical: 'الملاحظة الصحية',
      medicalAllowed: 'مسموح للشركة تحفظها',
      medicalNotAllowed: 'غير مسموح',
      contactCompany: 'تواصل مع الشركة',
      noDriverCall: 'للسلامة، ما فيه اتصال مباشر بالسائق وقت السواقة. تواصل مع الشركة.',
    },

    // Linking a child (invite code from the company) — docs/ux.md §4.4
    link: {
      title: 'إضافة طالب',
      intro: 'شركة النقل تعطيك رمز ربط لكل طالب. اكتبه هنا.',
      codeLabel: 'رمز الربط',
      codePlaceholder: '1234 5678',
      codeHint: '8 أرقام، وصلك من الشركة برسالة أو ورقة.',
      check: 'التالي',
      checking: 'جاري التحقق…',
      confirmTitle: 'تأكد من البيانات',
      confirmBody: 'هذا الطالب اللي تبي تضيفه؟',
      confirmStudent: 'الطالب',
      confirmSchool: 'المدرسة',
      confirmCompany: 'الشركة',
      confirmYes: 'نعم، كمّل الإضافة',
      confirmNo: 'لا، مو هذا',
      success: 'تمت إضافة {name}.',
      successNext: 'الحين أضف الأشخاص اللي يستلمون {name} عند الرجوع للبيت.',
      successNextCta: 'إضافة المستلمين',
      successLater: 'بعدين',
      codeInvalid: 'الرمز غير صحيح أو انتهت صلاحيته. تأكد منه أو اطلب رمز جديد من الشركة.',
      codeTooMany: 'محاولات كثيرة. انتظر شوي وجرّب بعدين.',
      alreadyLinked: '{name} مضاف في حسابك من قبل.',
      noCodeTitle: 'ما عندك رمز؟',
      noCodeBody: 'اطلب من الشركة رمز ربط، أو أرسل لها طلب إضافة.',
      noCodeCta: 'طلب إضافة طالب',
    },

    // Request a new child (company reviews it) — docs/ux.md §4.5
    request: {
      title: 'طلب إضافة طالب',
      intro: 'الشركة تراجع طلبك وتتواصل معك. ما نطلب رقم الهوية.',
      companyLabel: 'شركة النقل',
      companyPlaceholder: 'ابحث باسم الشركة أو المدينة',
      companyNone: 'ما لقينا شركة بهالاسم.',
      nameLabel: 'اسم الطالب',
      namePlaceholder: 'الاسم الأول واسم العائلة',
      schoolLabel: 'المدرسة',
      districtLabel: 'الحي',
      districtHint: 'عشان الشركة تعرف إذا البيت على مساراتها.',
      noteLabel: 'ملاحظة للشركة',
      submit: 'إرسال الطلب',
      sent: 'وصل طلبك للشركة. بنبلغك إذا وافقت.',
      cancelRequest: 'إلغاء الطلب',
      cancelConfirm: 'تلغي طلب إضافة {name}؟',
    },

    // Live tracking (only while the trip runs; R-21, R-22)
    track: {
      title: 'تتبع الباص',
      mapLabel: 'خريطة موقع الباص',
      busMarker: 'الباص',
      homeMarker: 'محطتكم',
      onTheWay: 'الباص في الطريق لكم',
      near: 'الباص قريب منكم',
      onBoard: '{name} في الباص',
      toSchool: 'في الطريق للمدرسة',
      toHome: 'في الطريق للبيت',
      eta: 'يوصل {eta}',
      etaNote: 'الوقت تقريبي',
      lastSeen: 'آخر تحديث للموقع {ago}',
      stale: 'الموقع ما تحدّث من {ago}. ممكن الباص بمكان ما فيه نت.',
      tripLabel: 'الرحلة',
      busLabel: 'الباص',
      statusLabel: 'حالة {name}',
      delayed: 'الرحلة متأخرة شوي',
      messageCompany: 'رسالة للشركة',
      notRunningTitle: 'الموقع يظهر وقت الرحلة بس',
      notRunningBody: 'تقدر تشوف الباص هنا أول ما تبدأ الرحلة.',
      nextTrip: 'الرحلة الجاية: {trip} {day} {time}',
      endedTitle: 'انتهت الرحلة',
      endedBody: 'آخر حالة لـ{name}: {status}',
      absentTitle: 'غياب مسجل',
      absentBody: 'ما يظهر الباص لأن فيه غياب مسجّل لـ{name} في هالرحلة.',
      mapFailed: 'ما قدرنا نحمّل الخريطة. حالة الرحلة تحت تتحدّث عادي.',
      noAccess: 'ما تقدر تشوف هالرحلة.',
      chooseChild: 'اختر الطالب',
    },

    // Absence (with cutoff time set by the company)
    absence: {
      title: 'تبليغ غياب',
      childLabel: 'مين بيغيب؟',
      dateLabel: 'متى؟',
      today: 'اليوم',
      tomorrow: 'بكرة',
      otherDate: 'تاريخ ثاني',
      tripLabel: 'أي رحلة؟',
      morning: 'رحلة الذهاب',
      return: 'رحلة العودة',
      both: 'الرحلتين',
      cutoff: 'آخر وقت للتبليغ: {time}',
      cutoffPassed: 'فات وقت التبليغ لهالرحلة',
      cutoffPassedBody: 'تواصل مع الشركة مباشرة.',
      noTripThatDay: 'ما فيه رحلات في هاليوم.',
      submit: 'تأكيد الغياب',
      submitting: 'جاري التبليغ…',
      success: 'تم تسجيل الغياب',
      successBody: 'الغياب يظهر للسائق والمرافق في قائمة الرحلة.',
      upcomingTitle: 'الغياب الجاي',
      upcomingEmpty: 'ما فيه غياب مسجل.',
      upcomingItem: '{name} · {trip} · {date}',
      cancel: 'إلغاء الغياب',
      cancelConfirm: 'تلغي غياب {name} ({trip}، {date})؟',
      cancelled: 'تم إلغاء الغياب.',
      cancelTooLate: 'فات وقت الإلغاء. تواصل مع الشركة.',
      duplicate: 'الغياب مسجل من قبل.',
    },

    // Boarding / drop-off history
    history: {
      title: 'سجل الرحلات',
      monthPrev: 'الشهر اللي قبل',
      monthNext: 'الشهر اللي بعد',
      empty: 'ما فيه سجل لهالشهر.',
      morning: 'ذهاب',
      return: 'عودة',
      boarded: 'ركوب {time}',
      droppedSchool: 'نزول في المدرسة {time}',
      handedOver: 'تسليم لـ{receiver} ({relation}) {time}',
      handedOverParent: 'تسليم لولي الأمر {receiver} {time}',
      didNotBoard: 'ما تم تسجيل الركوب',
      absent: 'غياب مبلغ عنه',
      noTrip: 'ما فيه رحلة',
      correction: 'تم تصحيح التسجيل {time}',
      source: 'السجل حسب تسجيل طاقم الباص.',
      retentionNote: 'نحتفظ بالسجل لمدة سنة دراسية.',
    },

    // Authorized receivers (way home) — R-30, R-31
    receivers: {
      title: 'المستلمون المعتمدون',
      intro: 'عند الرجوع للبيت، طاقم الباص يسلّم {name} لأحد من هالقائمة فقط.',
      you: 'أنت',
      guardian: 'ولي الأمر',
      alwaysAllowed: 'مسموح دايم',
      crewSees: 'طاقم الباص يشوف الاسم وصلة القرابة فقط.',
      empty: 'ما أضفت أحد غيرك. إذا أحد ثاني يستلم أحيانًا، أضفه هنا.',
      add: 'إضافة مستلم',
      addTitle: 'مستلم جديد',
      nameLabel: 'الاسم',
      namePlaceholder: 'الاسم الأول واسم العائلة',
      relationLabel: 'صلة القرابة',
      phoneLabel: 'رقم الجوال',
      phoneHint: 'يساعد الشركة في التواصل إذا احتاجت.',
      applyToAll: 'نفس المستلم لكل أبنائي',
      save: 'حفظ',
      added: 'تمت إضافة {receiver}.',
      removeConfirmTitle: 'تحذف {receiver}؟',
      removeConfirmBody: 'بعد الحذف ما يقدر طاقم الباص يسلّم {name} لـ{receiver}.',
      removed: 'تم حذف {receiver}.',
      tripRunningNote: 'إذا الباص بدون نت، ممكن يتأخر وصول التغيير للطاقم شوي.',
      nameInvalid: 'اكتب الاسم (حرفين على الأقل).',
      relationRequired: 'اختر صلة القرابة.',
      limitReached: 'وصلت للحد الأعلى للمستلمين. احذف واحد قبل تضيف.',
    },

    notifications: {
      title: 'الإشعارات',
      empty: 'ما فيه إشعارات للحين.',
      emptyBody: 'هنا يوصلك وقت الركوب والنزول، وإعلانات الشركة.',
      today: 'اليوم',
      yesterday: 'أمس',
      off: 'الإشعارات مقفلة على هالجهاز.',
      offCta: 'كيف أفعّلها؟',
    },

    // Payments via Tap — status only after server confirmation (R-70..R-75)
    payments: {
      title: 'المدفوعات',
      dueTitle: 'المستحق عليك',
      dueNone: 'ما عليك شي حاليًا.',
      invoices: 'الفواتير',
      empty: 'ما فيه فواتير للحين.',
      invoiceTitle: 'فاتورة {period}',
      forStudents: 'عن: {names}',
      dueDate: 'آخر موعد: {date}',
      statusDue: 'مستحقة',
      statusOverdue: 'متأخرة',
      statusPending: 'قيد التأكيد',
      statusPaid: 'مدفوعة',
      statusCancelled: 'ملغاة',
      detailTitle: 'تفاصيل الفاتورة',
      lines: 'البنود',
      total: 'الإجمالي',
      company: 'الشركة',
      invoiceNo: 'رقم الفاتورة',
      pay: 'ادفع {amount} ر.س',
      payNote: 'بتنتقل لصفحة Tap للدفع، وبعدها ترجع هنا.',
      redirecting: 'جاري فتح صفحة الدفع…',
      confirming: 'جاري تأكيد الدفع…',
      confirmingBody: 'لا تقفل الصفحة. نتأكد من الدفع مع Tap.',
      pendingTitle: 'الدفع قيد التأكيد',
      pendingBody: 'ممكن ياخذ التأكيد شوي. بنرسل لك إشعار أول ما يتأكد. لا تدفع مرة ثانية.',
      paidTitle: 'تم الدفع',
      paidBody: 'تأكد دفع {amount} ر.س لفاتورة {period}.',
      paidOn: 'تاريخ الدفع: {date}',
      reference: 'رقم العملية: {ref}',
      failedTitle: 'ما تم الدفع',
      failedBody: 'ما تأكد الدفع. تقدر تحاول مرة ثانية. إذا انخصم مبلغ من حسابك، تواصل مع الشركة.',
      tryAgain: 'حاول مرة ثانية',
      cancelledByUser: 'رجعت بدون ما تكمل الدفع.',
      backToInvoices: 'رجوع للفواتير',
      cannotPayPending: 'فيه دفع قيد التأكيد لهالفاتورة. انتظر النتيجة.',
    },

    // Messages with the company (plain text, R-57)
    messages: {
      title: 'الرسائل',
      empty: 'ما فيه رسائل.',
      emptyBody: 'إذا عندك سؤال، اكتب للشركة هنا.',
      startCta: 'رسالة جديدة',
      threadWith: '{company}',
      inputPlaceholder: 'اكتب رسالتك…',
      send: 'إرسال',
      sending: 'جاري الإرسال…',
      sent: 'انرسلت',
      failed: 'ما انرسلت. اضغط عشان تعيد الإرسال.',
      tooLong: 'الرسالة طويلة. الحد 2000 حرف.',
      urgentNote: 'للأمور العاجلة اتصل بالشركة.',
      callCompany: 'اتصال بالشركة',
      blocked: 'ما تقدر ترسل رسائل لهالشركة حاليًا.',
      you: 'أنت',
    },

    settings: {
      title: 'حسابي',
      account: 'الحساب',
      name: 'الاسم',
      phone: 'رقم الجوال',
      phoneChange: 'لتغيير رقم الجوال تواصل مع الشركة.',
      children: 'أبناؤك',
      appearance: 'المظهر',
      themeAuto: 'تلقائي',
      themeLight: 'فاتح',
      themeDark: 'داكن',
      notifications: 'الإشعارات',
      notificationsOn: 'شغالة',
      notificationsOff: 'مقفلة',
      notificationsHelp: 'كيف أفعّل الإشعارات؟',
      safetyAlwaysOn: 'تنبيهات الركوب والنزول والتسليم توصلك دايم ما دامت الإشعارات شغالة.',
      privacy: 'الخصوصية',
      consentView: 'البيانات اللي نجمعها وليش',
      dataExport: 'طلب نسخة من بياناتي',
      dataExportSent: 'وصل طلبك. بنجهز النسخة خلال 30 يوم ونبلغك.',
      deleteAccount: 'طلب حذف الحساب',
      signOut: 'تسجيل الخروج',
      signOutConfirmTitle: 'تسجيل الخروج؟',
      signOutConfirmBody: 'ما راح توصلك إشعارات على هالجهاز بعد الخروج.',
      switchRole: 'تغيير الدور',
      version: 'الإصدار {v}',
      // Delete account request (P-05)
      deleteTitle: 'طلب حذف الحساب',
      deleteBody: 'إذا وافقت، نحذف حسابك وبياناتك الشخصية خلال 30 يوم.',
      deleteKeep: 'سجلات الركوب والنزول تبقى عند الشركة بدون اسمك للمدة اللي يطلبها النظام، لسلامة الطلاب.',
      deleteBlockedUnpaid: 'عليك فواتير مستحقة. تواصل مع الشركة قبل الحذف.',
      deleteConfirm: 'أرسل طلب الحذف',
      deleteSent: 'وصل طلبك. بنبلغك لما يتم.',
      deletePending: 'طلب الحذف قيد المراجعة',
      deleteCancel: 'إلغاء طلب الحذف',
    },
  },

  // Shared by driver and attendant on a running trip.
  crew: {
    tripsTitle: 'رحلات اليوم',
    tripsEmpty: 'ما عندك رحلات اليوم.',
    tripRow: '{trip} · {route}',
    tripStatusPlanned: 'ما بدأت',
    tripStatusRunning: 'جارية',
    tripStatusEnded: 'انتهت',
    busLabel: 'الباص: {bus}',
    onBoard: 'في الباص',
    notYet: 'ما ركبوا',
    dropped: 'نزلوا',
    absent: 'غياب',
    countOnBoard: 'في الباص: {n}',
    absentReported: 'غياب مبلغ عنه',
    medicalBadge: 'ملاحظة صحية',
    // Sync state
    syncOnline: 'متصل',
    syncOffline: 'بدون نت',
    syncSending: 'جاري الإرسال…',
    syncAllSaved: 'كل شي انرسل',
    syncFailed: 'ما قدرنا نرسل. بنحاول تلقائيًا.',
    offlineBanner: 'ما فيه نت. كمّل شغلك عادي، كل تسجيل ينحفظ في الجوال وينرسل أول ما يرجع النت.',
    offlineParentsNote: 'الأهالي ما يشوفون موقع الباص لين يرجع النت.',
    // Handover on the way home (rule 3, R-31)
    handover: {
      title: 'تسليم {name}',
      question: 'مين استلم؟',
      guardians: 'أولياء الأمر',
      receivers: 'المستلمون المعتمدون',
      notInList: 'الشخص مو في القائمة',
      noOne: 'ما فيه أحد يستلم',
      done: 'تم التسليم لـ{receiver} الساعة {time}',
      notInListTitle: 'لا تسلّم {name}',
      notInListBody: 'نسلّم بس لأحد من القائمة. اطلب من ولي الأمر يضيف الشخص في التطبيق، وبعدها حدّث القائمة.',
      callParent: 'اتصال بولي الأمر',
      refreshList: 'تحديث القائمة',
      refreshed: 'تحدّثت القائمة.',
      refreshOffline: 'تحتاج نت عشان تحدّث القائمة.',
      ownerAlerted: 'وصل تنبيه لصاحب الشركة.',
      noOneTitle: 'خلّ {name} في الباص',
      noOneBody: 'بنبلغ ولي الأمر وصاحب الشركة. كمّل الرحلة، والشركة تحدد مكان التسليم.',
      noOneConfirm: 'تأكيد',
      listFromTripStart: 'القائمة من بداية الرحلة. تحتاج نت عشان تتحدّث.',
      parentInPerson: 'ولي الأمر بنفسه',
    },
    // End trip (rule 1, R-32)
    end: {
      button: 'إنهاء الرحلة',
      checkTitle: 'تفقّد الباص قبل الإنهاء',
      checkBody: 'امش لآخر الباص وشيّك على كل المقاعد. تأكد ما فيه طالب نايم أو باقي.',
      checkBox: 'تفقّدت الباص وما فيه أحد',
      confirm: 'إنهاء الرحلة',
      ending: 'جاري الإنهاء…',
      endedTitle: 'انتهت الرحلة',
      endedBody: 'يعطيك العافية.',
      blockedTitle: 'باقي طالب في الباص',
      blockedBody: 'ما تقدر تنهي الرحلة لين يتسجل نزول كل الطلاب.',
      blockedList: 'مسجّل إنهم في الباص:',
      blockedAction: 'تسجيل النزول',
      blockedHandover: 'تسليم',
      blockedOwner: 'وصل تنبيه لصاحب الشركة.',
      blockedOwnerOffline: 'بنرسل التنبيه لصاحب الشركة أول ما يرجع النت.',
      callCompany: 'اتصال بالشركة',
      unresolvedStops: 'فيه طلاب ما تحددت حالتهم. ارجع للمحطات وحددها.',
    },
    // Emergency
    emergency: {
      button: 'طوارئ',
      title: 'طوارئ',
      call911: 'اتصال 911',
      callCompany: 'اتصال بالشركة',
      alertOwner: 'إرسال بلاغ للشركة',
      holdHint: 'اضغط مطوّل ثانيتين للإرسال',
      sending: 'جاري إرسال البلاغ…',
      sent: 'وصل البلاغ للشركة الساعة {time}، مع موقع الباص.',
      offline: 'ما فيه نت والبلاغ ما وصل. اتصل بالشركة أو 911.',
      queued: 'بنرسل البلاغ أول ما يرجع النت.',
    },
    medical: {
      title: 'ملاحظة صحية · {name}',
      notice: 'يتسجل اسمك ووقت فتح هالملاحظة.',
      show: 'عرض الملاحظة',
      loading: 'جاري الفتح…',
      offline: 'تحتاج نت عشان تفتح الملاحظة الصحية. إذا الحالة طارئة اتصل 911 أو بالشركة.',
      none: 'ما فيه ملاحظة صحية.',
      refused: 'ما تقدر تفتح هالملاحظة.',
      hidden: 'الملاحظة تتقفل لما تسكّر الصفحة.',
    },
    correction: {
      title: 'تصحيح التسجيل',
      body: 'التسجيل الأصلي يبقى، ويضاف التصحيح بعده.',
      reasonLabel: 'السبب',
      reasonWrongChild: 'طالب ثاني',
      reasonMistake: 'ضغطت بالغلط',
      reasonOther: 'غير ذلك',
      submit: 'تسجيل التصحيح',
      done: 'تم التصحيح.',
    },
  },

  driver: {
    today: {
      title: 'رحلات اليوم',
      start: 'ابدأ الرحلة',
      resume: 'كمّل الرحلة',
      view: 'عرض',
      notTimeYet: 'الرحلة تبدأ الساعة {time}',
    },
    start: {
      title: 'تبدأ {trip}؟',
      body: 'المسار: {route} · الباص: {bus}',
      checkLocation: 'خدمة الموقع شغالة',
      checkLocationOff: 'شغّل خدمة الموقع عشان يشوف الأهالي الباص.',
      keepOpen: 'خلّ التطبيق مفتوح طول الرحلة عشان يوصل موقع الباص للأهالي.',
      charge: 'تأكد إن الجوال مشحون.',
      confirm: 'ابدأ',
      starting: 'جاري بدء الرحلة…',
      started: 'بدأت الرحلة',
      alreadyStarted: 'الرحلة بادية من قبل.',
    },
    trip: {
      nextStop: 'المحطة الجاية',
      atStop: 'أنت في المحطة',
      toPick: 'ركوب: {n}',
      toDrop: 'نزول: {n}',
      arrived: 'وصلت المحطة',
      stopDone: 'المحطة خلصت',
      leave: 'المحطة اللي بعدها',
      allStops: 'كل المحطات',
      school: 'المدرسة',
      dropAllSchool: 'نزول الكل في المدرسة',
      dropAllConfirm: 'تسجيل نزول {count} في المدرسة؟',
      moving: 'وقّف الباص عشان تسجّل',
      locationLost: 'ما قدرنا نوصل لموقعك. تأكد إن خدمة الموقع شغالة.',
      keepOpenReminder: 'خلّ التطبيق مفتوح عشان يوصل الموقع.',
      attendantRecords: 'المرافق يسجّل الركوب والنزول في هالرحلة.',
      unresolved: 'حدد حالة كل طالب قبل ما تتحرك.',
    },
    stop: {
      boarded: 'ركب',
      notBoarded: 'ما ركب',
      dropped: 'نزل',
      handover: 'تسليم',
      undoTitle: 'تم تسجيل {action}: {name}',
      leftAt: 'تم الساعة {time}',
    },
  },

  attendant: {
    today: {
      title: 'رحلات اليوم',
      open: 'فتح الرحلة',
      waitingDriver: 'بانتظار السائق يبدأ الرحلة.',
    },
    trip: {
      scan: 'مسح بطاقة الطالب',
      scanHint: 'وجّه الكاميرا على الرمز اللي في بطاقة الطالب.',
      scanning: 'جاري المسح…',
      searchPlaceholder: 'ابحث بالاسم',
      tapToRecord: 'اضغط على الاسم للتسجيل',
      boarded: 'تم تسجيل ركوب {name}',
      dropped: 'تم تسجيل نزول {name}',
      undoIn: 'تراجع ({s})',
      undone: 'تم التراجع.',
      undoExpired: 'انتهى وقت التراجع. استخدم «تصحيح».',
      correct: 'تصحيح',
      unknownCode: 'ما تعرفنا على البطاقة. سجّل بالاسم.',
      wrongTrip: 'هذا الطالب مو على هالرحلة.',
      alreadyOnBoard: 'ركوب {name} مسجّل من قبل.',
      alreadyDropped: 'نزول {name} مسجّل من قبل.',
      absentWarn: 'فيه غياب مبلغ عنه لـ{name}. تسجّل الركوب؟',
      cameraDenied: 'الكاميرا مقفلة. سجّل بالاسم أو فعّل الكاميرا من الإعدادات.',
      notStarted: 'الرحلة ما بدأت. ما تقدر تسجّل للحين.',
    },
  },

  owner: {
    tabs: {
      overview: 'نظرة عامة',
      trips: 'الرحلات',
      students: 'الطلاب',
      routes: 'المسارات',
      buses: 'الباصات',
      staff: 'الطاقم',
      schools: 'المدارس',
      payments: 'المدفوعات',
      calendar: 'التقويم',
      announcements: 'الإعلانات',
      chats: 'المحادثات',
      reports: 'التقارير',
      settings: 'الإعدادات',
    },
    overview: {
      title: 'نظرة عامة',
      alerts: 'تنبيهات تحتاج تصرّف',
      alertsNone: 'ما فيه تنبيهات الحين.',
      alertLeftOnBoard: 'باقي طالب في الباص: {name}',
      alertLeftOnBoardBody: '{bus} · {route} · حاول السائق ينهي الرحلة الساعة {time}',
      alertEmergency: 'بلاغ طوارئ من {bus}',
      alertEmergencyBody: '{driver} · الساعة {time}',
      alertNoReceiver: 'ما فيه أحد يستلم {name}',
      alertNoReceiverBody: '{bus} · مع الطاقم من الساعة {time}',
      alertUnknownReceiver: 'محاولة تسليم {name} لشخص مو في القائمة',
      alertNotStarted: '{trip} · {route} ما بدأت',
      alertNotStartedBody: 'كان موعدها الساعة {time}',
      alertNoLocation: 'ما يوصل موقع {bus}',
      alertNoLocationBody: 'آخر موقع {ago}',
      alertCallDriver: 'اتصال بالسائق',
      alertOpenTrip: 'عرض الرحلة',
      runningNow: 'رحلات شغالة الحين',
      runningNone: 'ما فيه رحلات شغالة الحين.',
      runningRow: '{bus} · {route}',
      runningProgress: 'في الباص: {onBoard} · {stopsLeft}',
      todayNumbers: 'اليوم بالأرقام',
      kpiTrips: 'رحلات اليوم',
      kpiOnBoard: 'في الباصات الحين',
      kpiAbsent: 'غياب اليوم',
      kpiDidNotBoard: 'ما تم تسجيل ركوبهم',
      followUp: 'تحتاج متابعة',
      joinRequests: 'طلبات إضافة طلاب',
      overdueInvoices: 'فواتير متأخرة',
      unreadChats: 'محادثات جديدة',
    },
    trips: {
      title: 'الرحلات',
      today: 'اليوم',
      schedule: 'الجدول',
      add: 'إضافة رحلة',
      bus: 'الباص',
      driver: 'السائق',
      attendant: 'المرافق',
      noAttendant: 'بدون مرافق',
      startTime: 'وقت البداية',
      days: 'الأيام',
      empty: 'ما فيه رحلات. أضف مسار وباص وسائق أول.',
      viewLive: 'متابعة',
    },
    students: {
      title: 'الطلاب',
      add: 'إضافة طالب',
      search: 'ابحث باسم الطالب',
      empty: 'ما فيه طلاب للحين.',
      name: 'اسم الطالب',
      school: 'المدرسة',
      grade: 'الصف',
      route: 'المسار',
      stop: 'المحطة',
      guardianPhone: 'جوال ولي الأمر',
      medical: 'ملاحظة صحية',
      medicalNoConsent: 'ولي الأمر ما سمح بحفظ ملاحظة صحية.',
      medicalViewLogged: 'فتح الملاحظة يتسجل.',
      linked: 'مربوط بولي أمر',
      notLinked: 'بانتظار الربط',
      inviteCode: 'رمز الربط',
      inviteCreate: 'إنشاء رمز ربط',
      inviteFor: 'الرمز لولي الأمر صاحب الجوال {phone}',
      inviteExpires: 'صالح لين {date}، ولمرة وحدة.',
      inviteShare: 'مشاركة الرمز',
      inviteRevoke: 'إلغاء الرمز',
      inviteShareText: 'رمز ربط {name} في تطبيق باصنا: {code}',
      card: 'بطاقة الطالب',
      cardPrint: 'طباعة البطاقة',
      requests: 'طلبات الإضافة',
      requestsEmpty: 'ما فيه طلبات.',
      requestApprove: 'قبول',
      requestReject: 'رفض',
      receivers: 'المستلمون المعتمدون',
    },
    routes: {
      title: 'المسارات',
      add: 'إضافة مسار',
      stops: 'المحطات',
      addStop: 'إضافة محطة',
      reorderHint: 'اسحب المحطات لترتيبها.',
      empty: 'ما فيه مسارات.',
    },
    buses: {
      title: 'الباصات',
      add: 'إضافة باص',
      name: 'اسم الباص',
      plate: 'رقم اللوحة',
      capacity: 'عدد المقاعد',
      empty: 'ما فيه باصات.',
    },
    staff: {
      title: 'الطاقم',
      add: 'إضافة سائق أو مرافق',
      role: 'الدور',
      name: 'الاسم',
      phone: 'رقم الجوال',
      invited: 'تمت الإضافة. الدخول يكون برقم الجوال المسجّل.',
      deactivate: 'إيقاف',
      activate: 'تفعيل',
      empty: 'ما فيه طاقم.',
    },
    schools: {
      title: 'المدارس',
      add: 'إضافة مدرسة',
      name: 'اسم المدرسة',
      district: 'الحي',
      empty: 'ما فيه مدارس.',
    },
    payments: {
      title: 'المدفوعات',
      fees: 'رسوم النقل',
      invoices: 'الفواتير',
      issue: 'إصدار فواتير',
      paid: 'مدفوعة',
      due: 'مستحقة',
      overdue: 'متأخرة',
      pending: 'قيد التأكيد',
      serverNote: 'المبالغ تنحسب من الرسوم المحفوظة، والحالة تتحدّث بعد تأكيد Tap فقط.',
    },
    calendar: {
      title: 'التقويم',
      addOffDay: 'إضافة يوم بدون رحلات',
      offDay: 'بدون رحلات',
      offDayReason: 'السبب (يظهر للأهالي)',
      empty: 'ما فيه أيام إجازة مضافة.',
    },
    announcements: {
      title: 'الإعلانات',
      new: 'إعلان جديد',
      audience: 'لمين؟',
      audienceAll: 'كل أولياء الأمور',
      audienceRoute: 'مسار محدد',
      audienceSchool: 'مدرسة محددة',
      textLabel: 'نص الإعلان',
      send: 'إرسال الإعلان',
      sent: 'انرسل الإعلان.',
      empty: 'ما فيه إعلانات.',
    },
    chats: {
      title: 'المحادثات',
      empty: 'ما فيه محادثات.',
      block: 'إيقاف الرسائل من هذا الحساب',
    },
    reports: {
      title: 'التقارير',
      attendance: 'تقرير الركوب والنزول',
      trips: 'تقرير الرحلات',
      payments: 'تقرير المدفوعات',
      medicalLog: 'سجل فتح الملاحظات الصحية',
      audit: 'سجل التغييرات',
      range: 'الفترة',
    },
    settings: {
      title: 'إعدادات الشركة',
      companyName: 'اسم الشركة',
      companyPhone: 'جوال الشركة للأهالي',
      absenceCutoff: 'آخر وقت لتبليغ الغياب',
      absenceCutoffHint: 'كم دقيقة قبل بداية الرحلة؟',
    },
  },

  platform: {
    tabs: {
      companies: 'الشركات',
      plans: 'الباقات',
      subscriptions: 'الاشتراكات',
      invoices: 'الفواتير',
    },
    companies: {
      title: 'الشركات',
      add: 'إضافة شركة',
      name: 'اسم الشركة',
      ownerPhone: 'جوال صاحب الشركة',
      city: 'المدينة',
      active: 'فعّالة',
      suspended: 'موقوفة',
      suspend: 'إيقاف',
      activate: 'تفعيل',
      suspendConfirm: 'توقف {company}؟ ما يقدر أحد منها يدخل لين تفعّلها.',
      empty: 'ما فيه شركات.',
    },
    plans: {
      title: 'الباقات',
      add: 'إضافة باقة',
      name: 'اسم الباقة',
      price: 'السعر الشهري',
      maxStudents: 'الحد الأعلى للطلاب',
      maxBuses: 'الحد الأعلى للباصات',
    },
    subscriptions: {
      title: 'الاشتراكات',
      company: 'الشركة',
      plan: 'الباقة',
      period: 'الفترة',
      active: 'فعّال',
      expired: 'منتهي',
      renew: 'تجديد',
    },
    invoices: {
      title: 'الفواتير',
      paid: 'مدفوعة',
      due: 'مستحقة',
      empty: 'ما فيه فواتير.',
    },
    privacyNote: 'ما تظهر هنا بيانات الطلاب أو المواقع أو الملاحظات الصحية.',
  },

  // Push + in-app. Each item: { title, body }. Bodies never contain medical info (R-44).
  notifications: {
    busNear: {
      title: 'الباص قريب منكم',
      body: 'جهّزوا {name}، الباص قرّب يوصل.',
    },
    boarded: {
      title: '{name} في الباص',
      body: 'تم تسجيل الركوب الساعة {time} · {trip}.',
    },
    droppedSchool: {
      title: 'نزول {name} في المدرسة',
      body: 'تم تسجيل النزول الساعة {time}.',
    },
    handedOver: {
      title: 'تم تسليم {name}',
      body: 'المستلم: {receiver} ({relation}) الساعة {time}.',
    },
    didNotBoard: {
      title: 'ما تم تسجيل ركوب {name}',
      body: 'مر الباص على محطتكم الساعة {time}. إذا عندك سؤال تواصل مع الشركة.',
    },
    didNotBoardSchool: {
      title: 'ما تم تسجيل ركوب {name} من المدرسة',
      body: 'تحرك الباص من المدرسة الساعة {time}. تواصل مع الشركة أو المدرسة للتأكد.',
    },
    noReceiver: {
      title: '{name} مع طاقم الباص',
      body: 'ما كان فيه أحد يستلم عند المحطة. تواصل مع الشركة عشان تتفقون على الاستلام.',
    },
    tripDelayed: {
      title: 'الرحلة متأخرة',
      body: '{trip} لـ{name} متأخرة شوي. بنبلغك لما يقرب الباص.',
    },
    tripDelayedBy: {
      title: 'الرحلة متأخرة',
      body: '{trip} لـ{name} متأخرة حوالي {minutes}.',
    },
    absenceConfirmed: {
      title: 'تم تسجيل الغياب',
      body: '{name} · {trip} · {date}.',
    },
    announcement: {
      title: 'إعلان من {company}',
      body: '{text}',
    },
    invoiceIssued: {
      title: 'فاتورة جديدة',
      body: 'فاتورة {period} بمبلغ {amount} ر.س. آخر موعد {date}.',
    },
    paymentConfirmed: {
      title: 'تم الدفع',
      body: 'تأكد دفع {amount} ر.س لفاتورة {period}. شكرًا لك.',
    },
    paymentFailed: {
      title: 'ما تم الدفع',
      body: 'ما تأكد دفع فاتورة {period}. تقدر تحاول مرة ثانية من المدفوعات.',
    },
    newMessage: {
      title: 'رسالة من {company}',
      body: '{text}',
    },
    childAdded: {
      title: 'تمت إضافة {name}',
      body: 'تقدر تتابع رحلات {name} من الرئيسية.',
    },
    requestRejected: {
      title: 'ما تمت إضافة {name}',
      body: 'تواصل مع {company} للتفاصيل.',
    },
    receiversChanged: {
      title: 'تغيّرت قائمة المستلمين',
      body: '{by} {action} {receiver} لـ{name}.',
      actionAdded: 'أضاف',
      actionRemoved: 'حذف',
    },
    // Crew and owner
    leftOnBoardDriver: {
      title: 'باقي طالب في الباص',
      body: 'ما تسجّل نزول {name}. تأكد قبل إنهاء الرحلة.',
    },
    leftOnBoardOwner: {
      title: 'باقي طالب في الباص',
      body: '{bus} · {route}: حاول السائق ينهي الرحلة وما تسجّل نزول {name}. تواصل مع السائق.',
    },
    noReceiverOwner: {
      title: 'ما فيه أحد يستلم {name}',
      body: '{bus} · {route}: {name} مع الطاقم. تواصل مع ولي الأمر.',
    },
    unknownReceiverOwner: {
      title: 'محاولة تسليم لشخص مو في القائمة',
      body: '{bus} · {name}: الطاقم ما سلّم. تواصل مع ولي الأمر.',
    },
    emergencyOwner: {
      title: 'بلاغ طوارئ',
      body: '{bus} · {driver} · الساعة {time}. افتح التطبيق تشوف الموقع.',
    },
    tripNotStartedOwner: {
      title: 'رحلة ما بدأت',
      body: '{trip} · {route} كان موعدها الساعة {time}.',
    },
    joinRequestOwner: {
      title: 'طلب إضافة طالب',
      body: 'وصل طلب جديد من ولي أمر.',
    },
  },

  errors: {
    generic: 'صار خطأ. جرّب مرة ثانية.',
    network: 'ما قدرنا نتصل. تأكد من الإنترنت وجرّب مرة ثانية.',
    offlineAction: 'تحتاج إنترنت عشان تسوي هالشي.',
    server: 'فيه مشكلة عندنا. جرّب بعد شوي.',
    notAllowed: 'ما تقدر تسوي هالشي.',
    notFound: 'ما لقينا اللي تدور عليه.',
    sessionExpired: 'انتهت الجلسة. سجّل دخولك مرة ثانية.',
    tooMany: 'محاولات كثيرة. انتظر شوي وجرّب بعدين.',
    locationDenied: 'خدمة الموقع مقفلة. فعّلها من إعدادات الجوال.',
    locationUnavailable: 'ما قدرنا نحدد الموقع.',
    cameraDenied: 'الكاميرا مقفلة. فعّلها من إعدادات الجوال.',
    notificationsDenied: 'الإشعارات مقفلة. فعّلها من إعدادات الجوال.',
    phoneInvalid: 'رقم الجوال غير صحيح.',
    required: 'هذا الحقل مطلوب.',
    tooLong: 'النص طويل.',
    companySuspended: 'حساب الشركة موقوف حاليًا. تواصل مع الشركة.',
    tripNotRunning: 'الرحلة مو شغالة.',
    syncRejected: 'بعض التسجيلات ما انقبلت. تواصل مع الشركة.',
  },

  // VoiceOver / TalkBack labels (aria-label). Visible text is preferred when it exists.
  a11y: {
    logo: 'باصنا للمدارس',
    tabBar: 'التنقل الرئيسي',
    back: 'رجوع',
    close: 'إغلاق',
    menu: 'القائمة',
    childCard: '{name}، {status}',
    map: 'خريطة موقع الباص. الحالة مكتوبة تحت الخريطة.',
    busMarker: 'موقع الباص',
    sheetHandle: 'اسحب لتكبير أو تصغير التفاصيل',
    otpInput: 'رمز التحقق، 6 أرقام',
    phoneInput: 'رقم الجوال، 10 أرقام يبدأ بـ 05',
    emergency: 'طوارئ. يفتح خيارات الاتصال والبلاغ.',
    holdToSend: 'اضغط مطوّل ثانيتين لإرسال البلاغ',
    syncState: 'حالة الإرسال: {state}',
    boardedToggle: 'تسجيل ركوب {name}',
    droppedToggle: 'تسجيل نزول {name}',
    handoverButton: 'تسليم {name}',
    medicalButton: 'ملاحظة صحية لـ{name}. فتحها يتسجل.',
    scanButton: 'مسح بطاقة الطالب بالكاميرا',
    undo: 'تراجع عن آخر تسجيل',
    removeReceiver: 'حذف {receiver}',
    callPhone: 'اتصال بـ{name}',
    loading: 'جاري التحميل',
    themeOption: 'المظهر: {name}',
    newWindow: 'يفتح صفحة الدفع',
  },

  // added by code team (stage 2) — strings the screens needed that were not in the
  // sections above. Glossary and tone: docs/ux.md §1 and §14. UX may move or reword these.
  added: {
    demoNotice: 'نسخة تجريبية: كل البيانات هنا للتجربة وما تنحفظ.',
    link: {
      relationLabel: 'صلتك بالطالب',
      relationRequired: 'اختر صلتك بالطالب.',
      noCodeBody: 'اطلب من الشركة رمز ربط للطالب.',
      codeIncomplete: 'اكتب رمز الربط كامل، 8 أرقام.',
    },
    track: {
      recenter: 'توسيط الخريطة على الباص',
      schoolMarker: 'المدرسة',
      mapAttribution: '© مساهمو OpenStreetMap',
      locationOffTitle: 'موقع الباص مقفل',
      locationOffBody: 'فعّل موقع الباص لـ{name} من «حسابي» عشان تشوف الباص هنا.',
      openSettings: 'فتح حسابي',
    },
    absence: {
      dateInputLabel: 'اختر التاريخ',
      chooseChild: 'اختر الطالب.',
    },
    settings: {
      editName: 'تعديل الاسم',
      locationTitle: 'موقع الباص وقت الرحلة',
      locationFooter: 'إذا قفلته، ما تشوف موقع الباص لهالطالب. تنبيهات الركوب والنزول توصلك عادي.',
      locationOn: 'تم تشغيل موقع الباص لـ{name}.',
      locationOff: 'تم إيقاف موقع الباص لـ{name}.',
    },
    errors: {
      childOnboard: 'باقي طالب في الباص. سجّل النزول قبل إنهاء الرحلة.',
      receiverRequired: 'اختر المستلم من القائمة قبل التسليم.',
      driverOnly: 'بدء الرحلة وإنهاؤها من جوال السائق.',
      invalidDate: 'التاريخ غير صحيح. اختر يوم من اليوم وطالع.',
      invalidInput: 'تأكد من البيانات وجرّب مرة ثانية.',
      consentRequired: 'لازم توافق على استخدام البيانات قبل تكمّل.',
      profileRequired: 'اكتب اسمك قبل تكمّل.',
      // added by code team (stage 3a)
      tooEarly: 'باقي وقت على بداية الرحلة.',
      alreadyRecorded: 'هذا التسجيل موجود من قبل.',
      notOnBoard: 'الطالب مو مسجّل إنه في الباص.',
      invalidState: 'حالة الطالب تغيّرت. حدّث القائمة.',
      receiverNotAuthorized: 'هذا الشخص مو في قائمة المستلمين.',
      invalidTime: 'وقت الجوال مو مضبوط. عدّل الساعة من الإعدادات.',
      tripCompleted: 'الرحلة انتهت.',
    },
    // added by code team (stage 3a) — driver and attendant screens
    crew: {
      syncWaiting: '{n} بانتظار الإرسال',
      handedTo: 'المستلم: {receiver}',
      keptOnBus: 'باقي في الباص',
      noStop: 'بدون محطة',
      emptyFilter: 'ما فيه طلاب هنا.',
      scanUnsupported: 'الجوال ما يدعم مسح الرمز هنا. اكتب رقم البطاقة.',
      manualCodeLabel: 'رقم بطاقة الطالب',
      manualCodeHint: '6 أرقام تحت الرمز في البطاقة.',
      manualSubmit: 'تسجيل',
      codeIncomplete: 'اكتب رقم البطاقة كامل، 6 أرقام.',
      lastScan: 'آخر تسجيل',
      menuTitle: 'الحساب',
    },
    // added by code team (stage 3a) — parents: the company took a child it could not hand over (F-3)
    resolved: {
      title: 'تحديث عن {name}',
      returned_to_school: 'رجّعت الشركة {name} للمدرسة الساعة {time}. تواصل مع الشركة للاستلام.',
      returned_to_office: 'رجّعت الشركة {name} لمكتب الشركة الساعة {time}. تواصل مع الشركة للاستلام.',
      handed_to_guardian_at_office: 'تم تسليم {name} في مكتب الشركة الساعة {time}.',
      statusSchool: 'في المدرسة مع الشركة',
      statusOffice: 'في مكتب الشركة',
      statusGuardian: 'تم التسليم في مكتب الشركة',
      statusCaption: 'الساعة {time} · تواصل مع الشركة',
    },
  },
};

function deepFreeze(o) {
  Object.values(o).forEach((v) => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  });
  return Object.freeze(o);
}
deepFreeze(t);

export default t;
