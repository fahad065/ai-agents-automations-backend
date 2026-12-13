import { escapeHtml } from './escape-html';

// Customer-facing reminder emails for the Invoice & Payment Reminders
// Assistant. These go to a business's own customers, so they use a plain,
// light layout with the business's name and logo (not LogicMate's dark
// look). Every value from the business or an invoice is escaped here.

export interface CustomerReminderInvoice {
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  balance: number;
  daysLate: number;
}

export interface CustomerReminderData {
  lang: 'en' | 'ar';
  businessName: string;
  logoUrl: string;
  address: string;
  replyToEmail: string;
  customerName: string;
  intro: string;              // the owner's wording, placeholders already filled
  invoices: CustomerReminderInvoice[];
  totals: string;             // "1,250.00 AED + 300.00 USD"
  bankDetails: string;
  paymentLink: string;
  mpesa: string;
  pageUrl: string;            // /pay/<token>
  paidUrl: string;            // /pay/<token>?a=paid
  unsubscribeUrl: string;
}

const T = {
  en: {
    invoice: 'Invoice', issued: 'Issued', due: 'Due', amount: 'Amount due', late: (d: number) => `${d} day${d === 1 ? '' : 's'} overdue`,
    dueToday: 'Due today', notYet: 'Not yet due', total: 'Total due', howToPay: 'How to pay', bank: 'Bank transfer', online: 'Pay online',
    mpesa: 'M-Pesa', payNow: 'Pay now', paid: "I've paid", view: 'Reply or tell us when you will pay',
    footer: (b: string, r: string) => `Sent by LogicMate on behalf of ${b}. Replies go to ${r}.`,
    unsub: "Don't want these reminders? Unsubscribe", ref: 'Please quote the invoice number as the payment reference.',
  },
  ar: {
    invoice: 'الفاتورة', issued: 'تاريخ الإصدار', due: 'تاريخ الاستحقاق', amount: 'المبلغ المستحق', late: (d: number) => `متأخرة ${d} يوم`,
    dueToday: 'مستحقة اليوم', notYet: 'لم يحن موعدها', total: 'المجموع المستحق', howToPay: 'طريقة الدفع', bank: 'تحويل بنكي', online: 'الدفع أونلاين',
    mpesa: 'M-Pesa', payNow: 'ادفع الحين', paid: 'دفعت', view: 'رد علينا أو خبرنا متى بتدفع',
    footer: (b: string, r: string) => `أرسلها LogicMate نيابة عن ${b}. الردود توصل لـ ${r}.`,
    unsub: 'ما تبي هالتذكيرات؟ إلغاء الاشتراك', ref: 'نرجو كتابة رقم الفاتورة كمرجع للدفع.',
  },
};

export const fmtMoney = (n: number, currency: string) =>
  `${(Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

const nl2br = (s: string) => escapeHtml(s).replace(/\r?\n/g, '<br>');

export function customerReminderHtml(d: CustomerReminderData): string {
  const t = T[d.lang];
  const rtl = d.lang === 'ar';
  const align = rtl ? 'right' : 'left';
  const rows = d.invoices.map((i) => {
    const status = i.daysLate > 0 ? t.late(i.daysLate) : i.daysLate === 0 ? t.dueToday : t.notYet;
    return `<tr>
      <td style="padding:10px 8px;border-bottom:1px solid #eceef2;font-weight:600;color:#111827;">${escapeHtml(i.invoiceNumber || '—')}</td>
      <td style="padding:10px 8px;border-bottom:1px solid #eceef2;color:#4b5563;white-space:nowrap;">${escapeHtml(i.dueDate)}<br><span style="font-size:12px;color:${i.daysLate > 0 ? '#b91c1c' : '#6b7280'};">${escapeHtml(status)}</span></td>
      <td style="padding:10px 8px;border-bottom:1px solid #eceef2;color:#111827;font-weight:600;white-space:nowrap;text-align:${rtl ? 'left' : 'right'};">${escapeHtml(fmtMoney(i.balance, i.currency))}</td>
    </tr>`;
  }).join('');
  const pay: string[] = [];
  if (d.paymentLink) pay.push(`<p style="margin:0 0 10px;"><a href="${escapeHtml(d.paymentLink)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px;">${t.payNow}</a></p>`);
  if (d.bankDetails) pay.push(`<p style="margin:0 0 4px;font-weight:600;color:#111827;">${t.bank}</p><p style="margin:0 0 12px;color:#374151;font-size:14px;line-height:1.5;">${nl2br(d.bankDetails)}</p>`);
  if (d.mpesa) pay.push(`<p style="margin:0 0 4px;font-weight:600;color:#111827;">${t.mpesa}</p><p style="margin:0 0 12px;color:#374151;font-size:14px;">${escapeHtml(d.mpesa)}</p>`);
  return `<!DOCTYPE html>
