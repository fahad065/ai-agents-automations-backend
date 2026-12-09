# Cookie Policy — "Essential cookies" section (updated 2026-12-09)

Paste into **Admin → Website Content → Pages → Cookie Policy**. Replace the whole
"Essential cookies" part (the old text said the sign-in lasts 7 days and listed
`refreshToken` as a cookie, which is no longer true). Update the "Last updated" date.

No cookie-banner change is needed: these are strictly necessary for signing in,
so they don't need consent (GDPR/ePrivacy, UAE PDPL, Kenya DPA). Analytics stays
opt-in as before.

## English

```html
<h3>Essential cookies and storage (always on)</h3>
<p>These keep you signed in and the site working. They can't be switched off, because you couldn't sign in without them.</p>
<ul>
  <li><strong>accessToken</strong> (cookie) — tells our website you're signed in, so your dashboard opens. If you ticked <em>Remember me</em> it lasts 30 days; otherwise it's deleted when you close your browser.</li>
  <li><strong>lm_session</strong> (cookie) — marks the current browser session, so a sign-in without <em>Remember me</em> ends when the browser is closed. Deleted when you close your browser.</li>
  <li><strong>accessToken, refreshToken, lm_remember, kt-auth</strong> (stored in your browser, not sent to other sites) — your sign-in keys and whether you chose <em>Remember me</em>. The sign-in key renews itself every 15 minutes while you use the site.</li>
</ul>
<p><strong>How long you stay signed in:</strong> with <em>Remember me</em> ticked, up to 30 days after your last visit. Without it, until you close your browser, and at most 12 hours. Signing out removes everything above straight away. Use <em>Remember me</em> only on your own device.</p>

<h3>Preferences (stored in your browser)</h3>
<ul>
  <li><strong>kt-theme-v2</strong> — light or dark mode.</li>
  <li><strong>lm_lang</strong> — English or Arabic.</li>
  <li><strong>lm_cookie_consent</strong> — your cookie choice.</li>
</ul>
```

## Arabic (Gulf)

```html
<h3>ملفات تعريف الارتباط والتخزين الأساسية (دايماً شغّالة)</h3>
<p>هذي تخليك مسجّل دخول وتخلي الموقع يشتغل. ما تقدر تطفيها لأنك ما بتقدر تسجّل دخول بدونها.</p>
<ul>
  <li><strong>accessToken</strong> (كوكي) — يخبر موقعنا إنك مسجّل دخول عشان تنفتح لوحة التحكم. إذا اخترت <em>تذكّرني</em> يبقى ٣٠ يوم؛ وإذا لا، ينمسح لما تسكّر المتصفح.</li>
  <li><strong>lm_session</strong> (كوكي) — يحدد جلسة المتصفح الحالية، عشان تسجيل الدخول بدون <em>تذكّرني</em> ينتهي لما تسكّر المتصفح. ينمسح لما تسكّر المتصفح.</li>
  <li><strong>accessToken وrefreshToken وlm_remember وkt-auth</strong> (محفوظة في متصفحك، وما تنرسل لمواقع ثانية) — مفاتيح تسجيل الدخول وهل اخترت <em>تذكّرني</em>. مفتاح الدخول يتجدد كل ١٥ دقيقة وانت تستخدم الموقع.</li>
</ul>
<p><strong>كم تبقى مسجّل دخول:</strong> مع <em>تذكّرني</em>، لين ٣٠ يوم من آخر زيارة. وبدونها، لين ما تسكّر المتصفح، وبحد أقصى ١٢ ساعة. تسجيل الخروج يمسح كل شي فوق على طول. استخدم <em>تذكّرني</em> بس على جهازك الخاص.</p>

<h3>التفضيلات (محفوظة في متصفحك)</h3>
<ul>
  <li><strong>kt-theme-v2</strong> — الوضع الفاتح أو الداكن.</li>
  <li><strong>lm_lang</strong> — الإنجليزي أو العربي.</li>
  <li><strong>lm_cookie_consent</strong> — اختيارك للكوكيز.</li>
</ul>
```
