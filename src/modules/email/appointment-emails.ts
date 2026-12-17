import { escapeHtml } from './escape-html';

// Client-facing emails for the Appointment Reminders & Waitlist Automation:
// a plain, light layout with the business's name (not LogicMate's look).
// Only business name, date/time, service and address — never notes.

export interface ApptClientEmailData {
  lang: 'en' | 'ar';
  kind: 'reminder' | 'offer';
  businessName: string;
  address: string;
  mapUrl: string;
  businessPhone: string;
  replyToEmail: string;
  intro: string;          // owner's wording, placeholders filled
  when: string;           // formatted local date + time
  service: string;
  pageUrl: string;        // reminder: /a/<token>; offer: /a/offer/<token>
  confirmUrl?: string;
  cancelUrl?: string;
  unsubscribeUrl?: string;
}

const T = {
  en: {
    when: 'When', service: 'Service', where: 'Where', confirm: 'Confirm', cant: "I can't come", other: 'Reschedule or other options',
    take: 'Take this slot', map: 'Map', call: 'Call us',
    footer: (b: string, r: string) => `Sent by LogicMate on behalf of ${b}. Replies go to ${r}.`,
    unsub: "Don't want appointment reminders? Unsubscribe", offerNote: 'If someone else takes it first, the page will tell you.',
  },
  ar: {
    when: 'الموعد', service: 'الخدمة', where: 'المكان', confirm: 'أأكد', cant: 'ما أقدر أجي', other: 'تغيير الموعد أو خيارات ثانية',
    take: 'أبي هالموعد', map: 'الخريطة', call: 'اتصل فينا',
    footer: (b: string, r: string) => `أرسلها LogicMate نيابة عن ${b}. الردود توصل لـ ${r}.`,
    unsub: 'ما تبي تذكيرات المواعيد؟ إلغاء الاشتراك', offerNote: 'لو أحد ثاني أخذه قبلك، الصفحة بتخبرك.',
  },
};

const nl2br = (s: string) => escapeHtml(s).replace(/\r?\n/g, '<br>');
const btn = (href: string, label: string, primary: boolean) =>
  `<a href="${escapeHtml(href)}" style="display:inline-block;background:${primary ? '#4f46e5' : '#ffffff'};color:${primary ? '#ffffff' : '#111827'};text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px;border:1px solid ${primary ? '#4f46e5' : '#d1d5db'};margin:0 6px 8px 0;">${escapeHtml(label)}</a>`;

export function apptClientHtml(d: ApptClientEmailData): string {
  const t = T[d.lang];
  const rtl = d.lang === 'ar';
  const align = rtl ? 'right' : 'left';
  const row = (k: string, v: string) => (v ? `<tr><td style="padding:6px 0;color:#6b7280;font-size:13px;width:90px;vertical-align:top;">${k}</td><td style="padding:6px 0;color:#111827;font-size:15px;font-weight:600;">${v}</td></tr>` : '');
  const where = [escapeHtml(d.address), d.mapUrl ? `<a href="${escapeHtml(d.mapUrl)}" style="color:#4f46e5;">${t.map}</a>` : ''].filter(Boolean).join(' · ');
  const buttons = d.kind === 'offer'
    ? btn(d.pageUrl, t.take, true)
    : [d.confirmUrl ? btn(d.confirmUrl, t.confirm, true) : '', d.cancelUrl ? btn(d.cancelUrl, t.cant, false) : '', btn(d.pageUrl, t.other, false)].join('');
  return `<!doctype html><html lang="${d.lang}" dir="${rtl ? 'rtl' : 'ltr'}"><body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;border:1px solid #e5e7eb;text-align:${align};">
  <tr><td style="padding:28px 28px 8px;"><div style="font-size:20px;font-weight:700;color:#111827;">${escapeHtml(d.businessName)}</div></td></tr>
  <tr><td style="padding:8px 28px 4px;color:#374151;font-size:15px;line-height:1.6;">${nl2br(d.intro)}</td></tr>
  <tr><td style="padding:12px 28px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;">
    ${row(t.when, escapeHtml(d.when))}${row(t.service, escapeHtml(d.service))}${row(t.where, where)}
  </table></td></tr>
  <tr><td style="padding:12px 28px 4px;">${buttons}</td></tr>
  ${d.kind === 'offer' ? `<tr><td style="padding:0 28px 8px;color:#6b7280;font-size:12px;">${t.offerNote}</td></tr>` : ''}
  ${d.businessPhone ? `<tr><td style="padding:4px 28px 16px;color:#6b7280;font-size:13px;">${t.call}: <a href="tel:${escapeHtml(d.businessPhone)}" style="color:#4f46e5;">${escapeHtml(d.businessPhone)}</a></td></tr>` : ''}
  </table>
  <p style="max-width:560px;color:#9ca3af;font-size:11px;line-height:1.5;margin:14px auto 0;text-align:center;">${escapeHtml(t.footer(d.businessName, d.replyToEmail))}${d.unsubscribeUrl ? `<br><a href="${escapeHtml(d.unsubscribeUrl)}" style="color:#9ca3af;">${t.unsub}</a>` : ''}</p>
  </td></tr></table></body></html>`;
}

export function apptClientText(d: ApptClientEmailData): string {
  const t = T[d.lang];
  return [
    d.intro, '',
    `${t.when}: ${d.when}`, d.service ? `${t.service}: ${d.service}` : '', d.address ? `${t.where}: ${d.address}` : '', '',
    d.kind === 'offer' ? `${t.take}: ${d.pageUrl}` : `${t.confirm}: ${d.confirmUrl || d.pageUrl}\n${t.cant}: ${d.cancelUrl || d.pageUrl}\n${t.other}: ${d.pageUrl}`,
    d.businessPhone ? `${t.call}: ${d.businessPhone}` : '', '',
    t.footer(d.businessName, d.replyToEmail), d.unsubscribeUrl ? `${t.unsub}: ${d.unsubscribeUrl}` : '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').trim();
}
