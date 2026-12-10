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
- Authorized domains: `logicmate.io`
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

## Step 6 — OAuth client (lets the customer sign in to their Drive inside the picker)
**Google Auth Platform → Clients → Create client**:
- Application type: **Web application**
- Name: `LogicMate Drive`
- Authorized JavaScript origins:
  - `https://www.logicmate.io`
  - `http://localhost:3000` (local testing)
- Authorized redirect URIs: **leave empty** (the sign-in happens in a Google pop-up in the browser; nothing goes back to our backend).
- Create → copy the **Client ID**. You don't need the client secret.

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

## Step 9 — Set on Vercel
All three are public values that the browser needs (no secret anywhere):

| Where | Name | Value |
|---|---|---|
| Vercel (frontend) | `NEXT_PUBLIC_GOOGLE_DRIVE_CLIENT_ID` | Client ID from step 6 |
| Vercel (frontend) | `NEXT_PUBLIC_GOOGLE_PICKER_API_KEY` | API key from step 7 |
| Vercel (frontend) | `NEXT_PUBLIC_GOOGLE_APP_ID` | Project number from step 1 |

Then tell me "Google Drive set up" and I'll build it.

---

## What I will build (for your information)
- **Upload → Google Drive** on the tracker's Documents/Import tab (Pro and Custom only). Google's pop-up asks the customer to sign in and allow access to the files they pick; Google's picker opens; they go into a folder and tick the documents.
- The customer's **browser** downloads each picked file from Google with that one-hour permission and uploads it to our private R2 bucket through the normal `POST /uploads` (purpose `tracker-document`) — same plan limits, 25 MB, AI read, "Needs review". Google Docs/Sheets files are saved as PDF.
- LogicMate's servers never hold a Google login: nothing to store, encrypt or disconnect. The permission ends when the tab closes (and the customer can remove LogicMate any time at myaccount.google.com/permissions).
- Privacy Policy: one line saying files picked from Google Drive, OneDrive or SharePoint are copied into the customer's tracker; we only see the files they pick (I'll give you the text).

## Not planned: automatic folder sync
Owner decision (2026-12-10): free pickers only. Background folder sync would need `drive.readonly` (restricted): Google's restricted-scope verification **plus** an annual CASA security assessment by an approved lab (a paid yearly cost) and a demo video for Google — not built.

Sources: [Choose Google Drive API scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Integrate the Google Picker into web apps](https://developers.google.com/workspace/drive/picker/guides/web-picker) · [Sensitive scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification) · [Brand verification](https://developers.google.com/identity/verification/authentication-verification)
