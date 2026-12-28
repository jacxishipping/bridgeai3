export type Locale = "en" | "ar";

const LOCALE_STORAGE_KEY = "aibridge.locale.v1";

const DICTIONARY: Record<Locale, Record<string, string>> = {
  en: {
    "app.title": "AI Bridge",
    "app.subtitle": "Control Plane",
    "nav.group.Core": "Core",
    "nav.group.Automation": "Automation",
    "nav.group.Governance": "Governance",
    "nav.group.Platform": "Platform",
    "nav.overview": "Overview",
    "nav.devices": "Fleet & Devices",
    "nav.terminal": "Live Terminal",
    "nav.desktop": "Live Desktop",
    "nav.tasks": "Task Explorer",
    "nav.workflows": "Workflows & Agents",
    "nav.agents": "Agents",
    "nav.fleetops": "Fleet Ops & Cron",
    "nav.security": "Security & Policy",
    "nav.audit": "Audit & Logs",
    "nav.connections": "Connections & MCP",
    "nav.mcpservers": "MCP Servers",
    "nav.platform": "Platform Admin",
    "nav.aiconsole": "AI Console",
    "nav.settings": "Admin & Settings",
    "status.controlLink": "Control Link",
    "status.connected": "Connected",
    "status.connecting": "Connecting",
    "status.degraded": "Degraded",
    "status.lockdown": "Lockdown Active",
    "action.refresh": "Refresh telemetry",
    "action.signOut": "Sign Out",
    "action.quickJump": "Quick jump",
    "status.updated": "Updated",
    "nav.incidents": "Incidents",
    "state.offlineTitle": "Control plane unreachable",
    "state.offlineDetail": "Live telemetry polling failed. Displayed data may be stale until connectivity recovers.",
    "state.deniedTitle": "Permission denied",
    "state.emptyTitle": "No data available",
    "state.degradedTitle": "Degraded state",
    "settings.language": "Language and direction",
    "settings.density": "Row density",
    "chart.chart": "Chart",
    "chart.table": "Table",
    "chart.empty": "No samples in this window",
    "freshness.live": "live",
    "freshness.stale": "stale",
    "freshness.dead": "lost",
    "freshness.paused": "paused",
    "session.idle": "Nothing running",
    "session.selecting": "Choose a device",
    "session.connecting": "Connecting",
    "session.live": "Live",
    "session.paused": "Paused",
    "session.dropped": "Session dropped",
    "session.denied": "Blocked by policy",
    "session.unreachable": "Device unreachable",
    "session.unsupported": "Not supported on this device",
    "armed.title": "Input armed",
    "armed.detail": "Keyboard and mouse go to the remote desktop. Press Esc to disarm.",
    "viewonly.title": "View only",
    "viewonly.detail": "You can watch the screen. Nothing you click or type is sent to the device.",
    "action.arm": "Arm control",
    "action.disarm": "Disarm control",
    "action.reconnect": "Reconnect",
    "action.exportJsonl": "Export JSONL",
    "action.copy": "Copy",
    "action.copied": "Copied",
    "policy.save": "Save policy",
    "policy.discard": "Discard",
    "policy.dirty": "Unsaved changes",
    "policy.clean": "No changes",
  },
  ar: {
    "app.title": "AI Bridge",
    "app.subtitle": "لوحة التحكم",
    "nav.group.Core": "الأساسي",
    "nav.group.Automation": "الأتمتة",
    "nav.group.Governance": "الحوكمة",
    "nav.group.Platform": "المنصة",
    "nav.overview": "نظرة عامة",
    "nav.devices": "الأسطول والأجهزة",
    "nav.terminal": "الطرفية المباشرة",
    "nav.desktop": "سطح المكتب المباشر",
    "nav.tasks": "مستكشف المهام",
    "nav.workflows": "سير العمل والوكلاء",
    "nav.agents": "الوكلاء",
    "nav.fleetops": "عمليات الأسطول",
    "nav.security": "الأمان والسياسات",
    "nav.audit": "التدقيق والسجلات",
    "nav.connections": "الاتصالات و MCP",
    "nav.mcpservers": "خوادم MCP",
    "nav.platform": "إدارة المنصة",
    "nav.aiconsole": "وحدة الذكاء الاصطناعي",
    "nav.settings": "الإدارة والإعدادات",
    "status.controlLink": "رابط التحكم",
    "status.connected": "متصل",
    "status.connecting": "جارٍ الاتصال",
    "status.degraded": "متدهور",
    "status.lockdown": "إيقاف طارئ نشط",
    "action.refresh": "تحديث القياسات",
    "action.signOut": "تسجيل الخروج",
    "action.quickJump": "انتقال سريع",
    "status.updated": "آخر تحديث",
    "nav.incidents": "الحوادث",
    "state.offlineTitle": "تعذر الوصول إلى لوحة التحكم",
    "state.offlineDetail": "فشل تحديث البيانات المباشرة. قد تكون البيانات المعروضة قديمة حتى يعود الاتصال.",
    "state.deniedTitle": "تم رفض الإذن",
    "state.emptyTitle": "لا توجد بيانات",
    "state.degradedTitle": "حالة متدهورة",
    "settings.language": "اللغة والاتجاه",
    "settings.density": "كثافة الصفوف",
    "chart.chart": "مخطط",
    "chart.table": "جدول",
    "chart.empty": "لا توجد عينات في هذه النافذة",
    "freshness.live": "مباشر",
    "freshness.stale": "قديم",
    "freshness.dead": "مفقود",
    "freshness.paused": "متوقف",
    "session.idle": "لا شيء يعمل",
    "session.selecting": "اختر جهازًا",
    "session.connecting": "جارٍ الاتصال",
    "session.live": "مباشر",
    "session.paused": "متوقف مؤقتًا",
    "session.dropped": "انقطعت الجلسة",
    "session.denied": "محجوب بحسب السياسة",
    "session.unreachable": "الجهاز غير متاح",
    "session.unsupported": "غير مدعوم على هذا الجهاز",
    "armed.title": "الإدخال مفعّل",
    "armed.detail": "لوحة المفاتيح والفأرة تذهب إلى سطح المكتب البعيد. اضغط Esc لإلغاء التفعيل.",
    "viewonly.title": "عرض فقط",
    "viewonly.detail": "يمكنك مشاهدة الشاشة. لا يُرسل أي ضغط إلى الجهاز.",
    "action.arm": "تفعيل التحكم",
    "action.disarm": "إلغاء التحكم",
    "action.reconnect": "إعادة الاتصال",
    "action.exportJsonl": "تصدير JSONL",
    "action.copy": "نسخ",
    "action.copied": "تم النسخ",
    "policy.save": "حفظ السياسة",
    "policy.discard": "تجاهل",
    "policy.dirty": "تغييرات غير محفوظة",
    "policy.clean": "لا توجد تغييرات",
  },
};

export function loadStoredLocale(): Locale {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY);
    return raw === "ar" ? "ar" : "en";
  } catch {
    return "en";
  }
}

export function saveStoredLocale(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage errors
  }
}

export function applyLocaleDocument(locale: Locale): void {
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
}

export function t(locale: Locale, key: string, fallback?: string): string {
  return DICTIONARY[locale]?.[key] ?? DICTIONARY.en[key] ?? fallback ?? key;
}
