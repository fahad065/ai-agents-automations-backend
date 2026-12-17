import {
  Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PipelineSecretGuard, secretMatches } from '../auth/guards/pipeline-secret.guard';
import { Public } from '../auth/decorators/public.decorator';
import { PipelineServicesService } from './pipeline-services.service';
import { ModuleRef } from '@nestjs/core';
import { DocumentTrackerReminders } from '../document-tracker/document-tracker.reminders';
import { PaymentRemindersCron } from '../payment-reminders/payment-reminders.cron';
import { AppointmentRemindersCron } from '../appointment-reminders/appointment-reminders.cron';
import { CalendarSyncService } from '../appointment-reminders/calendar-sync.service';
import { SubscriptionRenewalCron } from '../billing/subscription-renewal.cron';

// Agents/automations a customer owns (userservices, type agent|automation).
// Chatbots keep their own /chatbots routes, except the admin subscription
// actions (extend-trial / free-forever / cancel), which work on any type.
@Controller('userservices')
@UseGuards(JwtAuthGuard)
export class PipelineServicesController {
  constructor(private readonly service: PipelineServicesService, private readonly moduleRef: ModuleRef) {}

  @Post('subscribe')
  subscribe(@Req() req: any, @Body() body: any) {
    return this.service.subscribe(req.user._id.toString(), body);
  }

  @Get('my')
  my(@Req() req: any, @Query('moduleType') moduleType?: string, @Query('status') status?: string,
    @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.service.findByUser(req.user._id.toString(), {
      moduleType, status, page: page ? parseInt(page) : 1, limit: limit ? parseInt(limit) : 20,
    });
  }

  @Get('billing-summary')
  billingSummary(@Req() req: any) {
    return this.service.getBillingSummary(req.user._id.toString());
  }

  // Admin: everyone's services. A customer gets their own.
  @Get()
  findAll(@Req() req: any, @Query('userId') userId?: string, @Query('moduleType') moduleType?: string,
    @Query('status') status?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    const opts = { moduleType, status, page: page ? parseInt(page) : 1 };
    if (req.user.role !== 'admin') {
      return this.service.findByUser(req.user._id.toString(), { ...opts, limit: limit ? parseInt(limit) : 20 });
    }
    return this.service.findAll({ ...opts, userId, limit: limit ? parseInt(limit) : 10 });
  }

  @Patch(':id/record-run')
  @Public()
  @UseGuards(PipelineSecretGuard)
  recordRun(@Param('id') id: string, @Body() body: { cost: number }) {
    return this.service.recordRun(id, body.cost || 0);
  }

  // Manual "run everything that's due now" (the backend's own every-minute
  // cron already does this). Needs an admin login AND the CRON_SECRET; with
  // no CRON_SECRET set it is switched off.
  @Post('cron/trigger')
  async cronTrigger(@Req() req: any, @Body() body: { secret: string; job?: string }) {
    this.service.assertAdmin(req.user?.role);
    if (!secretMatches(body?.secret, process.env.CRON_SECRET)) throw new UnauthorizedException('Invalid cron secret');
    // Document tracker: send any reminders that are due now.
    if ((body as any)?.job === 'tracker-reminders') {
      return this.moduleRef.get(DocumentTrackerReminders, { strict: false }).runDue();
    }
    // Invoice & Payment Reminders: owner lists, summaries and customer emails due now.
    if ((body as any)?.job === 'payment-reminders') {
      return this.moduleRef.get(PaymentRemindersCron, { strict: false }).runDue();
    }
    // Appointment Reminders & Waitlist: calendar sync, then reminders/offers/morning emails due now.
    if ((body as any)?.job === 'appointment-reminders') {
      const calendars = await this.moduleRef.get(CalendarSyncService, { strict: false }).syncAll();
      return { ...calendars, ...(await this.moduleRef.get(AppointmentRemindersCron, { strict: false }).runDue()) };
    }
    // Paid months: renewal reminders + lapse to Payment due.
    if ((body as any)?.job === 'renewals') {
      return this.moduleRef.get(SubscriptionRenewalCron, { strict: false }).run();
    }
    return this.service.runScheduledServices();
  }

  // Billing — same flow as a chatbot's Billing tab.
  @Get(':id/billing')
  billing(@Req() req: any, @Param('id') id: string) {
    return this.service.getBilling(id, req.user._id.toString(), req.user.role === 'admin');
  }

  @Patch(':id/pricing')
  pricing(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    this.service.assertAdmin(req.user.role);
    return this.service.updatePricing(id, body);
  }

  @Post(':id/notify-payment')
  notifyPayment(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.service.notifyPayment(id, req.user._id.toString(), body);
  }

  @Post(':id/confirm-payment')
  confirmPayment(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    this.service.assertAdmin(req.user.role);
    return this.service.confirmPayment(id, body);
  }

  @Get(':id')
  findOne(@Req() req: any, @Param('id') id: string) {
    return this.service.findOne(id, req.user._id.toString(), req.user.role === 'admin');
  }

  @Patch(':id')
  update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.service.update(id, req.user._id.toString(), body);
  }

  @Patch(':id/toggle')
  toggle(@Req() req: any, @Param('id') id: string) {
    return this.service.toggle(id, req.user._id.toString());
  }

  @Delete(':id')
  remove(@Req() req: any, @Param('id') id: string) {
    return this.service.softDelete(id, req.user._id.toString());
  }

  @Patch(':id/extend-trial')
  extendTrial(@Req() req: any, @Param('id') id: string, @Body() body: { days: number }) {
    this.service.assertAdmin(req.user.role);
    return this.service.extendTrial(id, body.days);
  }

  @Patch(':id/free-forever')
  freeForever(@Req() req: any, @Param('id') id: string) {
    this.service.assertAdmin(req.user.role);
    return this.service.grantFreeForever(id);
  }

  @Patch(':id/cancel')
  cancel(@Req() req: any, @Param('id') id: string) {
    this.service.assertAdmin(req.user.role);
    return this.service.cancelAsAdmin(id, req.user._id.toString());
  }

  @Post(':id/run')
  run(@Req() req: any, @Param('id') id: string) {
    return this.service.runPipeline(id, req.user._id.toString());
  }

  @Get(':id/run-status')
  runStatus(@Req() req: any, @Param('id') id: string) {
    return this.service.getLatestRunStatus(id, req.user._id.toString());
  }

  @Patch(':id/schedule')
  schedule(@Req() req: any, @Param('id') id: string, @Body() body: { scheduleFrequency: string; scheduleTime: string; scheduleDays?: string[] }) {
    return this.service.update(id, req.user._id.toString(), body);
  }

  @Patch(':id/prompt')
  prompt(@Req() req: any, @Param('id') id: string, @Body() body: { customPrompt?: string; useCustomPrompt: boolean; niche?: string }) {
    return this.service.update(id, req.user._id.toString(), body);
  }
}
