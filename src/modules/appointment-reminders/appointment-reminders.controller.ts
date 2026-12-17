import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { AppointmentRemindersService, Caller } from './appointment-reminders.service';
import { CalendarSyncService } from './calendar-sync.service';

const who = (req: any): Caller => ({ userId: String(req.user._id), isAdmin: req.user.role === 'admin' });

// Appointment Reminders & Waitlist Automation. Every route is scoped to one
// service owned by the caller — another customer gets 404.
@Controller('appointment-reminders')
@UseGuards(JwtAuthGuard)
export class AppointmentRemindersController {
  constructor(private readonly svc: AppointmentRemindersService, private readonly cal: CalendarSyncService) {}

  // Google / Microsoft send the browser back here after sign-in (no JWT: the signed state carries who it is).
  @Get('oauth/:kind/callback')
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async oauthCallback(@Param('kind') kind: string, @Query() q: any, @Res() res: any) {
    if (kind !== 'google' && kind !== 'outlook') return res.redirect(302, '/');
    res.redirect(302, await this.cal.oauthCallback(kind, String(q.code || ''), String(q.state || ''), q.error ? String(q.error) : undefined));
  }

  @Get(':sid/summary') summary(@Req() req: any, @Param('sid') sid: string) { return this.svc.summary(sid, who(req)); }
  @Get(':sid/appointments') list(@Req() req: any, @Param('sid') sid: string, @Query() q: any) { return this.svc.list(sid, who(req), q || {}); }
  @Post(':sid/appointments') @Throttle({ default: { limit: 120, ttl: 60000 } })
  add(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.addManual(sid, who(req), body); }
  @Post(':sid/appointments/import') @Throttle({ default: { limit: 10, ttl: 60000 } })
  importRows(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.importRows(sid, who(req), body); }
  @Patch(':sid/appointments/:id') update(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.update(sid, id, who(req), body); }
  @Post(':sid/appointments/:id/status') setStatus(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) { return this.svc.setStatus(sid, id, who(req), String(body?.status || '')); }
  @Post(':sid/appointments/:id/remind') @Throttle({ default: { limit: 20, ttl: 60000 } })
  remind(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.remindNow(sid, id, who(req)); }
  @Delete(':sid/appointments/:id') remove(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) { return this.svc.remove(sid, id, who(req)); }

  @Get(':sid/export.csv')
  async export(@Req() req: any, @Res() res: any, @Param('sid') sid: string) {
    const { filename, csv } = await this.svc.exportCsv(sid, who(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }
  @Get(':sid/stats') stats(@Req() req: any, @Param('sid') sid: string) { return this.svc.stats(sid, who(req)); }

  @Get(':sid/clients') clients(@Req() req: any, @Param('sid') sid: string, @Query() q: any) { return this.svc.clients(sid, who(req), q || {}); }
  @Post(':sid/clients') createClient(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.createClient(sid, who(req), body); }
  @Patch(':sid/clients/:cid') updateClient(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string, @Body() body: any) { return this.svc.updateClient(sid, cid, who(req), body); }
  @Delete(':sid/clients/:cid') removeClient(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string) { return this.svc.removeClient(sid, cid, who(req)); }

  @Get(':sid/waitlist') waitlist(@Req() req: any, @Param('sid') sid: string, @Query() q: any) { return this.svc.waitlist(sid, who(req), q || {}); }
  @Post(':sid/waitlist') addWaiting(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.addWaiting(sid, who(req), body); }
  @Patch(':sid/waitlist/:wid') updateWaiting(@Req() req: any, @Param('sid') sid: string, @Param('wid') wid: string, @Body() body: any) { return this.svc.updateWaiting(sid, wid, who(req), body); }
  @Delete(':sid/waitlist/:wid') removeWaiting(@Req() req: any, @Param('sid') sid: string, @Param('wid') wid: string) { return this.svc.removeWaiting(sid, wid, who(req)); }

  @Patch(':sid/settings') settings(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateSettings(sid, who(req), body); }
  @Patch(':sid/business') business(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateBusiness(sid, who(req), body); }
  @Get(':sid/wording') wording(@Req() req: any, @Param('sid') sid: string) { return this.svc.getWording(sid, who(req)); }
  @Patch(':sid/wording') updateWording(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateWording(sid, who(req), body); }
  @Patch(':sid/whatsapp') whatsapp(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.updateWhatsApp(sid, who(req), body); }
  @Post(':sid/whatsapp/test') @Throttle({ default: { limit: 5, ttl: 60000 } })
  testWhatsapp(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.testWhatsApp(sid, who(req), body); }
  @Patch(':sid/limits') limits(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.svc.setCustomLimits(sid, who(req), body); }

  @Post(':sid/calendars/ics') @Throttle({ default: { limit: 10, ttl: 60000 } })
  addIcs(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.cal.addIcs(sid, who(req), body); }
  @Post(':sid/calendars/calendly') @Throttle({ default: { limit: 10, ttl: 60000 } })
  addCalendly(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.cal.addCalendly(sid, who(req), body); }
  @Post(':sid/calendars/connect/:kind')
  connect(@Req() req: any, @Param('sid') sid: string, @Param('kind') kind: string) {
    return this.cal.oauthStart(sid, who(req), kind === 'outlook' ? 'outlook' : 'google');
  }
  @Get(':sid/calendars/remote') remote(@Req() req: any, @Param('sid') sid: string) { return this.cal.remoteCalendars(sid, who(req)); }
  @Post(':sid/calendars/remote') addRemote(@Req() req: any, @Param('sid') sid: string, @Body() body: any) { return this.cal.addRemote(sid, who(req), body); }
  @Post(':sid/calendars/sync') @Throttle({ default: { limit: 5, ttl: 60000 } })
  sync(@Req() req: any, @Param('sid') sid: string) { return this.cal.syncNow(sid, who(req)); }
  @Delete(':sid/calendars/:cid') removeCalendar(@Req() req: any, @Param('sid') sid: string, @Param('cid') cid: string) { return this.cal.removeCalendar(sid, cid, who(req)); }
}

// The client's private pages (no login): their appointment, and waitlist offers.
@Controller('appt')
export class AppointmentPublicController {
  constructor(private readonly svc: AppointmentRemindersService) {}

  @Get('offer/:token') @Public() @Throttle({ default: { limit: 30, ttl: 60000 } })
  offer(@Param('token') token: string) { return this.svc.offerPage(token); }

  @Post('offer/:token/take') @Public() @Throttle({ default: { limit: 10, ttl: 60000 } })
  take(@Param('token') token: string) { return this.svc.takeOffer(token); }

  @Post('offer/:token/leave') @Public() @Throttle({ default: { limit: 10, ttl: 60000 } })
  leave(@Param('token') token: string) { return this.svc.leaveWaitlist(token); }

  @Get(':token') @Public() @Throttle({ default: { limit: 30, ttl: 60000 } })
  page(@Param('token') token: string) { return this.svc.publicPage(token); }

  @Post(':token/answer') @Public() @Throttle({ default: { limit: 10, ttl: 60000 } })
  answer(@Param('token') token: string, @Body() body: any) { return this.svc.publicAnswer(token, body); }

  // Also the one-click List-Unsubscribe target.
  @Post(':token/unsubscribe') @Public() @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60000 } })
  unsubscribe(@Param('token') token: string) { return this.svc.publicUnsubscribe(token); }
}
