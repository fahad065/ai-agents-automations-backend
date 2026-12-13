import {
  Body, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHmac, timingSafeEqual } from 'crypto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PipelineSecretGuard } from '../auth/guards/pipeline-secret.guard';
import { Public } from '../auth/decorators/public.decorator';
import { Caller, PaymentRemindersService } from './payment-reminders.service';
import { PaymentRemindersCron } from './payment-reminders.cron';

const who = (req: any): Caller => ({ userId: String(req.user._id), isAdmin: req.user.role === 'admin' });

// Invoice & Payment Reminders Assistant. Every route is scoped to one
// service (a userservices row) owned by the caller — another customer gets 404.
@Controller('payment-reminders')
@UseGuards(JwtAuthGuard)
export class PaymentRemindersController {
  constructor(private readonly svc: PaymentRemindersService, private readonly cron: PaymentRemindersCron) {}

  // Python job service only: a fresh 5-minute link to the invoice being read.
  @Get('internal/runs/:runId/file')
  @Public()
  @UseGuards(PipelineSecretGuard)
  fileForRun(@Param('runId') runId: string) {
    return this.svc.fileForRun(runId);
  }

  @Get(':sid/summary')
  summary(@Req() req: any, @Param('sid') sid: string) { return this.svc.summary(sid, who(req)); }

  @Get(':sid/invoices')
  list(@Req() req: any, @Param('sid') sid: string, @Query() q: any) { return this.svc.list(sid, who(req), q || {}); }

  @Get(':sid/export.csv')
  async export(@Req() req: any, @Res() res: any, @Param('sid') sid: string) {
    const { filename, csv } = await this.svc.exportCsv(sid, who(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  @Post(':sid/invoices')
  @Throttle({ default: { limit: 300, ttl: 60000 } })
  add(@Req() req: any, @Param('sid') sid: string, @Body() body: any) {
    return body?.key ? this.svc.addFromUpload(sid, who(req), body) : this.svc.addManual(sid, who(req), body);
  }

  @Post(':sid/invoices/import')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  importRows(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.importRows(sid, who(req), body); }

  @Post(':sid/invoices/mark-paid')
  markPaidMany(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.markPaidMany(sid, who(req), body); }

  @Get(':sid/reads/:runId')
  readResult(@Req() req: any, @Param('sid') sid: string, @Param('runId') runId: string) { return this.svc.readResult(sid, runId, who(req)); }

  @Get(':sid/invoices/:id')
  one(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.getOne(sid, id, who(req)); }

  @Patch(':sid/invoices/:id')
  update(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.update(sid, id, who(req), body); }

  @Post(':sid/invoices/:id/confirm')
  confirm(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.confirm(sid, id, who(req)); }

  @Post(':sid/invoices/:id/paid')
  paid(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.markPaid(sid, id, who(req), body); }

  @Post(':sid/invoices/:id/write-off')
  writeOff(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.writeOff(sid, id, who(req), body); }

  @Post(':sid/invoices/:id/reopen')
  reopen(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.reopen(sid, id, who(req)); }

  // {accept:true} confirms a customer's "I've paid"; otherwise clears their answer.
  @Post(':sid/invoices/:id/answer')
  answer(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.resolveAnswer(sid, id, who(req), body); }

  @Post(':sid/invoices/:id/pause')
  pause(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.setCustomerPaused(sid, id, who(req), true); }

  @Post(':sid/invoices/:id/resume')
  resume(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.setCustomerPaused(sid, id, who(req), false); }

  @Post(':sid/invoices/:id/read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  reread(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.reread(sid, id, who(req)); }

  @Get(':sid/invoices/:id/file')
  file(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.fileUrl(sid, id, who(req)); }

  @Delete(':sid/invoices/:id')
  remove(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.remove(sid, id, who(req)); }

  // ── Customers ──
  @Get(':sid/customers')
  customers(@Req() req: any, @Param('sid') sid: string, @Query() q: any) { return this.svc.listCustomers(sid, who(req), q || {}); }

  @Post(':sid/customers')
  createCustomer(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.createCustomer(sid, who(req), body); }

  @Patch(':sid/customers/:cid')
  updateCustomer(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string, @Body() body: any) { return this.svc.updateCustomer(sid, cid, who(req), body); }

  @Delete(':sid/customers/:cid')
  deleteCustomer(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string) { return this.svc.deleteCustomer(sid, cid, who(req)); }

  @Post(':sid/customers/:cid/send-now')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  sendNow(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string) { return this.cron.sendNow(sid, cid, who(req)); }

  // ── Settings ──
  @Patch(':sid/settings')
  settings(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateSettings(sid, who(req), body); }

  @Patch(':sid/business')
  business(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateBusiness(sid, who(req), body); }

  @Post(':sid/business/logo')
  logo(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.setLogo(sid, who(req), body); }

  @Get(':sid/wording')
  wording(@Req() req: any, @Param('sid') sid: string) { return this.svc.wording(sid, who(req)); }

  @Patch(':sid/wording')
  updateWording(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateWording(sid, who(req), body); }

  @Patch(':sid/limits')
  limits(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.setCustomLimits(sid, who(req), body); }
}

// The customer's payment page (no login; a long private link per customer)
// and the Resend webhook. Rate-limited per IP.
@Controller()
export class PaymentPublicController {
  constructor(private readonly svc: PaymentRemindersService) {}

  @Get('pay/:token')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  page(@Param('token') token: string) { return this.svc.publicPage(token); }

  @Post('pay/:token/answer')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  answer(@Param('token') token: string, @Body() body: any) { return this.svc.publicAnswer(token, body); }

  // Link in the email (via the page) and one-click List-Unsubscribe (POST).
  @Post('pay/:token/unsubscribe')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  unsubscribe(@Param('token') token: string) { return this.svc.publicUnsubscribe(token); }

  // Resend → bounces and spam complaints (Svix-signed with RESEND_WEBHOOK_SECRET).
  @Post('webhooks/resend')
  @Public()
  @HttpCode(200)
  async resend(
    @Req() req: any, @Body() body: any,
    @Headers('svix-id') id: string, @Headers('svix-timestamp') ts: string, @Headers('svix-signature') sig: string,
  ) {
    if (!verifySvix(process.env.RESEND_WEBHOOK_SECRET || '', id, ts, sig, req.rawBody)) throw new ForbiddenException('Bad signature');
    const type = String(body?.type || '');
    if (type === 'email.bounced' || type === 'email.complained') {
      await this.svc.onEmailEvent(type, String(body?.data?.email_id || ''), body?.data?.bounce?.message || body?.data?.bounce?.type);
    }
    return { ok: true };
  }
}

// Svix webhook signature (what Resend uses): HMAC-SHA256 of
// "<id>.<timestamp>.<raw body>" with the base64 secret after "whsec_";
// the header holds one or more "v1,<base64 signature>". Rejects anything
// older or newer than 5 minutes. Unset secret → every call refused.
export function verifySvix(secret: string, id: string, ts: string, header: string, raw: Buffer | undefined, now = Date.now()): boolean {
  if (!secret || !id || !ts || !header || !raw) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > 300) return false;
  let key: Buffer;
  try { key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64'); } catch { return false; }
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${raw.toString('utf8')}`).digest();
  return header.split(' ').some((part) => {
    const [ver, s] = part.split(',');
    if (ver !== 'v1' || !s) return false;
    const got = Buffer.from(s, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
