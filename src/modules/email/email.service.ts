import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { escapeHtml, safeEmail } from './escape-html';
import * as Sentry from '@sentry/nestjs';
import { fmtMoney } from './payment-emails';

export interface PaymentDigestLine {
  direction: 'collect' | 'pay';
  partyName: string;
  invoiceNumber: string;
  balance: number;
  currency: string;
  dueDate: string;
  daysLeft: number;
}

export interface TrackerReminderLine {
  title: string;
  holderName: string;
  kind: 'expiry' | 'cancel_by' | 'overdue';
  date: string;
  daysLeft: number;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly apiKey = process.env.RESEND_API_KEY || '';
  private readonly from = process.env.SMTP_FROM || 'noreply@logicmate.io';
  private readonly adminEmail = process.env.ADMIN_NOTIFY_EMAIL || 'hello@logicmate.io';

  // Mail goes out from noreply@ (send-only, no inbox), so every email sets a
  // real Reply-To — many templates say "reply to this email", and without
  // this those replies (e.g. payment receipts) never reached anyone.
  // Mailbox roles: hello@ general, billing@ payments, privacy@ data requests,
  // support@ technical help, legal@ terms/contracts.
  private readonly replyTo = {
    general: process.env.REPLY_TO_EMAIL || 'hello@logicmate.io',
    billing: 'billing@logicmate.io',
    privacy: 'privacy@logicmate.io',
  };

