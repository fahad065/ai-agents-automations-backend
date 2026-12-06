// Escapes text for an HTML email body or attribute. Every value that came
// from a customer, a website visitor or an uploaded document MUST go through
// this before it is put into email HTML — otherwise anyone could inject links
// or markup into an email sent from LogicMate.
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// A plain email address we can safely put in a mailto: link, or null.
export function safeEmail(value: unknown): string | null {
  const v = String(value ?? '').trim();
  return /^[^\s@<>"'()\\,;:]+@[^\s@<>"'()\\,;:]+\.[a-z]{2,}$/i.test(v) && v.length <= 254 ? v : null;
}
