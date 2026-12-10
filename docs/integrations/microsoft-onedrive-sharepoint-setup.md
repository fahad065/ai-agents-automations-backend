# OneDrive & SharePoint for the Document Tracker — set-up guide (owner)

What the customer will get: in the tracker's upload menu, **OneDrive / SharePoint**. Microsoft's own file picker opens (the same window Microsoft 365 uses); the customer signs in, goes into a folder in OneDrive or a SharePoint site, ticks the documents and presses Select. The files are imported and read like an upload. LogicMate only opens the files the customer picks.

Cost: **free**. Registering an app with Microsoft costs nothing, and "publisher verification" only needs a free Microsoft partner account. No yearly security assessment. (Outlook: files saved from Outlook live in OneDrive, so they're covered here. Picking attachments straight out of a mailbox is the separate "forward by email" feature.)

Time needed: about 30 minutes, plus a day or two for partner-account approval.

---

## Before you start
- A Microsoft work account for LogicMate. If you have Microsoft 365 for logicmate.io, sign in with that. If not, create a free Azure account at https://azure.microsoft.com/free (it asks for a card to confirm who you are; app registrations are free).
- Access to upload one small file to the website (I'll add it for you — step 5).

## Step 1 — Register the app
1. Go to https://entra.microsoft.com → **Identity → Applications → App registrations → New registration**.
2. Name: `LogicMate`
3. Supported account types: **Accounts in any organizational directory (any Microsoft Entra ID tenant — multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)** — this covers company OneDrive/SharePoint *and* personal OneDrive.
4. Redirect URI: platform **Single-page application (SPA)** → `https://www.logicmate.io/auth/microsoft-popup` (exactly this — it's the page Microsoft's sign-in window returns to)
5. Register.
6. Copy the **Application (client) ID** from the Overview page.

## Step 2 — Add the local testing address
**Authentication** → under *Single-page application* → **Add URI** → `http://localhost:3000/auth/microsoft-popup` → Save. Leave *Access tokens* and *ID tokens* (implicit grant) **unticked** — not needed.
No client secret or certificate is needed (the sign-in happens in a Microsoft pop-up in the browser).

## Step 3 — Read-only permissions
**API permissions → Add a permission**, all **Delegated** (these are the ones Microsoft's own File Picker docs list for reading):
- **Microsoft Graph** → `Files.Read.All` and `Sites.Read.All` (`User.Read` is already there). Personal OneDrive accounts use `Files.Read`, which Microsoft includes under the same permissions.
- **SharePoint** → `MyFiles.Read` and `AllSites.Read`.

Don't add anything with *Write*. Don't press "Grant admin consent" (that only applies to your own company). Some customers' IT departments require an admin to approve apps that read SharePoint sites — Microsoft shows their admin a one-time approval request.

## Step 4 — Branding
**Branding & properties**:
- Name: `LogicMate`, logo (square), home page `https://www.logicmate.io`, terms `https://www.logicmate.io/terms`, privacy `https://www.logicmate.io/privacy`.
- Publisher domain: choose **Verify a new domain** → `logicmate.io`. Microsoft shows a small JSON text — send it to me (it isn't secret) and I'll publish it at `https://www.logicmate.io/.well-known/microsoft-identity-association.json`; then press Verify.

## Step 5 — Publisher verification (free, recommended)
Without it, customers see "unverified" in red and many companies block the app.
1. Join the **Microsoft AI Cloud Partner Program** (free): https://partner.microsoft.com → enrol with the same work account. Note your **Partner ID** (MPN ID). Approval usually takes a day or two.
2. Back in **Branding & properties → Publisher verification** → add the Partner ID → Verify.

## Step 6 — Set on Vercel
| Where | Name | Value |
|---|---|---|
| Vercel (frontend) | `NEXT_PUBLIC_MS_PICKER_CLIENT_ID` | Application (client) ID from step 1 |

Public value, no secret. Then tell me "Microsoft set up" and I'll build it.

---

## What customers may see
- First time: a Microsoft pop-up "LogicMate wants to read files you have access to" → Accept.
- In some companies, IT only allows approved apps. Their IT admin approves LogicMate once (Microsoft shows them a "Need admin approval" request); after that everyone in that company can use it. That's normal for any app and free.

## What I will build (for your information)
- **Upload → OneDrive / SharePoint (work)** and **Upload → OneDrive (personal)** on the tracker (Pro and Custom only), next to Google Drive and "this computer". Built 2026-12-10 (`frontend src/lib/microsoft-picker.ts`, sign-in return page `/auth/microsoft-popup`).
- The customer's browser downloads each picked file from Microsoft with that short-lived permission and uploads it to our private R2 bucket through `POST /uploads` (purpose `tracker-document`) — same limits, 25 MB, AI read, "Needs review". Office files that aren't PDFs/photos are refused with a clear message (as today).
- LogicMate's servers never hold a Microsoft login. The customer can remove LogicMate at https://myapplications.microsoft.com (work) or https://account.live.com/consent/Manage (personal).

Permissions and flow follow Microsoft's File Picker v8 docs and samples (github.com/OneDrive/samples, samples/file-picking).

Sources: [File picker (v8)](https://learn.microsoft.com/onedrive/developer/controls/file-pickers/) · [Register an app](https://learn.microsoft.com/entra/identity-platform/quickstart-register-app) · [Publisher verification](https://learn.microsoft.com/entra/identity-platform/publisher-verification-overview) · [Publisher domain](https://learn.microsoft.com/entra/identity-platform/howto-configure-publisher-domain)
