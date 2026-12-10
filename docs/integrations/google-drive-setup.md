# Google Drive for the Document Tracker — set-up guide (owner)

What the customer will get: on the tracker's **Import** tab, a **Choose from Google Drive** button. It opens Google's own file picker; the customer ticks the documents (PDFs, photos) and they're imported and read like an upload. LogicMate can open **only the files the customer picks** — nothing else in their Drive.

Why this version first: it uses Google's `drive.file` permission, which Google classes as **non-sensitive** — no Google security review and no yearly assessment. "Watch a whole folder automatically" needs full read access to the Drive (`drive.readonly`), which is a **restricted** permission: Google verification plus a yearly third-party security assessment. We add that only if customers ask for it.

Time needed: about 30–45 minutes of clicking, then Google's brand check (usually minutes, sometimes a few days).

---

## Before you start
- A Google account that will own the app (best: a company account like `admin@logicmate.io`, not a personal one).
- The pages below must be live (they are): `https://www.logicmate.io`, `https://www.logicmate.io/privacy`, `https://www.logicmate.io/terms`.
- Access to the logicmate.io domain's DNS (only if Google asks you to verify the domain).

**Use the same Google Cloud project you already use for "Sign in with Google"** (the one holding `GOOGLE_CLIENT_ID`). Its branding is already set, and Google requires the Picker and the OAuth client to be in the same project.

---

## Step 1 — Open the project
1. Go to https://console.cloud.google.com
2. Top bar → project picker → choose the LogicMate project used for Google sign-in.
3. Note the **Project number**: ☰ menu → **IAM & Admin → Settings**. (We call it the *App ID* — I need it.)

## Step 2 — Turn on two APIs
☰ menu → **APIs & Services → Library**, search and click **Enable** on each:
- **Google Drive API**
- **Google Picker API**

## Step 3 — Branding (check it, it's probably done)
☰ menu → **Google Auth Platform → Branding**:
- App name: `LogicMate`
- User support email: `hello@logicmate.io`
- App logo: the LogicMate logo (square, 120×120 px). A logo triggers Google's brand check — that's fine.
- Application home page: `https://www.logicmate.io`
- Privacy policy: `https://www.logicmate.io/privacy`
- Terms of service: `https://www.logicmate.io/terms`
- Authorized domains: `logicmate.io` (and the Railway domain of the backend if it isn't on logicmate.io, e.g. `up.railway.app` is **not** allowed — use your own API domain such as `api.logicmate.io` if you have one)
- Developer contact email: `hello@logicmate.io`

Save. If it shows **Verify branding**, click it.

## Step 4 — Audience
**Google Auth Platform → Audience**:
- User type: **External**
- Publishing status: **In production** (click **Publish app** if it says *Testing* — in Testing only listed test users can connect).

## Step 5 — Data access (the permission)
**Google Auth Platform → Data Access → Add or remove scopes**:
- Tick **`.../auth/drive.file`** — "See, edit, create and delete only the specific Google Drive files you use with this app".
- Do **not** add `drive` or `drive.readonly`.
- Save. It should appear under **non-sensitive scopes**.

## Step 6 — OAuth client (for the Drive connection)
**Google Auth Platform → Clients → Create client**:
- Application type: **Web application**
- Name: `LogicMate Drive`
- Authorized JavaScript origins:
  - `https://www.logicmate.io`
  - `http://localhost:3000` (local testing)
- Authorized redirect URIs:
  - `https://<your backend domain>/api/v1/integrations/google/callback`
  - `http://localhost:4000/api/v1/integrations/google/callback`
- Create → copy the **Client ID** and **Client secret**.

## Step 7 — API key (for the file picker)
**APIs & Services → Credentials → Create credentials → API key**, then **Edit API key**:
- Name: `LogicMate Picker`
- Application restrictions: **Websites** → add
  - `https://www.logicmate.io/*`
  - `http://localhost:3000/*`
  - `https://docs.google.com/*` (the picker runs inside a Google page — without this it fails with "API developer key is invalid")
- API restrictions: **Restrict key** → tick **Google Picker API** and **Google Drive API**.
- Save → copy the key.

## Step 8 — Brand check
Back in **Google Auth Platform → Branding / Verification centre**: wait until branding shows **Verified** (usually minutes; up to a few business days). Until then customers see an "unverified app" warning when connecting.

## Step 9 — Send me (or set on Railway / Vercel)
Set these yourself — never paste the secret in chat:

| Where | Name | Value |
|---|---|---|
| Railway (backend) | `GOOGLE_DRIVE_CLIENT_ID` | Client ID from step 6 |
| Railway (backend) | `GOOGLE_DRIVE_CLIENT_SECRET` | Client secret from step 6 |
| Railway (backend) | `GOOGLE_DRIVE_REDIRECT_URI` | the production redirect URI from step 6 |
| Vercel (frontend) | `NEXT_PUBLIC_GOOGLE_PICKER_API_KEY` | API key from step 7 |
| Vercel (frontend) | `NEXT_PUBLIC_GOOGLE_APP_ID` | Project number from step 1 |

Then tell me "Google Drive set up" and I'll build the button, the connection and the import.

---

## What I will build (for your information)
- **Connect Google Drive** on the Import tab (Pro and Custom only), one connection per tracker; the access token is stored encrypted, like API keys; **Disconnect** removes it and revokes it at Google.
- **Choose from Google Drive** → Google Picker → the picked files are copied into the private R2 bucket and go through the same path as uploads (plan limits, 25 MB, AI read, "Needs review").
- Account export lists the connection; account deletion revokes it.
- Privacy Policy: one line saying Drive access is limited to the files the customer chooses and is used only to import them (I'll give you the text).

## Later, only if customers ask: automatic folder sync
Needs `drive.readonly` (restricted): Google's restricted-scope verification **plus** an annual CASA security assessment by an approved lab (cost varies, often several hundred to a few thousand USD a year), and a demo video for Google. We decide on that once Pro customers request it.

Sources: [Choose Google Drive API scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Integrate the Google Picker into web apps](https://developers.google.com/workspace/drive/picker/guides/web-picker) · [Sensitive scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification) · [Brand verification](https://developers.google.com/identity/verification/authentication-verification)
