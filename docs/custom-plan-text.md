# Custom plan text — every service in the Service Catalog

Checked 2026-12-09 against the code. Paste these into **Admin → Service Catalog → edit the service**.

**Where it shows:** the **Custom plan text** field is the one line under "Contact us" on the Custom card.
The bullets under it are built into the website and are the same for every service:
- Everything in Pro
- Chatbots also: Several bots on one account · Links to your own systems, built and quoted for you
- Tracker also: 10,000 documents and 200 GB — or more, agreed with you
- Price agreed with you, invoiced monthly · Help setting up and bringing in your existing data · Priority email support

So the Custom plan text only needs to say *who it's for*. Every extra it names is something we **build and quote per customer**,
never something that already works on Basic or Pro.

For each service: **Pricing tab** → "Show a Custom plan" ✅ ticked → **Custom plan text**; **Arabic tab** → **Custom plan text (AR)**.

---

## Chatbots

### 1. Restaurant Chatbot (`restaurant-chatbot`)
- **Custom plan text:** `Several branches, or a link to your ordering or POS system? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من فرع، أو تبي ربط مع نظام الطلبات أو الكاشير؟ نبنيه لك ونتفق وياك على السعر.`

### 2. Real Estate Chatbot (`real-estate-chatbot`)
- **Custom plan text:** `Several offices or brands, or a link to your CRM or property listings? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من مكتب أو علامة، أو تبي ربط مع نظام CRM أو قائمة عقاراتك؟ نبنيه لك ونتفق وياك على السعر.`

### 3. Clinic Chatbot (`clinic-chatbot`)
- **Custom plan text:** `Several clinic branches, or a link to your booking or patient-record system? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من فرع للعيادة، أو تبي ربط مع نظام الحجوزات أو ملفات المرضى؟ نبنيه لك ونتفق وياك على السعر.`

### 4. Gym Chatbot (`gym-chatbot`)
- **Custom plan text:** `Several gym locations, or a link to your membership or class-booking system? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من نادي، أو تبي ربط مع نظام العضويات أو حجز الكلاسات؟ نبنيه لك ونتفق وياك على السعر.`

### 5. Spa & Salon Chatbot (`spa-salon-chatbot`)
- **Custom plan text:** `Several salons, or a link to your booking system for live slots? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من صالون، أو تبي ربط مع نظام الحجوزات عشان المواعيد المتوفرة؟ نبنيه لك ونتفق وياك على السعر.`

### 6. Hotel Chatbot (`hotel-chatbot`)
- **Custom plan text:** `Several properties, live rates from your booking engine, or booking and payment in the chat? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من فندق، أو تبي الأسعار المباشرة من نظام الحجوزات، أو الحجز والدفع داخل الشات؟ نبنيه لك ونتفق وياك على السعر.`

### 7. Auto Dealership Chatbot (`auto-dealership-chatbot`)
- **Custom plan text:** `Several showrooms or brands, live stock from your dealer system, or finance and trade-in tools? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من معرض أو علامة، أو تبي المخزون المباشر من نظام الوكالة، أو أدوات التمويل وتقييم السيارة القديمة؟ نبنيه لك ونتفق وياك على السعر.`

### 8. Home Services Chatbot (`home-services-chatbot`)
- **Custom plan text:** `Several brands, booking into your job-management software, or online payment? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من علامة، أو تبي الحجز يدخل مباشرة في نظام إدارة الشغل، أو الدفع أونلاين؟ نبنيه لك ونتفق وياك على السعر.`

### 9. Car Rental Chatbot (`car-rental-chatbot`)
- **Custom plan text:** `Several brands, live fleet availability and booking, or online payment and deposits? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من علامة، أو تبي توفر السيارات والحجز المباشر، أو الدفع والعربون أونلاين؟ نبنيه لك ونتفق وياك على السعر.`

### 10. Pet Care & Vet Chatbot (`pet-care-chatbot`)
- **Custom plan text:** `Several practices, live appointment slots from your practice software, or vaccine reminders? We build it for you and agree the price with you.`
- **Custom plan text (AR):** `عندك أكثر من عيادة أو فرع، أو تبي المواعيد المتوفرة من نظام العيادة، أو تذكيرات التطعيم؟ نبنيه لك ونتفق وياك على السعر.`

---

## Automations

### 11. Document Expiry & Renewal Tracker (`document-expiry-tracker`)
- **Custom plan text:** `More than 1,000 documents, several companies or branches, or help bringing in your existing records? We agree the limits and price with you.`
- **Custom plan text (AR):** `أكثر من ١٠٠٠ مستند، أو عدة شركات أو فروع، أو تبي مساعدة في نقل سجلاتك الحالية؟ نتفق وياك على الحدود والسعر.`

**Also fix 2 FAQ answers** (Content tab → FAQ, and Arabic tab → FAQ). Replace the whole line:

EN
```
Are my documents safe?|Files are stored in a private, encrypted Cloudflare R2 bucket that is never publicly reachable — each file opens only through a link made for your signed-in account that expires after 5 minutes. Your AI key is stored encrypted and used only for your documents. Deleting your account deletes every file.
What are the limits?|Basic tracks up to 100 documents with up to 500 imports a month and 2 GB of storage; Pro tracks up to 1,000 documents with up to 5,000 imports a month and 20 GB. Each file can be up to 25 MB, and photos are compressed before upload. Need more? Custom starts at 10,000 documents, 50,000 imports a month and 200 GB, and we can raise it — the price is agreed with you.
```
(The old answers said the tracker's email address only accepts allowed senders and mentioned drive connections — both are still "coming soon" — and said Custom "has no fixed limits", which isn't true.)

AR
```
مستنداتي في أمان؟|الملفات تنحفظ في مساحة تخزين خاصة ومشفرة على Cloudflare R2 ما توصلها أي جهة من برا — وكل ملف ما ينفتح إلا برابط مسوّى لحسابك وانت مسجل دخول، والرابط ينتهي بعد ٥ دقايق. ومفتاح الذكاء الاصطناعي محفوظ مشفر وما ينستخدم إلا لمستنداتك. وإذا حذفت حسابك ينحذف كل ملف.
شو الحدود؟|الأساسية تتابع لين ١٠٠ مستند مع لين ٥٠٠ استيراد في الشهر و٢ جيجابايت تخزين؛ وبرو تتابع لين ١٠٠٠ مستند مع لين ٥٠٠٠ استيراد في الشهر و٢٠ جيجابايت. كل ملف لين ٢٥ ميجابايت، والصور تنضغط قبل الرفع. تبي أكثر؟ الباقة المخصصة تبدا من ١٠٬٠٠٠ مستند و٥٠٬٠٠٠ استيراد في الشهر و٢٠٠ جيجابايت، ونقدر نزيدها — والسعر نتفق عليه وياك.
```

Keep the line order the same as now (the Arabic tab checks the counts).