<html lang="${d.lang}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:28px 12px;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;" dir="${rtl ? 'rtl' : 'ltr'}">
<tr><td style="padding:24px 28px 8px;text-align:${align};">
  ${d.logoUrl ? `<img src="${escapeHtml(d.logoUrl)}" alt="${escapeHtml(d.businessName)}" style="max-height:48px;max-width:200px;display:block;margin-bottom:10px;${rtl ? 'margin-left:auto;' : ''}">` : ''}
  <p style="margin:0;font-size:18px;font-weight:700;color:#111827;">${escapeHtml(d.businessName)}</p>
</td></tr>
<tr><td style="padding:12px 28px 4px;text-align:${align};color:#374151;font-size:15px;line-height:1.6;">${nl2br(d.intro)}</td></tr>
<tr><td style="padding:12px 28px;">
  <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;text-align:${align};">
    <tr><th style="padding:8px;text-align:${align};color:#6b7280;font-size:12px;font-weight:600;border-bottom:2px solid #e5e7eb;">${t.invoice}</th>
        <th style="padding:8px;text-align:${align};color:#6b7280;font-size:12px;font-weight:600;border-bottom:2px solid #e5e7eb;">${t.due}</th>
        <th style="padding:8px;text-align:${rtl ? 'left' : 'right'};color:#6b7280;font-size:12px;font-weight:600;border-bottom:2px solid #e5e7eb;">${t.amount}</th></tr>
    ${rows}
    <tr><td colspan="2" style="padding:12px 8px;font-weight:700;color:#111827;">${t.total}</td>
        <td style="padding:12px 8px;font-weight:700;color:#111827;white-space:nowrap;text-align:${rtl ? 'left' : 'right'};">${escapeHtml(d.totals)}</td></tr>
  </table>
</td></tr>
${pay.length ? `<tr><td style="padding:8px 28px 4px;text-align:${align};">
  <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:.04em;">${t.howToPay}</p>
  ${pay.join('')}
  <p style="margin:0;color:#6b7280;font-size:12px;">${t.ref}</p>
</td></tr>` : ''}
<tr><td style="padding:18px 28px 24px;text-align:${align};">
  <a href="${escapeHtml(d.paidUrl)}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px;margin:0 6px 8px 0;">${t.paid}</a>
  <a href="${escapeHtml(d.pageUrl)}" style="display:inline-block;background:#ffffff;color:#111827;text-decoration:none;padding:9px 17px;border-radius:8px;font-weight:600;font-size:14px;border:1px solid #d1d5db;margin:0 0 8px;">${t.view}</a>
</td></tr>
</table>
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;"><tr><td style="padding:14px 8px;text-align:center;color:#9ca3af;font-size:12px;line-height:1.5;">
  ${escapeHtml(d.businessName)}${d.address ? ` · ${escapeHtml(d.address)}` : ''}<br>
  ${escapeHtml(t.footer(d.businessName, d.replyToEmail))}<br>
  <a href="${escapeHtml(d.unsubscribeUrl)}" style="color:#6b7280;">${t.unsub}</a>
</td></tr></table>
</td></tr></table>
</body></html>`;
}

// Plain-text part (better delivery, and readable in any mail app).
export function customerReminderText(d: CustomerReminderData): string {
  const t = T[d.lang];
  const lines = [
    d.businessName, '', d.intro, '',
    ...d.invoices.map((i) => `${t.invoice} ${i.invoiceNumber || '—'} · ${t.due} ${i.dueDate} · ${fmtMoney(i.balance, i.currency)}`),
    `${t.total}: ${d.totals}`, '',
  ];
  if (d.paymentLink) lines.push(`${t.online}: ${d.paymentLink}`);
  if (d.bankDetails) lines.push(`${t.bank}:`, d.bankDetails);
  if (d.mpesa) lines.push(`${t.mpesa}: ${d.mpesa}`);
  lines.push('', `${t.paid}: ${d.paidUrl}`, `${t.view}: ${d.pageUrl}`, '', t.footer(d.businessName, d.replyToEmail), `${t.unsub}: ${d.unsubscribeUrl}`);
  return lines.join('\n');
}