  // ── Core send via Resend HTTP API ─────────────────────────
  private async send(
    to: string | string[],
    subject: string,
    html: string,
    cc?: string,
    attachments?: { filename: string; content: string }[],
    replyTo: string = this.replyTo.general,
  ): Promise<boolean> {
    try {
      const body: any = {
        from: `LogicMate <${this.from}>`,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
      };
      if (cc) body.cc = [cc];
      if (replyTo) body.reply_to = replyTo;
      if (attachments?.length) body.attachments = attachments;

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(`Resend API error ${res.status}: ${err}`);
      }

      this.logger.log(`[Email] ✓ Sent "${subject}" to ${Array.isArray(to) ? to.join(', ') : to}`);
      return true;
    } catch (e) {
      this.logger.error(`[Email] Failed "${subject}": ${e.message}`);
      // This previously only ever reached a Railway log line nobody was
      // watching — confirmed real-world impact: a Resend failure around
      // new-signup admin alerts went completely unnoticed until the admin
      // happened to check the production DB directly. Every email send
      // (including the admin-critical ones like new-signup/payment alerts)
      // goes through this one method, so capturing here covers all of them
      // at once rather than wrapping each call site individually.
      Sentry.captureException(e, {
        tags: { area: 'email', subject },
        extra: { to: Array.isArray(to) ? to.join(', ') : to },
      });
      return false;
    }
  }

  // Keep backward-compatible methods
  async sendEmail(to: string, subject: string, html: string): Promise<boolean> {
    return this.send(to, subject, html);
  }

  async sendEmailWithCC(to: string, cc: string, subject: string, html: string): Promise<boolean> {
    return this.send(to, subject, html, cc);
  }

  // ── Base template ─────────────────────────────────────────
  private base(content: string): string {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:40px 20px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
<tr><td style="padding-bottom:24px;text-align:center;">
  <span style="font-size:20px;font-weight:700;color:#e5e5e5;">Logic<span style="color:#7c3aed;">Mate</span></span>
</td></tr>
<tr><td style="background:#161616;border:1px solid rgba(255,255,255,0.08);border-radius:16px;overflow:hidden;">
  ${content}
</td></tr>
<tr><td style="padding:24px 0;text-align:center;">
  <p style="color:#404040;font-size:12px;margin:0;">© ${new Date().getFullYear()} LogicMate · <a href="https://www.logicmate.io" style="color:#7c3aed;text-decoration:none;">logicmate.io</a></p>
</td></tr>
</table></td></tr></table>
</body></html>`;
  }

  // ── Admin notification card ───────────────────────────────
  // Shared, styled replacement for the old crude `<p style="font-family:sans-serif">`
  // blocks previously duplicated across sendWelcomeEmail/sendPaymentSuccessEmail/
  // sendPaymentFailedEmail/sendAdminAlert — every internal admin notification
  // (new signup, verified, payment events, ad-hoc alerts) now shares one look.
  private adminNotificationCard(emoji: string, title: string, accent: string, bodyHtml: string): string {
    return this.base(`
      <div style="padding:32px 32px 28px;">
        <div style="text-align:center;margin-bottom:20px;">
          <div style="font-size:36px;margin-bottom:8px;">${emoji}</div>
          <h1 style="color:${accent};font-size:18px;font-weight:700;margin:0;">${title}</h1>
        </div>
        <div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:18px 20px;">
          ${bodyHtml}
        </div>
        <p style="color:#404040;font-size:11px;margin:18px 0 0;text-align:center;">
          ${new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })} UTC
        </p>
      </div>
    `);
  }

  private adminInfoRows(rows: { label: string; value: string }[]): string {
    return rows.map((r, i) => `
      <div style="display:flex;justify-content:space-between;gap:16px;padding:${i === 0 ? '0 0 12px' : '12px 0'} 0;${i < rows.length - 1 ? 'border-bottom:1px solid rgba(255,255,255,0.06);' : ''}">
        <span style="color:#737373;font-size:13px;">${r.label}</span>
        <span style="color:#e5e5e5;font-size:13px;font-weight:600;text-align:right;">${r.value}</span>
      </div>`).join('');
  }

  // ── 1. Welcome Email ──────────────────────────────────────
  async sendWelcomeEmail(user: { name: string; email: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:16px;">🎉</div>
        <h1 style="color:#e5e5e5;font-size:24px;font-weight:700;margin:0 0 8px;">Welcome to LogicMate!</h1>
        <p style="color:#737373;font-size:15px;margin:0 0 28px;">Your AI automation platform is ready</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;text-align:left;">
          Hi ${user.name || 'there'}, welcome aboard! LogicMate gives your business ready-made AI chatbots, agents and automations — running on your own AI keys.
        </p>
        <div style="background:#1a1a1a;border:1px solid rgba(124,58,237,0.2);border-radius:12px;padding:20px;margin:0 0 28px;text-align:left;">
          <p style="color:#a78bfa;font-size:13px;font-weight:600;margin:0 0 12px;">🚀 Get started in 3 steps:</p>
          ${['Add your AI key under API Keys', 'Pick a service under Browse Services', 'Set it up and switch it on'].map((s, i) => `
            <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;">
              <span style="width:24px;height:24px;background:#7c3aed;border-radius:50%;text-align:center;line-height:24px;color:white;font-size:12px;font-weight:700;display:inline-block;">${i + 1}</span>
              <span style="color:#d4d4d4;font-size:14px;">${s}</span>
            </div>`).join('')}
        </div>
        <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          Go to Dashboard →
        </a>
        <p style="color:#525252;font-size:13px;margin:24px 0 0;">You have a <strong style="color:#f59e0b;">30-day free trial</strong>. No credit card required.</p>
      </div>
    `);
    await this.send(user.email, '🎉 Welcome to LogicMate!', html);
    // Named "Email verified", not "New signup" — this only fires from verifyEmail(),
    // and register() already sent its own "New signup" admin alert (sendAdminAlert
    // below) the moment the account was created. Reusing "New signup" wording here
    // would read as a second, different signup instead of what actually happened.
    await this.send(this.adminEmail, `[LogicMate Admin] Email verified: ${user.name}`,
      this.adminNotificationCard('✅', 'Email verified', '#22c55e', this.adminInfoRows([
        { label: 'Name', value: user.name },
        { label: 'Email', value: user.email },
      ])));
  }

  // ── 2. Pipeline Complete ──────────────────────────────────
  async sendPipelineCompleteEmail(user: { name: string; email: string }, data: {
    title: string; resultUrl?: string; moduleName: string; cost?: number; duration?: string;
  }): Promise<void> {
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(34,197,94,0.1),rgba(34,197,94,0.05));padding:32px 36px 0;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">✅</div>
        <h1 style="color:#22c55e;font-size:22px;font-weight:700;margin:0 0 8px;">Run finished</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 24px;">${data.moduleName} · ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</p>
      </div>
      <div style="padding:28px 36px;">
        <div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.06);border-radius:12px;padding:20px;margin-bottom:24px;">
          <p style="color:#737373;font-size:11px;text-transform:uppercase;letter-spacing:0.05em;margin:0 0 6px;">Result</p>
          <p style="color:#e5e5e5;font-size:16px;font-weight:600;margin:0;">"${data.title}"</p>
        </div>
        ${data.cost ? `<div style="margin-bottom:24px;display:flex;gap:12px;">
          <div style="flex:1;background:#1a1a1a;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:14px;text-align:center;">
            <p style="color:#737373;font-size:11px;margin:0 0 4px;">AI cost (billed by your provider)</p>
            <p style="color:#f59e0b;font-size:18px;font-weight:700;margin:0;">$${data.cost.toFixed(2)}</p>
          </div>
        </div>` : ''}
        ${data.resultUrl ? `<div style="text-align:center;margin-bottom:16px;">
          <a href="${data.resultUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Open the result →</a>
        </div>` : ''}
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/pipeline-logs" style="color:#7c3aed;font-size:13px;text-decoration:none;">View run history →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `✅ ${data.moduleName} finished: "${data.title}"`, html, this.adminEmail);
  }

  // ── 3. Pipeline Failed ────────────────────────────────────
  async sendPipelineFailedEmail(user: { name: string; email: string }, data: {
    moduleName: string; errorMessage: string; step?: string;
  }): Promise<void> {
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(239,68,68,0.1),rgba(239,68,68,0.05));padding:32px 36px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">❌</div>
        <h1 style="color:#ef4444;font-size:22px;font-weight:700;margin:0 0 8px;">Run failed</h1>
        <p style="color:#737373;font-size:14px;margin:0;">${data.moduleName}${data.step ? ` · Failed at ${data.step}` : ''}</p>
      </div>
      <div style="padding:28px 36px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">Hi ${user.name || 'there'}, this run hit an error and couldn't finish.</p>
        <div style="background:#1a1a1a;border:1px solid rgba(239,68,68,0.2);border-radius:10px;padding:16px;margin-bottom:24px;">
          <p style="color:#737373;font-size:11px;text-transform:uppercase;margin:0 0 6px;">Error</p>
          <p style="color:#fca5a5;font-size:13px;font-family:monospace;margin:0;">${data.errorMessage.slice(0, 200)}</p>
        </div>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/pipeline-logs" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">View Logs & Retry →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `❌ Run failed — ${data.moduleName}`, html, this.adminEmail);
  }

  // ── 4. Trial Started ──────────────────────────────────────
  async sendTrialStartedEmail(user: { name: string; email: string }, data: {
    moduleName: string; trialEndDate: Date;
  }): Promise<void> {
    const endDate = data.trialEndDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">🚀</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">30-Day Trial Started!</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 24px;">${data.moduleName}</p>
        <div style="background:#1a1a1a;border:1px solid rgba(124,58,237,0.2);border-radius:12px;padding:20px;margin-bottom:24px;">
          <p style="color:#737373;font-size:12px;margin:0 0 4px;">Trial ends on</p>
          <p style="color:#a78bfa;font-size:20px;font-weight:700;margin:0;">${endDate}</p>
        </div>
        <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Configure & Run →</a>
      </div>
    `);
    await this.send(user.email, `🚀 Your 30-day trial for ${data.moduleName} has started!`, html);
  }

  // ── 5. Trial Expiring ─────────────────────────────────────
  async sendTrialExpiringEmail(user: { name: string; email: string }, data: {
    moduleName: string; daysLeft: number; trialEndDate: Date;
  }): Promise<void> {
    const endDate = data.trialEndDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(245,158,11,0.1),rgba(245,158,11,0.05));padding:32px 36px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">⏰</div>
        <h1 style="color:#f59e0b;font-size:22px;font-weight:700;margin:0 0 8px;">Trial Ending in ${data.daysLeft} Days</h1>
        <p style="color:#737373;font-size:14px;margin:0;">${data.moduleName} · Expires ${endDate}</p>
      </div>
      <div style="padding:28px 36px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, your trial expires in ${data.daysLeft} days. Upgrade to keep your automations running.</p>
        <div style="background:#1a1a1a;border:1px solid rgba(245,158,11,0.2);border-radius:12px;padding:20px;margin-bottom:24px;">
          <p style="color:#f59e0b;font-size:13px;font-weight:600;margin:0 0 8px;">What happens when trial expires:</p>
          <p style="color:#737373;font-size:13px;margin:0;">• Pipeline stops running automatically</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• All your settings and data are preserved</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Upgrade anytime to resume instantly</p>
        </div>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/payment-instructions" style="display:inline-block;background:linear-gradient(135deg,#f59e0b,#d97706);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">View Payment Instructions →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `⏰ Your trial expires in ${data.daysLeft} days — ${data.moduleName}`, html, undefined, undefined, this.replyTo.billing);
  }

  // ── 6. Trial Expired ──────────────────────────────────────
  async sendTrialExpiredEmail(user: { name: string; email: string }, data: { moduleName: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">⏰</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Your Trial Has Ended</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 28px;">${data.moduleName} has been paused</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">
          Your 30-day free trial has ended. To continue using your AI pipeline, 
          subscribe via manual bank transfer. All your settings and data are saved.
        </p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 28px;text-align:left;">
          <p style="color:#f59e0b;font-size:13px;font-weight:600;margin:0 0 12px;">⚡ How to continue:</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.8;margin:0;">
            1. Transfer subscription fee to our UAE bank account<br/>
            2. Send us your transaction reference<br/>
            3. We'll activate your account within 24 hours
          </p>
        </div>
        <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/payment-instructions" 
           style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          View Payment Instructions →
        </a>
        <p style="color:#525252;font-size:12px;margin:20px 0 0;">
          Questions? Reply to this email or contact billing@logicmate.io
        </p>
      </div>
    `);
    await this.send(user.email, `Your trial has ended — continue with ${data.moduleName}`, html, undefined, undefined, this.replyTo.billing);
  }

  // ── Welcome sequence (day 1 / 3 / 7 after signup) ─────────
  // Day 1 — add your own AI key (bring-your-own-key).
  async sendDay1Email(user: { name: string; email: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:48px;margin-bottom:12px;text-align:center;">🔑</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;text-align:center;">One step to get started</h1>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, welcome to LogicMate!</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Your chatbots, agents and automations run on your own AI account, so you only pay your AI provider for what you use — we never mark it up. Adding a key takes two minutes:</p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 28px;">
          <p style="color:#a3a3a3;font-size:13px;line-height:1.8;margin:0;">
            Use one of: <strong style="color:#e5e5e5;">OpenAI</strong>, <strong style="color:#e5e5e5;">Anthropic (Claude)</strong> or <strong style="color:#e5e5e5;">Google Gemini</strong>.<br/>
            Your key is stored encrypted and only used for your own services.
          </p>
        </div>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/api-keys" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Add my AI key →</a>
        </div>
        <p style="color:#525252;font-size:12px;margin:20px 0 0;text-align:center;">Questions? Reply to this email — we respond within a few hours.</p>
      </div>
    `);
    await this.send(user.email, `One step to get started with LogicMate`, html);
  }

  // Day 3 — get the first service running.
  async sendDay3Email(user: { name: string; email: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:48px;margin-bottom:12px;text-align:center;">🚀</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;text-align:center;">Your first service — step by step</h1>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, here's how to get your first LogicMate service working for your business:</p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 28px;">
          <div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;">
            <div style="width:24px;height:24px;border-radius:50%;background:#7c3aed;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;">1</div>
            <div>
              <p style="color:#e5e5e5;font-size:13px;font-weight:600;margin:0 0 4px;">Add your AI key</p>
              <p style="color:#a3a3a3;font-size:12px;margin:0;">API Keys → add your OpenAI, Claude or Gemini key</p>
            </div>
          </div>
          <div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;">
            <div style="width:24px;height:24px;border-radius:50%;background:#7c3aed;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;">2</div>
            <div>
              <p style="color:#e5e5e5;font-size:13px;font-weight:600;margin:0 0 4px;">Pick a service</p>
              <p style="color:#a3a3a3;font-size:12px;margin:0;">Browse Services → choose a chatbot for your industry (every one starts with a 30-day free trial)</p>
            </div>
          </div>
          <div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;">
            <div style="width:24px;height:24px;border-radius:50%;background:#7c3aed;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;">3</div>
            <div>
              <p style="color:#e5e5e5;font-size:13px;font-weight:600;margin:0 0 4px;">Add what it should know</p>
              <p style="color:#a3a3a3;font-size:12px;margin:0;">Your services, prices, opening hours and common questions — or ask our team to do it for you</p>
            </div>
          </div>
          <div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;">
            <div style="width:24px;height:24px;border-radius:50%;background:#22c55e;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;">4</div>
            <div>
              <p style="color:#e5e5e5;font-size:13px;font-weight:600;margin:0 0 4px;">Go live</p>
              <p style="color:#a3a3a3;font-size:12px;margin:0;">Paste one line of code on your website and your assistant starts answering customers</p>
            </div>
          </div>
        </div>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/services" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Browse services →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `Your first LogicMate service — here's exactly how`, html);
  }

  // Day 7 — tips.
  async sendDay7Email(user: { name: string; email: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:48px;margin-bottom:12px;text-align:center;">📈</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;text-align:center;">5 tips to get more from LogicMate</h1>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, you've been with us for a week. Here's what makes the biggest difference:</p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 28px;">
          <p style="color:#a3a3a3;font-size:13px;line-height:2;margin:0;">
            1. <strong style="color:#e5e5e5;">Answer the questions customers really ask</strong> — check your conversations weekly and add what's missing<br/>
            2. <strong style="color:#e5e5e5;">Keep prices and hours current</strong> — edits go live instantly<br/>
            3. <strong style="color:#e5e5e5;">Turn on hand-off</strong> — anything the assistant can't answer reaches your team<br/>
            4. <strong style="color:#e5e5e5;">Reply to leads fast</strong> — every new contact lands in your inbox with a one-tap WhatsApp button<br/>
            5. <strong style="color:#e5e5e5;">Add WhatsApp and Instagram</strong> — on the Pro plan, where most customers message you
          </p>
        </div>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Open my dashboard →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `5 tips to get more from LogicMate`, html);
  }

  // ── 7. Password Reset ─────────────────────────────────────
  async sendPasswordResetEmail(user: { name: string; email: string }, resetToken: string): Promise<void> {
    const resetUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/auth/reset-password?token=${resetToken}`;
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">🔐</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Reset Your Password</h1>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, click the button below to set a new password. This link expires in 1 hour.</p>
        <a href="${resetUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Reset Password →</a>
        <p style="color:#525252;font-size:13px;margin:24px 0 0;">If you didn't request this, ignore this email.</p>
      </div>
    `);
    await this.send(user.email, '🔐 Reset your LogicMate password', html);
  }

  // ── 8. Payment Success ────────────────────────────────────
  async sendPaymentSuccessEmail(user: { name: string; email: string }, data: {
    plan: string; amount: number; nextBillingDate?: string;
  }): Promise<void> {
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(34,197,94,0.1),rgba(34,197,94,0.05));padding:32px 36px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">✅</div>
        <h1 style="color:#22c55e;font-size:22px;font-weight:700;margin:0 0 8px;">Payment Successful!</h1>
        <p style="color:#737373;font-size:14px;margin:0;">${data.plan} Plan</p>
      </div>
      <div style="padding:28px 36px;">
        <div style="background:#1a1a1a;border:1px solid rgba(34,197,94,0.2);border-radius:12px;padding:20px;margin-bottom:24px;text-align:center;">
          <p style="color:#737373;font-size:12px;margin:0 0 4px;">Amount charged</p>
          <p style="color:#22c55e;font-size:28px;font-weight:700;margin:0;">$${data.amount.toFixed(2)}</p>
          ${data.nextBillingDate ? `<p style="color:#525252;font-size:12px;margin:8px 0 0;">Next billing: ${data.nextBillingDate}</p>` : ''}
        </div>
        <p style="color:#a3a3a3;font-size:14px;line-height:1.6;margin:0 0 24px;">Thank you for subscribing to LogicMate! Your agents are now active and running.</p>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Go to Dashboard →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `✅ Payment confirmed — ${data.plan} Plan`, html);
    await this.send(this.adminEmail, `[LogicMate Admin] Payment received: ${user.name} (${data.plan})`,
      this.adminNotificationCard('💰', 'Payment received', '#22c55e', this.adminInfoRows([
        { label: 'Name', value: user.name },
        { label: 'Email', value: user.email },
        { label: 'Plan', value: data.plan },
        { label: 'Amount', value: `$${data.amount.toFixed(2)}` },
      ])));
  }

  // ── 9. Payment Failed ─────────────────────────────────────
  async sendPaymentFailedEmail(user: { name: string; email: string }, data: {
    plan: string; amount: number; reason?: string;
  }): Promise<void> {
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(239,68,68,0.1),rgba(239,68,68,0.05));padding:32px 36px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">⚠️</div>
        <h1 style="color:#ef4444;font-size:22px;font-weight:700;margin:0 0 8px;">Payment Failed</h1>
        <p style="color:#737373;font-size:14px;margin:0;">${data.plan} Plan · $${data.amount}</p>
      </div>
      <div style="padding:28px 36px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">Hi ${user.name || 'there'}, we couldn't process your payment${data.reason ? `: ${data.reason}` : '.'}. Please update your payment method to keep your agents running.</p>
        <div style="text-align:center;">
          <a href="${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/payment-instructions" style="display:inline-block;background:linear-gradient(135deg,#ef4444,#dc2626);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">View Payment Instructions →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `⚠️ Payment failed — action required`, html);
    await this.send(this.adminEmail, `[LogicMate Admin] Payment FAILED: ${user.name} (${data.plan})`,
      this.adminNotificationCard('⚠️', 'Payment failed', '#ef4444', this.adminInfoRows([
        { label: 'Name', value: user.name },
        { label: 'Email', value: user.email },
        { label: 'Plan', value: data.plan },
        { label: 'Reason', value: data.reason || 'Unknown' },
      ])));
  }

  // ── 10. Admin Alert ───────────────────────────────────────
  async sendAdminAlert(subject: string, message: string): Promise<void> {
    const html = this.adminNotificationCard('🔔', subject, '#a78bfa',
      `<p style="color:#d4d4d4;font-size:14px;line-height:1.6;margin:0;">${message}</p>`);
    await this.send(this.adminEmail, `[LogicMate Admin] ${subject}`, html);
  }

  // Custom plan "Request a quote" (public form). Every value is visitor-typed.
  async sendQuoteRequestEmail(r: {
    name: string; email: string; company: string; phone: string; teamSize: string; volume: string;
    message: string; serviceName: string; serviceSlug: string; serviceType: string;
  }): Promise<void> {
    const row = (k: string, v: string) => (v ? `<tr><td style="color:#a3a3a3;padding:4px 12px 4px 0;vertical-align:top;">${k}</td><td style="color:#e5e5e5;padding:4px 0;">${escapeHtml(v)}</td></tr>` : '');
    const html = this.adminNotificationCard('💼', `Custom plan request — ${escapeHtml(r.serviceName)}`, '#a78bfa',
      `<table style="font-size:14px;line-height:1.5;border-collapse:collapse;">
        ${row('Service', `${r.serviceName}${r.serviceType ? ` (${r.serviceType})` : ''}`)}
        ${row('Name', r.name)}${row('Email', r.email)}${row('Company', r.company)}${row('Phone', r.phone)}
        ${row('Team size', r.teamSize)}${row('Volume', r.volume)}
      </table>
      <p style="color:#d4d4d4;font-size:14px;line-height:1.6;margin:14px 0 0;white-space:pre-wrap;">${escapeHtml(r.message)}</p>
      <p style="color:#a3a3a3;font-size:12px;margin:14px 0 0;">Reply to this email to answer them directly.</p>`);
    await this.send(this.adminEmail, `[LogicMate] Custom plan request: ${r.serviceName}`, html, undefined, undefined, r.email);
  }

  async sendVerificationEmail(user: { name: string; email: string }, token: string): Promise<void> {
    const verifyUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/verify-email?token=${token}`;
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:16px;">✉️</div>
        <h1 style="color:#e5e5e5;font-size:24px;font-weight:700;margin:0 0 8px;">Verify your email</h1>
        <p style="color:#737373;font-size:15px;margin:0 0 28px;">One click to activate your LogicMate account</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 32px;">
          Hi ${user.name}, click the button below to verify your email address and start automating your content.
        </p>
        <a href="${verifyUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:16px 40px;border-radius:10px;font-weight:700;font-size:16px;letter-spacing:-0.01em;">
          Verify Email Address →
        </a>
        <p style="color:#525252;font-size:13px;margin:28px 0 0;">
          This link expires in 24 hours. If you didn't create an account, ignore this email.
        </p>
        <p style="color:#333;font-size:12px;margin:16px 0 0;word-break:break-all;">
          Or copy this link: ${verifyUrl}
        </p>
      </div>
    `);
    await this.send(user.email, '✉️ Verify your LogicMate email address', html);
  }

  // ── 12. Chatbot Setup Guide ───────────────────────────────
  // Sent once, right after a new chatbot is created (ChatbotsService.create()),
  // to whichever account owns the bot — the client themselves, or the client
  // an admin created it for on their behalf. Covers what the client owns
  // (Overview + Knowledge Base + their own OpenAI key), a tour of every
  // dashboard tab, and the two paths for connecting WhatsApp/Instagram
  // (Pro plan and up): the client sets up their own Meta Business and grants
  // us Partner/Admin access (recommended), or we do the whole thing for them
  // on a call — see backend CLAUDE.md's "Chatbot onboarding model" and
  // "Ownership model" sections. The same content also lives permanently in
  // the dashboard's "Guide to Setup" tab, so losing this email isn't a dead
  // end — the PDF is a nice-to-have, not the only copy.
  private setupGuidePdfCache: string | null | undefined;

  private loadSetupGuidePdfBase64(): string | null {
    if (this.setupGuidePdfCache !== undefined) return this.setupGuidePdfCache;
    try {
      const pdfPath = path.join(__dirname, '..', '..', 'assets', 'chatbot-setup-guide.pdf');
      this.setupGuidePdfCache = fs.readFileSync(pdfPath).toString('base64');
    } catch (e) {
      this.logger.warn(`Chatbot setup guide PDF not found, sending email without attachment: ${e.message}`);
      this.setupGuidePdfCache = null;
    }
    return this.setupGuidePdfCache;
  }

  async sendChatbotSetupGuideEmail(user: { name: string; email: string }, data: { chatbotName: string }): Promise<void> {
    const dashboardUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules`;
    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:48px;margin-bottom:12px;text-align:center;">🤖</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;text-align:center;">"${data.chatbotName}" is created!</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 24px;text-align:center;">Here's exactly what happens next</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, your chatbot is set up but still private — it starts answering real customers once its content is added and a channel is connected. We've attached a full setup guide (PDF) with a tour of every tab; the short version is below.</p>
        <div style="background:#0d1f14;border:1px solid rgba(34,197,94,0.25);border-radius:10px;padding:18px 20px;margin:0 0 16px;">
          <p style="color:#4ade80;font-size:13px;font-weight:600;margin:0 0 10px;">✅ What you'll do — no technical skills needed</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.9;margin:0;">
            1. <strong style="color:#e5e5e5;">Overview tab</strong> — name, description, persona, language, fallback message, optional booking link<br/>
            2. <strong style="color:#e5e5e5;">Knowledge Base tab</strong> — your menu, hours, prices, FAQs — the only source your bot answers from<br/>
            3. <strong style="color:#e5e5e5;">Your OpenAI key</strong> — free account at platform.openai.com, paste it in (or send it to us)
          </p>
        </div>
        <div style="background:#151020;border:1px solid rgba(120,113,140,0.25);border-radius:10px;padding:18px 20px;margin:0 0 16px;">
          <p style="color:#c4b5fd;font-size:13px;font-weight:600;margin:0 0 10px;">🗂️ What each tab does</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.9;margin:0;">
            <strong style="color:#e5e5e5;">Channels</strong> — website widget (no Meta account needed), plus WhatsApp/Instagram on the Pro plan and up<br/>
            <strong style="color:#e5e5e5;">Conversations</strong> — every chat, with any captured name/phone/email auto-pinned to the top<br/>
            <strong style="color:#e5e5e5;">Analytics</strong> — conversation/message totals and channel breakdown (Pro plan and up)<br/>
            <strong style="color:#e5e5e5;">Billing</strong> — your plan, trial countdown, and payment history
          </p>
        </div>
        <div style="background:#1a1530;border:1px solid rgba(124,58,237,0.25);border-radius:10px;padding:18px 20px;margin:0 0 28px;">
          <p style="color:#a78bfa;font-size:13px;font-weight:600;margin:0 0 10px;">🔧 Connecting WhatsApp &amp; Instagram (Pro plan and up)</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.9;margin:0;">
            Both need a real Meta Business App behind them — two ways to get there:<br/>
            <strong style="color:#e5e5e5;">Option A (recommended):</strong> you create your own free Meta Business Portfolio and app, then grant us Partner/Admin access — never your password, revocable any time. We configure everything inside your own app and hand the credentials back.<br/>
            <strong style="color:#e5e5e5;">Option B:</strong> reply to this email with the WhatsApp number / Instagram account you'd like connected, and we'll do the entire setup for you on a call instead.<br/>
            Instagram also needs a short review from Meta before it fully goes live — a few days, on their side.
          </p>
        </div>
        <div style="text-align:center;">
          <a href="${dashboardUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Open Your Chatbot →</a>
        </div>
        <p style="color:#525252;font-size:12px;margin:24px 0 0;text-align:center;">This same guide — always up to date with your bot's actual plan — is under the "Guide to Setup" tab in your chatbot's dashboard.<br/>Questions? Reply to this email or write to hello@logicmate.io</p>
      </div>
    `);
    const pdf = this.loadSetupGuidePdfBase64();
    const attachments = pdf ? [{ filename: 'LogicMate-Chatbot-Setup-Guide.pdf', content: pdf }] : undefined;
    await this.send(user.email, `🤖 "${data.chatbotName}" is created — here's what's next`, html, undefined, attachments);
  }

  // ── 14. Chatbot lead captured ──────────────────────────────
  // Fires the first time a conversation on a chatbot yields a phone number
  // or email — the whole point being to get a real customer contact in
  // front of the owner fast, on every tier (Basic included), regardless of
  // whether WhatsApp/Instagram channels are even connected.
  async sendChatbotLeadEmail(
    user: { name: string; email: string },
    data: {
      chatbotId: string;
      chatbotName: string;
      visitorName?: string;
      visitorEmail?: string;
      visitorPhone?: string;
      snippet: string;
      /** The conversation was already handed to the team (they're waiting). */
      waitingForTeam?: boolean;
    },
  ): Promise<void> {
    // Visitor-typed text: escape everything before it goes into HTML (the
    // subject line is plain text, so it keeps the original, capped).
    const subjectBot = String(data.chatbotName || '').slice(0, 80);
    const subjectVisitor = String(data.visitorName || '').replace(/[\r\n]/g, ' ').slice(0, 60);
    data = {
      ...data,
      chatbotName: escapeHtml(data.chatbotName),
      visitorName: data.visitorName ? escapeHtml(data.visitorName) : undefined,
      visitorEmail: safeEmail(data.visitorEmail) || undefined,
      visitorPhone: data.visitorPhone ? escapeHtml(data.visitorPhone) : undefined,
      snippet: escapeHtml(data.snippet),
    };
    const dashboardUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/chatbots/${data.chatbotId}?tab=conversations`;
    const waLink = data.visitorPhone
      ? `https://wa.me/${data.visitorPhone.replace(/[^\d]/g, '')}`
      : null;

    const actions = [
      waLink
        ? `<a href="${waLink}" style="display:inline-block;background:#1a9e52;color:white;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;font-size:14px;margin:0 6px 10px;">💬 Message on WhatsApp</a>`
        : '',
      data.visitorEmail
        ? `<a href="mailto:${data.visitorEmail}" style="display:inline-block;background:#27272a;color:#e5e5e5;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;font-size:14px;margin:0 6px 10px;">✉️ Email them</a>`
        : '',
    ].join('');

    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:44px;margin-bottom:12px;text-align:center;">🎯</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">New lead from "${data.chatbotName}"</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 24px;text-align:center;">${data.waitingForTeam
          ? "This is the customer the bot handed to your team — they're waiting for you to get back to them."
          : "A customer shared their contact details in chat — reach out while it's fresh."}</p>
        <div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:18px 20px;margin:0 0 20px;">
          ${this.adminInfoRows([
            ...(data.visitorName ? [{ label: 'Name', value: data.visitorName }] : []),
            ...(data.visitorPhone ? [{ label: 'Phone', value: data.visitorPhone }] : []),
            ...(data.visitorEmail ? [{ label: 'Email', value: data.visitorEmail }] : []),
          ])}
        </div>
        <div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px;margin:0 0 24px;">
          <p style="color:#525252;font-size:11px;font-weight:600;margin:0 0 6px;text-transform:uppercase;letter-spacing:0.04em;">Last message</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.6;margin:0;font-style:italic;">"${data.snippet}"</p>
        </div>
        <div style="text-align:center;margin-bottom:20px;">${actions}</div>
        <div style="text-align:center;">
          <a href="${dashboardUrl}" style="color:#7c3aed;text-decoration:none;font-size:13px;font-weight:600;">View full conversation →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `🎯 New lead from "${subjectBot}"${subjectVisitor ? ' — ' + subjectVisitor : ''}`, html);
  }

  // ── 14b. Chatbot human handoff — fired when the bot can't answer or a
  // customer explicitly asks for a person, and the owner has humanHandoff
  // enabled (see ChatService.notifyHandoff). Same real-time-notification
  // pattern as sendChatbotLeadEmail above, since this is meant to be the
  // "wow" moment of a live demo just like the lead-capture email is.
  async sendChatbotHandoffEmail(
    user: { name: string; email: string },
    data: {
      chatbotId: string;
      chatbotName: string;
      visitorName?: string;
      visitorEmail?: string;
      visitorPhone?: string;
      snippet: string;
    },
  ): Promise<void> {
    // Visitor-typed text: escape everything before it goes into HTML (the
    // subject line is plain text, so it keeps the original, capped).
    const subjectBot = String(data.chatbotName || '').slice(0, 80);
    const subjectVisitor = String(data.visitorName || '').replace(/[\r\n]/g, ' ').slice(0, 60);
    data = {
      ...data,
      chatbotName: escapeHtml(data.chatbotName),
      visitorName: data.visitorName ? escapeHtml(data.visitorName) : undefined,
      visitorEmail: safeEmail(data.visitorEmail) || undefined,
      visitorPhone: data.visitorPhone ? escapeHtml(data.visitorPhone) : undefined,
      snippet: escapeHtml(data.snippet),
    };
    const dashboardUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/chatbots/${data.chatbotId}?tab=conversations`;
    const waLink = data.visitorPhone
      ? `https://wa.me/${data.visitorPhone.replace(/[^\d]/g, '')}`
      : null;

    const actions = [
      waLink
        ? `<a href="${waLink}" style="display:inline-block;background:#1a9e52;color:white;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;font-size:14px;margin:0 6px 10px;">💬 Message on WhatsApp</a>`
        : '',
      data.visitorEmail
        ? `<a href="mailto:${data.visitorEmail}" style="display:inline-block;background:#27272a;color:#e5e5e5;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;font-size:14px;margin:0 6px 10px;">✉️ Email them</a>`
        : '',
    ].join('');

    const html = this.base(`
      <div style="padding:40px 36px;">
        <div style="font-size:44px;margin-bottom:12px;text-align:center;">🙋</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">A customer needs you — "${data.chatbotName}"</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 24px;text-align:center;">The bot couldn't help with this one (or they asked for a person) — take it from here.</p>
        ${data.visitorPhone || data.visitorEmail
          ? `<div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:18px 20px;margin:0 0 20px;">
          ${this.adminInfoRows([
            ...(data.visitorName ? [{ label: 'Name', value: data.visitorName }] : []),
            ...(data.visitorPhone ? [{ label: 'Phone', value: data.visitorPhone }] : []),
            ...(data.visitorEmail ? [{ label: 'Email', value: data.visitorEmail }] : []),
          ])}
        </div>`
          : `<div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:16px 20px;margin:0 0 20px;">
          <p style="color:#e5e5e5;font-size:13px;font-weight:600;margin:0 0 6px;">No contact details yet</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.6;margin:0;">${data.visitorName ? `${data.visitorName} hasn't` : "The customer hasn't"} shared a phone number or email. The bot has asked for them — if they reply, you'll get a "New lead" email with their details. Until then you can follow the chat in your dashboard.</p>
        </div>`}
        <div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px;margin:0 0 24px;">
          <p style="color:#525252;font-size:11px;font-weight:600;margin:0 0 6px;text-transform:uppercase;letter-spacing:0.04em;">Last message</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.6;margin:0;font-style:italic;">"${data.snippet}"</p>
        </div>
        <div style="text-align:center;margin-bottom:20px;">${actions}</div>
        <div style="text-align:center;">
          <a href="${dashboardUrl}" style="color:#7c3aed;text-decoration:none;font-size:13px;font-weight:600;">View full conversation →</a>
        </div>
      </div>
    `);
    await this.send(user.email, `🙋 A customer needs you — "${subjectBot}"`, html);
  }

  // ── 15. Chatbot trial expiring / expired ───────────────────
  // Chatbot-specific counterparts to sendTrialExpiringEmail()/
  // sendTrialExpiredEmail() above (which stay as-is — agents/automations'
  // pipeline-services.cron.ts still uses those generic ones).
  // A chatbot's trial billing is tracked per-bot on Chatbot.billing, not
  // the account-level UserModule billing those generic emails assume, so
  // reusing them would send a client to /dashboard/payment-instructions —
  // the generic agents/automations bank-transfer page, which has no idea
  // which chatbot they mean or what its fee is — instead of this bot's own
  // Billing tab, where the real amount, bank details, and the
  // notify-payment "I've paid" form tied to *this* chatbot's billing
  // record actually live. Fired by chatbot-billing.cron.ts at 5 days left
  // (day 25 of a 30-day trial) and again once the trial actually expires.
  // Manual bank transfer only for now, matching the pricing page's own
  // copy — Stripe is a planned follow-up once the trade license lands.
  private formatMoney(amount: number, currency: string): string {
    return `${currency === 'USD' ? '$' : currency + ' '}${amount.toLocaleString()}`;
  }

  // Paid month ending in a few days (subscription-renewal.cron.ts).
  async sendRenewalReminderEmail(
    user: { name: string; email: string },
    d: { serviceName: string; daysLeft: number; renewalDate: Date; amount: number; currency: string; link: string },
  ): Promise<void> {
    const date = d.renewalDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    const html = this.base(`
      <div style="padding:32px 36px 8px;text-align:center;">
        <div style="font-size:44px;margin-bottom:10px;">🗓️</div>
        <h1 style="color:#e5e5e5;font-size:21px;font-weight:700;margin:0 0 6px;">"${escapeHtml(d.serviceName)}" renews in ${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'}</h1>
        <p style="color:#737373;font-size:14px;margin:0;">Next month starts ${date}</p>
      </div>
      <div style="padding:20px 36px 32px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">Hi ${escapeHtml(user.name || 'there')}, please send next month's payment before ${date} so it keeps running without a break.</p>
        <div style="background:#1a1a1a;border:1px solid rgba(124,58,237,0.25);border-radius:12px;padding:18px;margin-bottom:22px;">
          <p style="color:#a78bfa;font-size:14px;font-weight:600;margin:0 0 6px;">Amount: ${this.formatMoney(d.amount, d.currency)} for the next 30 days</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Bank transfer — the details and an "I've paid" form are on the Billing tab</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Paying early is fine: the new month starts when this one ends</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• You get a numbered invoice by email once we confirm it</p>
        </div>
        <div style="text-align:center;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:13px 30px;border-radius:10px;font-weight:600;font-size:15px;">Go to Billing →</a></div>
        <p style="color:#525252;font-size:12px;margin:22px 0 0;text-align:center;">Questions? Reply to this email or write to billing@logicmate.io</p>
      </div>
    `);
    await this.send(user.email, `🗓️ "${d.serviceName}" renews in ${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'} — ${this.formatMoney(d.amount, d.currency)}`, html, undefined, undefined, this.replyTo.billing);
  }

  // Paid month ended without a confirmed payment → Payment due.
  async sendRenewalLapsedEmail(
    user: { name: string; email: string },
    d: { serviceName: string; amount: number; currency: string; isChatbot: boolean; link: string },
  ): Promise<void> {
    const stopped = d.isChatbot ? 'Your chatbot has stopped answering customers' : 'It has stopped running';
    const html = this.base(`
      <div style="padding:32px 36px 8px;text-align:center;">
        <div style="font-size:44px;margin-bottom:10px;">⏸️</div>
        <h1 style="color:#ef4444;font-size:21px;font-weight:700;margin:0 0 6px;">"${escapeHtml(d.serviceName)}" is paused — payment due</h1>
      </div>
      <div style="padding:20px 36px 32px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">Hi ${escapeHtml(user.name || 'there')}, your paid month has ended and we haven't received the next payment yet. ${stopped} until it's paid. Nothing is deleted — your settings and data are all kept.</p>
        <div style="background:#1a1a1a;border:1px solid rgba(239,68,68,0.25);border-radius:12px;padding:18px;margin-bottom:22px;">
          <p style="color:#ef4444;font-size:14px;font-weight:600;margin:0 0 6px;">Amount due: ${this.formatMoney(d.amount, d.currency)}</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Pay by bank transfer and tell us on the Billing tab</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• It starts again as soon as we confirm the payment</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Already paid? Reply with your transfer reference and we'll sort it out</p>
        </div>
        <div style="text-align:center;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#ef4444,#dc2626);color:white;text-decoration:none;padding:13px 30px;border-radius:10px;font-weight:600;font-size:15px;">Pay now →</a></div>
      </div>
    `);
    await this.send(user.email, `⏸️ "${d.serviceName}" is paused — payment due`, html, undefined, undefined, this.replyTo.billing);
  }

  async sendChatbotTrialExpiringEmail(
    user: { name: string; email: string },
    data: { chatbotId: string; chatbotName: string; daysLeft: number; trialEndDate: Date; monthlyFee: number; setupFee: number; currency: string },
  ): Promise<void> {
    const billingUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/chatbots/${data.chatbotId}?tab=billing`;
    const endDate = data.trialEndDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
    const due = data.setupFee > 0
      ? `${this.formatMoney(data.setupFee, data.currency)} setup fee + ${this.formatMoney(data.monthlyFee, data.currency)}/mo`
      : `${this.formatMoney(data.monthlyFee, data.currency)}/mo`;
    const html = this.base(`
      <div style="background:linear-gradient(135deg,rgba(245,158,11,0.1),rgba(245,158,11,0.05));padding:32px 36px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:48px;margin-bottom:12px;">⏰</div>
        <h1 style="color:#f59e0b;font-size:22px;font-weight:700;margin:0 0 8px;">"${data.chatbotName}" trial ending in ${data.daysLeft} days</h1>
        <p style="color:#737373;font-size:14px;margin:0;">Expires ${endDate}</p>
      </div>
      <div style="padding:28px 36px;">
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">Hi ${user.name || 'there'}, your chatbot's 30-day trial ends in ${data.daysLeft} days. Send the transfer below before then so it keeps answering customers live without any gap.</p>
        <div style="background:#1a1a1a;border:1px solid rgba(245,158,11,0.2);border-radius:12px;padding:20px;margin-bottom:24px;">
          <p style="color:#f59e0b;font-size:13px;font-weight:600;margin:0 0 8px;">Amount due: ${due}</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Right now this is a manual bank transfer — no card needed</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Bank details and an "I've paid" form are on your chatbot's Billing tab</p>
          <p style="color:#737373;font-size:13px;margin:4px 0 0;">• Your knowledge base, channels and settings are all preserved either way</p>
        </div>
        <div style="text-align:center;">
          <a href="${billingUrl}" style="display:inline-block;background:linear-gradient(135deg,#f59e0b,#d97706);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">Go to Billing →</a>
        </div>
        <p style="color:#525252;font-size:12px;margin:24px 0 0;text-align:center;">Questions? Reply to this email or write to billing@logicmate.io</p>
      </div>
    `);
    await this.send(user.email, `⏰ "${data.chatbotName}" trial expires in ${data.daysLeft} days`, html, undefined, undefined, this.replyTo.billing);
  }

  async sendChatbotTrialExpiredEmail(
    user: { name: string; email: string },
    data: { chatbotId: string; chatbotName: string; monthlyFee: number; setupFee: number; currency: string },
  ): Promise<void> {
    const billingUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/chatbots/${data.chatbotId}?tab=billing`;
    const due = data.setupFee > 0
      ? `${this.formatMoney(data.setupFee, data.currency)} setup fee + ${this.formatMoney(data.monthlyFee, data.currency)}/mo`
      : `${this.formatMoney(data.monthlyFee, data.currency)}/mo`;
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">⏸️</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">"${data.chatbotName}" has stopped answering customers</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 28px;">Its 30-day trial just ended</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">
          Your website widget, WhatsApp and Instagram (if connected) will keep showing up but stop replying until this is settled — everything else (knowledge base, channels, settings) is saved exactly as you left it.
        </p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 28px;text-align:left;">
          <p style="color:#f59e0b;font-size:13px;font-weight:600;margin:0 0 12px;">⚡ Amount due: ${due}</p>
          <p style="color:#a3a3a3;font-size:13px;line-height:1.8;margin:0;">
            1. Transfer to our UAE bank account — details on the Billing tab<br/>
            2. Submit your transaction reference right there<br/>
            3. We'll confirm and your chatbot goes live again, usually within 24 hours
          </p>
        </div>
        <a href="${billingUrl}"
           style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          Go to Billing →
        </a>
        <p style="color:#525252;font-size:12px;margin:20px 0 0;">
          Questions? Reply to this email or contact billing@logicmate.io
        </p>
      </div>
    `);
    await this.send(user.email, `"${data.chatbotName}" is paused — payment needed to resume`, html, undefined, undefined, this.replyTo.billing);
  }

  // ── Invoice (sent when the admin confirms a payment) ─────────
  // The PDF is attached; it's also downloadable from the bot's Billing tab.
  async sendInvoiceEmail(
    user: { name: string; email: string },
    data: { billingPath: string; serviceName: string; invoiceNumber: string; amount: number; currency: string; filename: string; pdf: Buffer },
  ): Promise<void> {
    const billingUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}${data.billingPath}`;
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">🧾</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Payment received — thank you</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 28px;">Invoice ${data.invoiceNumber}</p>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 24px;">
          Hi ${user.name || 'there'}, we've received your payment of <strong style="color:#e5e5e5;">${this.formatMoney(data.amount, data.currency)}</strong> for ${data.serviceName}. Your invoice is attached as a PDF, and you can download it again any time from the Billing tab.
        </p>
        <a href="${billingUrl}"
           style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          Go to Billing →
        </a>
        <p style="color:#525252;font-size:12px;margin:20px 0 0;">
          Questions about this invoice? Reply to this email or contact billing@logicmate.io
        </p>
      </div>
    `);
    await this.send(
      user.email,
      `Your LogicMate invoice ${data.invoiceNumber}`,
      html,
      undefined,
      [{ filename: data.filename, content: data.pdf.toString('base64') }],
      this.replyTo.billing,
    );
  }

  // ── Account deletion requested (sent immediately, day 0) ───
  async sendAccountDeletionRequestedEmail(
    user: { name: string; email: string },
    data: { scheduledFor: Date },
  ): Promise<void> {
    const settingsUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/settings?tab=security`;
    const deadline = data.scheduledFor.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">⚠️</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Account deletion requested</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 28px;">Hi ${user.name || 'there'}, this confirms what you asked for.</p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 24px;text-align:left;">
          <p style="color:#f59e0b;font-size:14px;font-weight:600;margin:0 0 10px;">Your account and all its data will be permanently deleted on ${deadline}.</p>
          <p style="color:#a3a3a3;font-size:14px;line-height:1.7;margin:0;">
            Nothing happens between now and then — your account works exactly as before. We'll send you one reminder the day before.
            Download a full backup of your data — chatbots, knowledge base, API key labels, subscriptions and billing history — from
            <strong style="color:#e5e5e5;">Settings → Security → Download My Data</strong> any time before then.
            Once the deletion runs, LogicMate cannot recover your data and is not responsible for anything not backed up before this date.
          </p>
        </div>
        <a href="${settingsUrl}"
           style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          Go to Settings →
        </a>
        <p style="color:#525252;font-size:12px;margin:24px 0 0;">
          Changed your mind? You can cancel this request from the same Settings page any time before ${deadline}.
          Questions? Reply to this email or contact privacy@logicmate.io
        </p>
      </div>
    `);
    await this.send(user.email, '⚠️ Account deletion requested — action needed', html, undefined, undefined, this.replyTo.privacy);
  }

  // ── Account deletion reminder (sent once, the day before) ──
  async sendAccountDeletionReminderEmail(
    user: { name: string; email: string },
    data: { scheduledFor: Date },
  ): Promise<void> {
    const settingsUrl = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/settings?tab=security`;
    const deadline = data.scheduledFor.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">⏰</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Last chance — your account is deleted tomorrow</h1>
        <p style="color:#737373;font-size:14px;margin:0 0 28px;">Hi ${user.name || 'there'}, this is the one reminder before it happens.</p>
        <div style="background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:0 0 24px;text-align:left;">
          <p style="color:#ef4444;font-size:14px;font-weight:600;margin:0 0 10px;">Your account and all its data will be permanently deleted on ${deadline} — tomorrow.</p>
          <p style="color:#a3a3a3;font-size:14px;line-height:1.7;margin:0;">
            If you still want this, no action is needed. If you want to keep your account, download your backup now and cancel the request from
            <strong style="color:#e5e5e5;">Settings → Security</strong> before it runs. After tomorrow, LogicMate cannot recover your data.
          </p>
        </div>
        <a href="${settingsUrl}"
           style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:600;font-size:15px;">
          Go to Settings →
        </a>
        <p style="color:#525252;font-size:12px;margin:24px 0 0;">
          Questions? Reply to this email or contact privacy@logicmate.io
        </p>
      </div>
    `);
    await this.send(user.email, '⏰ Last chance — your LogicMate account is deleted tomorrow', html, undefined, undefined, this.replyTo.privacy);
  }

  // ── Account deletion completed ──────────────────────────────
  async sendAccountDeletionCompletedEmail(user: { name: string; email: string }): Promise<void> {
    const html = this.base(`
      <div style="padding:40px 36px;text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;">🗑️</div>
        <h1 style="color:#e5e5e5;font-size:22px;font-weight:700;margin:0 0 8px;">Your account has been deleted</h1>
        <p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">
          Hi ${user.name || 'there'}, as requested, your LogicMate account and all associated data (chatbots, knowledge base, conversations, API keys and subscriptions) have been permanently deleted.
        </p>
        <p style="color:#737373;font-size:13px;line-height:1.7;margin:0;">
          Billing and invoice records are retained in anonymized form only, for our own accounting and legal obligations — they no longer carry your name or contact details.
        </p>
        <p style="color:#525252;font-size:12px;margin:24px 0 0;">
          This is the last email you'll receive from us. If this wasn't you, contact privacy@logicmate.io immediately.
        </p>
      </div>
    `);
    await this.send(user.email, 'Your LogicMate account has been deleted', html, undefined, undefined, this.replyTo.privacy);
  }

  // ── Document Expiry & Renewal Tracker ─────────────────────
  // One digest a day per person. Only titles, holders and dates — never the
  // file or the document number. Every value is customer text: escaped.
  private trackerLineHtml(l: TrackerReminderLine): string {
    const when = new Date(`${l.date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const status = l.kind === 'overdue'
      ? `<span style="color:#ef4444;font-weight:700;">Expired ${Math.abs(l.daysLeft)} day${Math.abs(l.daysLeft) === 1 ? '' : 's'} ago</span>`
      : l.kind === 'cancel_by'
        ? `<span style="color:#f59e0b;font-weight:700;">Last day to cancel: ${l.daysLeft === 0 ? 'today' : `in ${l.daysLeft} day${l.daysLeft === 1 ? '' : 's'}`}</span>`
        : `<span style="color:${l.daysLeft <= 7 ? '#ef4444' : '#f59e0b'};font-weight:700;">${l.daysLeft === 0 ? 'Expires today' : `Expires in ${l.daysLeft} day${l.daysLeft === 1 ? '' : 's'}`}</span>`;
    return `<tr><td style="padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
      <p style="color:#e5e5e5;font-size:14px;font-weight:600;margin:0 0 2px;">${escapeHtml(l.title)}</p>
      <p style="color:#737373;font-size:12px;margin:0;">${l.holderName ? `${escapeHtml(l.holderName)} · ` : ''}${when} · ${status}</p>
    </td></tr>`;
  }

  async sendTrackerReminderEmail(
    to: { name: string; email: string },
    data: { trackerName: string; lines: TrackerReminderLine[]; more: number; link: string | null; forHolder: boolean },
  ): Promise<void> {
    const overdue = data.lines.filter((l) => l.kind === 'overdue').length;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">📅</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">${overdue ? 'Documents need your attention' : 'Documents coming up for renewal'}</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 22px;text-align:center;">${data.forHolder
          ? `You're receiving this because you were added as the person for these documents in a LogicMate tracker ("${escapeHtml(data.trackerName)}").`
          : `From your tracker "${escapeHtml(data.trackerName)}".`}</p>
        <table width="100%" cellpadding="0" cellspacing="0">${data.lines.map((l) => this.trackerLineHtml(l)).join('')}</table>
        ${data.more ? `<p style="color:#737373;font-size:12px;margin:12px 0 0;">…and ${data.more} more.</p>` : ''}
        ${data.link ? `<div style="text-align:center;margin-top:24px;"><a href="${data.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open the tracker →</a></div>`
          : '<p style="color:#525252;font-size:12px;margin:20px 0 0;text-align:center;">Questions about these documents? Ask the person who manages them in your company.</p>'}
      </div>
    `);
    const subject = overdue
      ? `⚠️ ${overdue} document${overdue === 1 ? '' : 's'} expired — ${data.lines.length} need attention`
      : `📅 ${data.lines.length} document${data.lines.length === 1 ? '' : 's'} coming up for renewal`;
    await this.send(to.email, subject, html);
  }

  // A tracker reached 80% of a plan limit (one email per limit value).
  async sendTrackerLimitWarning(
    to: { name: string; email: string },
    d: { trackerName: string; label: string; used: string; max: string; percent: number; next: string; monthly: boolean; link: string },
  ): Promise<void> {
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">📈</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">You've used ${d.percent}% of your ${escapeHtml(d.label)}</h1>
        <p style="color:#a3a3a3;font-size:14px;line-height:1.6;margin:18px 0 0;">Hi ${escapeHtml(to.name || 'there')}, your tracker "${escapeHtml(d.trackerName)}" is at <strong style="color:#e5e5e5;">${escapeHtml(d.used)} of ${escapeHtml(d.max)}</strong>.</p>
        <p style="color:#a3a3a3;font-size:14px;line-height:1.6;margin:12px 0 0;">${d.monthly ? 'This limit resets on the 1st of each month. ' : ''}When it's reached, new documents can't be added — every reminder for the documents you already track keeps going. ${escapeHtml(d.next)}</p>
        <div style="text-align:center;margin-top:26px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open the tracker →</a></div>
      </div>
    `);
    await this.send(to.email, `📈 ${d.percent}% of your ${d.label} limit used — ${d.trackerName}`, html);
  }

  async sendTrackerMonthlyReport(
    to: { name: string; email: string },
    data: { trackerName: string; month: string; tracked: number; needsReview: number; overdue: TrackerReminderLine[]; soon: TrackerReminderLine[]; link: string },
  ): Promise<void> {
    const section = (title: string, lines: TrackerReminderLine[], empty: string) => `
      <p style="color:#a3a3a3;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;margin:20px 0 4px;">${title}</p>
      ${lines.length ? `<table width="100%" cellpadding="0" cellspacing="0">${lines.map((l) => this.trackerLineHtml(l)).join('')}</table>` : `<p style="color:#737373;font-size:13px;margin:0;">${empty}</p>`}`;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;">Monthly document report — ${escapeHtml(data.month)}</h1>
        <p style="color:#737373;font-size:13px;margin:0;">"${escapeHtml(data.trackerName)}": ${data.tracked} document${data.tracked === 1 ? '' : 's'} tracked${data.needsReview ? `, ${data.needsReview} waiting for you to check` : ''}.</p>
        ${section('Expired', data.overdue, 'Nothing has expired.')}
        ${section('Expiring in the next 60 days', data.soon, 'Nothing expires in the next 60 days.')}
        <div style="text-align:center;margin-top:26px;"><a href="${data.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open the tracker →</a></div>
      </div>
    `);
    await this.send(to.email, `📊 Your monthly document report — ${data.month}`, html);
  }


  // ── Invoice & Payment Reminders ───────────────────────────

  // An email a business sends to its own customer, through our sending
  // subdomain (PAYMENT_REMINDERS_FROM). Returns Resend's id (bounce and
  // complaint webhooks are matched on it), or null if it didn't go.
  async sendExternal(o: {
    from: string; to: string; cc?: string; replyTo: string; subject: string; html: string; text: string;
    headers?: Record<string, string>;
  }): Promise<string | null> {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: o.from, to: [o.to], ...(o.cc ? { cc: [o.cc] } : {}), reply_to: o.replyTo,
          subject: o.subject.replace(/[\r\n]+/g, ' ').slice(0, 200), html: o.html, text: o.text, ...(o.headers ? { headers: o.headers } : {}),
        }),
      });
      if (!res.ok) throw new Error(`Resend API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const body: any = await res.json().catch(() => ({}));
      this.logger.log(`[Email] ✓ Customer reminder "${o.subject.slice(0, 60)}"`);
      return String(body?.id || '') || 'sent';
    } catch (e: any) {
      this.logger.error(`[Email] Customer reminder failed: ${e.message}`);
      Sentry.captureException(e, { tags: { area: 'payment_reminder_email' } });
      return null;
    }
  }

  private paymentLineHtml(l: PaymentDigestLine): string {
    const late = l.daysLeft < 0;
    const when = late ? `${-l.daysLeft} day${l.daysLeft === -1 ? '' : 's'} overdue` : l.daysLeft === 0 ? 'due today' : `due in ${l.daysLeft} day${l.daysLeft === 1 ? '' : 's'}`;
    return `<tr>
      <td style="padding:9px 0;border-bottom:1px solid rgba(255,255,255,0.06);color:#e5e5e5;font-size:14px;">
        <span style="font-size:11px;font-weight:700;color:${l.direction === 'pay' ? '#f59e0b' : '#22c55e'};text-transform:uppercase;">${l.direction === 'pay' ? 'To pay' : 'To collect'}</span><br>
        ${escapeHtml(l.partyName || '—')}${l.invoiceNumber ? ` <span style="color:#737373;">· ${escapeHtml(l.invoiceNumber)}</span>` : ''}</td>
      <td style="padding:9px 0;border-bottom:1px solid rgba(255,255,255,0.06);text-align:right;white-space:nowrap;font-size:14px;">
        <span style="color:#e5e5e5;font-weight:600;">${escapeHtml(fmtMoney(l.balance, l.currency))}</span><br>
        <span style="font-size:12px;color:${late ? '#f87171' : '#a3a3a3'};">${escapeHtml(l.dueDate)} · ${when}</span></td>
    </tr>`;
  }

  // The owner's list: invoices due soon and overdue (both directions).
  async sendPaymentOwnerDigest(
    to: { name: string; email: string },
    d: { serviceName: string; lines: PaymentDigestLine[]; more: number; needsReview: number; answers: number; link: string },
  ): Promise<void> {
    const overdue = d.lines.filter((l) => l.daysLeft < 0).length;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">🧾</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">${overdue ? 'Invoices need your attention' : 'Invoices coming due'}</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 22px;text-align:center;">From "${escapeHtml(d.serviceName)}".</p>
        <table width="100%" cellpadding="0" cellspacing="0">${d.lines.map((l) => this.paymentLineHtml(l)).join('')}</table>
        ${d.more ? `<p style="color:#737373;font-size:12px;margin:12px 0 0;">…and ${d.more} more.</p>` : ''}
        ${d.needsReview || d.answers ? `<p style="color:#a3a3a3;font-size:13px;margin:18px 0 0;">${[d.needsReview ? `${d.needsReview} invoice${d.needsReview === 1 ? '' : 's'} waiting for you to check` : '', d.answers ? `${d.answers} customer answer${d.answers === 1 ? '' : 's'} to look at` : ''].filter(Boolean).join(' · ')}.</p>` : ''}
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your invoices →</a></div>
        <p style="color:#525252;font-size:12px;margin:18px 0 0;text-align:center;">Tip: press "Remind" on an invoice to send your customer a ready-made message from your own email or WhatsApp.</p>
      </div>
    `);
    const subject = overdue
      ? `⚠️ ${overdue} invoice${overdue === 1 ? '' : 's'} overdue — ${d.lines.length} need attention`
      : `🧾 ${d.lines.length} invoice${d.lines.length === 1 ? '' : 's'} coming due`;
    await this.send(to.email, subject, html);
  }

  // Weekly summary (every plan) and monthly report (Pro): totals per currency.
  async sendPaymentSummary(
    to: { name: string; email: string },
    d: { kind: 'weekly' | 'monthly'; serviceName: string; period: string; rows: { currency: string; toCollect: number; overdue: number; collected: number; toPay: number }[]; overdueLines: PaymentDigestLine[]; needsReview: number; link: string },
  ): Promise<void> {
    const rows = d.rows.map((r) => `<tr>
      <td style="padding:8px 0;color:#e5e5e5;font-weight:700;">${escapeHtml(r.currency)}</td>
      <td style="padding:8px 0;color:#e5e5e5;text-align:right;">${escapeHtml(fmtMoney(r.toCollect, r.currency))}</td>
      <td style="padding:8px 0;color:${r.overdue ? '#f87171' : '#a3a3a3'};text-align:right;">${escapeHtml(fmtMoney(r.overdue, r.currency))}</td>
      <td style="padding:8px 0;color:#22c55e;text-align:right;">${escapeHtml(fmtMoney(r.collected, r.currency))}</td>
      <td style="padding:8px 0;color:#f59e0b;text-align:right;">${escapeHtml(fmtMoney(r.toPay, r.currency))}</td></tr>`).join('');
    const th = (t: string, right = true) => `<th style="padding:6px 0;color:#737373;font-size:11px;text-transform:uppercase;text-align:${right ? 'right' : 'left'};">${t}</th>`;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;">${d.kind === 'weekly' ? 'Your week in invoices' : 'Monthly invoice report'} — ${escapeHtml(d.period)}</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 18px;">"${escapeHtml(d.serviceName)}"${d.needsReview ? ` · ${d.needsReview} waiting for you to check` : ''}</p>
        ${d.rows.length ? `<table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;"><tr>${th('Currency', false)}${th('To collect')}${th('Overdue')}${th(d.kind === 'weekly' ? 'Collected (7 days)' : 'Collected (month)')}${th('To pay')}</tr>${rows}</table>` : '<p style="color:#a3a3a3;font-size:14px;">No open invoices.</p>'}
        ${d.overdueLines.length ? `<p style="color:#a3a3a3;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;margin:22px 0 4px;">Most overdue</p><table width="100%" cellpadding="0" cellspacing="0">${d.overdueLines.map((l) => this.paymentLineHtml(l)).join('')}</table>` : ''}
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your invoices →</a></div>
      </div>
    `);
    await this.send(to.email, d.kind === 'weekly' ? `📊 Your week in invoices — ${d.period}` : `📊 Monthly invoice report — ${d.period}`, html);
  }

  // A customer answered on their payment page.
  async sendPaymentAnswerAlert(
    to: { name: string; email: string },
    d: { serviceName: string; customerName: string; action: string; promisedDate: string; message: string; invoices: string; link: string },
  ): Promise<void> {
    const head = d.action === 'paid' ? `${d.customerName} says they've paid`
      : d.action === 'promise' ? `${d.customerName} will pay on ${d.promisedDate}` : `${d.customerName} reported a problem`;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">${d.action === 'paid' ? '✅' : d.action === 'promise' ? '📅' : '⚠️'}</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 10px;text-align:center;">${escapeHtml(head)}</h1>
        <p style="color:#a3a3a3;font-size:14px;line-height:1.6;margin:0;">Invoices: ${escapeHtml(d.invoices)}</p>
        ${d.message ? `<p style="color:#e5e5e5;font-size:14px;line-height:1.6;margin:12px 0 0;padding:12px;border-left:3px solid #7c3aed;background:rgba(124,58,237,0.08);">${escapeHtml(d.message)}</p>` : ''}
        <p style="color:#a3a3a3;font-size:13px;line-height:1.6;margin:14px 0 0;">${d.action === 'paid'
          ? 'Automatic reminders for these invoices are paused. Check your bank, then confirm the payment (or reject it to restart reminders).'
          : d.action === 'promise' ? 'Automatic reminders wait until that date and start again if it isn\'t paid.'
          : 'Automatic reminders for these invoices are paused until you clear the answer.'}</p>
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your invoices →</a></div>
      </div>
    `);
    await this.send(to.email, `${d.action === 'problem' ? '⚠️' : '💬'} ${head} — ${d.serviceName}`, html);
  }


  // ── Appointment Reminders & Waitlist (owner emails) ─────────────────────
  async sendApptMorning(
    to: { name: string; email: string },
    d: { serviceName: string; day: string; rows: { time: string; client: string; service: string; status: string }[]; unconfirmed: number; link: string },
  ): Promise<void> {
    const color: Record<string, string> = { Confirmed: '#22c55e', 'Not confirmed': '#f59e0b', Cancelled: '#f87171', 'Wants to reschedule': '#f87171' };
    const rows = d.rows.map((r) => `<tr>
      <td style="padding:8px 0;color:#e5e5e5;font-size:14px;font-weight:700;width:70px;">${escapeHtml(r.time)}</td>
      <td style="padding:8px 0;color:#e5e5e5;font-size:14px;">${escapeHtml(r.client)}${r.service ? ` <span style="color:#737373;">· ${escapeHtml(r.service)}</span>` : ''}</td>
      <td style="padding:8px 0;font-size:12px;font-weight:700;text-align:right;color:${color[r.status] || '#a3a3a3'};">${escapeHtml(r.status)}</td></tr>`).join('');
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">☀️</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;text-align:center;">Today's appointments — ${escapeHtml(d.day)}</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 20px;text-align:center;">${d.rows.length} appointment${d.rows.length === 1 ? '' : 's'}${d.unconfirmed ? ` · ${d.unconfirmed} not confirmed yet` : ''} · "${escapeHtml(d.serviceName)}"</p>
        <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your appointments →</a></div>
        ${d.unconfirmed ? '<p style="color:#525252;font-size:12px;margin:18px 0 0;text-align:center;">Tip: press "Remind" on an appointment to send a ready-made WhatsApp from your own phone.</p>' : ''}
      </div>
    `);
    await this.send(to.email, `☀️ ${d.rows.length} appointment${d.rows.length === 1 ? '' : 's'} today${d.unconfirmed ? ` — ${d.unconfirmed} not confirmed` : ''}`, html);
  }

  async sendApptAlert(
    to: { name: string; email: string },
    d: { serviceName: string; head: string; icon: string; lines: string[]; message?: string; link: string },
  ): Promise<void> {
    const html = this.base(`
      <div style="padding:36px 32px;">
        <div style="font-size:40px;margin-bottom:10px;text-align:center;">${d.icon}</div>
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 10px;text-align:center;">${escapeHtml(d.head)}</h1>
        ${d.lines.map((l) => `<p style="color:#a3a3a3;font-size:14px;line-height:1.6;margin:0 0 4px;text-align:center;">${escapeHtml(l)}</p>`).join('')}
        ${d.message ? `<p style="color:#e5e5e5;font-size:14px;line-height:1.6;margin:12px 0 0;padding:12px;border-left:3px solid #7c3aed;background:rgba(124,58,237,0.08);">${escapeHtml(d.message)}</p>` : ''}
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your appointments →</a></div>
      </div>
    `);
    await this.send(to.email, `${d.icon} ${d.head} — ${d.serviceName}`, html);
  }

  async sendApptMonthly(
    to: { name: string; email: string },
    d: { serviceName: string; period: string; total: number; attended: number; noShows: number; cancelled: number; fromWaitlist: number; rate: string; repeat: string[]; link: string },
  ): Promise<void> {
    const cell = (label: string, v: string | number) => `<td style="padding:10px;text-align:center;"><div style="color:#e5e5e5;font-size:22px;font-weight:700;">${escapeHtml(String(v))}</div><div style="color:#737373;font-size:11px;text-transform:uppercase;">${label}</div></td>`;
    const html = this.base(`
      <div style="padding:36px 32px;">
        <h1 style="color:#e5e5e5;font-size:20px;font-weight:700;margin:0 0 6px;">Monthly appointments report — ${escapeHtml(d.period)}</h1>
        <p style="color:#737373;font-size:13px;margin:0 0 18px;">"${escapeHtml(d.serviceName)}"</p>
        <table width="100%" cellpadding="0" cellspacing="0"><tr>${cell('Appointments', d.total)}${cell('Attended', d.attended)}${cell('No-shows', d.noShows)}</tr>
        <tr>${cell('No-show rate', d.rate)}${cell('Cancelled', d.cancelled)}${cell('Filled from waitlist', d.fromWaitlist)}</tr></table>
        ${d.repeat.length ? `<p style="color:#a3a3a3;font-size:13px;margin:18px 0 0;">Clients who missed 2 or more appointments: ${escapeHtml(d.repeat.join(', '))}</p>` : ''}
        <div style="text-align:center;margin-top:24px;"><a href="${d.link}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:white;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:600;font-size:14px;">Open your appointments →</a></div>
      </div>
    `);
    await this.send(to.email, `📊 Monthly appointments report — ${d.period}`, html);
  }

}
