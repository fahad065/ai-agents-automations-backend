import { ModuleRef } from '@nestjs/core';
import { DocumentTrackerService } from '../document-tracker/document-tracker.service';
import { PaymentRemindersService } from '../payment-reminders/payment-reminders.service';
import { INVOICE_READ_RUN_PREFIX } from '../payment-reminders/payment-rules';
import {
    Controller, Get, Post, Patch, Delete,
    Param, Query, Body, Req, UseGuards,
  } from '@nestjs/common';
import { PipelineRunsService } from './pipeline-runs.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { EmailService } from '../email/email.service';
import { InjectModel } from '@nestjs/mongoose';
import { User } from '../users/schemas/user.schema';
import { Model } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/schemas/notification.schema';
import { PipelineSecretGuard } from '../auth/guards/pipeline-secret.guard';
import { Public } from '../auth/decorators/public.decorator';

  @Controller('pipeline-runs')
  @UseGuards(JwtAuthGuard)
  export class PipelineRunsController {
    constructor(
      private readonly service: PipelineRunsService,
      private readonly emailService: EmailService,
      @InjectModel('User') private userModel: Model<any>,
      private readonly notificationsService: NotificationsService,
      private readonly moduleRef: ModuleRef,
    ) {}

    private tracker(): DocumentTrackerService {
      return this.moduleRef.get(DocumentTrackerService, { strict: false });
    }

    private payments(): PaymentRemindersService {
      return this.moduleRef.get(PaymentRemindersService, { strict: false });
    }
  
    // Get active run for current user — used to restore UI after page refresh
    @Get('active')
    getActive(@Req() req: any) {
      return this.service.getActiveRun(req.user._id.toString());
    }
  
    // Get recent runs for current user
    @Get('recent')
    getRecent(@Req() req: any, @Query('limit') limit?: string) {
      return this.service.getRecent(
        req.user._id.toString(),
        limit ? parseInt(limit) : 5
      );
    }
  
    // Get stats
    @Get('stats')
    getStats(@Req() req: any) {
      const isAdmin = req.user.role === 'admin';
      return this.service.getStats(
        isAdmin ? undefined : req.user._id.toString()
      );
    }
  
    // List all runs (admin sees all, user sees own)
    @Get()
    findAll(
      @Req() req: any,
      @Query('moduleType') moduleType?: string,
      @Query('status') status?: string,
      @Query('page') page?: string,
      @Query('limit') limit?: string,
      @Query('userserviceId') userserviceId?: string,
    ) {
      const isAdmin = req.user.role === 'admin';
      // A customer only ever sees their own runs (userId filter), even when
      // asking for one service's runs.
      return this.service.findAll({
        userId: isAdmin ? undefined : req.user._id.toString(),
        userserviceId,
        moduleType,
        status,
        page: page ? parseInt(page) : 1,
        limit: limit ? parseInt(limit) : 10,
      });
    }

    @Get('my')
    async getMyRuns(
      @Req() req: any,
      @Query('page') page = '1',
      @Query('limit') limit = '20',
      @Query('status') status?: string,
    ) {
      return this.service.findAll({
        userId: req.user._id.toString(),
        page: parseInt(page),
        limit: parseInt(limit),
        status,
      });
    }
  
    // Get single run with full logs
    @Get(':runId')
    findOne(@Param('runId') runId: string, @Req() req: any) {
      const isAdmin = req.user.role === 'admin';
      return this.service.findOne(
        runId,
        isAdmin ? undefined : req.user._id.toString()
      );
    }
  
    // Progress from the Python job service (x-pipeline-secret). Completion
    // and failure also notify the owner (email + dashboard notification).
    @Patch(':runId/status')
    @Public()
    @UseGuards(PipelineSecretGuard)
    async updateStatus(
      @Param('runId') runId: string,
      @Body() body: {
        status: string;
        currentStep?: number;
        stepLabel?: string;
        errorMessage?: string;
        resultUrl?: string;
        title?: string;
        totalCost?: number;
        result?: Record<string, any>;
      }
    ) {
      // File reads (tracker documents, invoices) hand their result to their
      // service and are quiet: a folder of 100 files must not send 100 emails.
      const isInvoice = String(runId).startsWith(INVOICE_READ_RUN_PREFIX);
      const quiet = String(runId).startsWith('docread_') || isInvoice;
      if (body.status === 'completed' || body.status === 'complete') {
        await this.service.complete(runId, {
          resultUrl: typeof body.resultUrl === 'string' && /^https:\/\//.test(body.resultUrl) ? body.resultUrl.slice(0, 1000) : undefined,
          title: typeof body.title === 'string' ? body.title.slice(0, 200) : undefined,
          totalCost: Math.max(0, Number(body.totalCost) || 0),
        });
        if (isInvoice) await this.payments().applyExtraction(runId, body.result);
        else if (quiet) await this.tracker().applyExtraction(runId, body.result);
        else setImmediate(() => this.notifyRunFinished(runId, true));
        return { ok: true };
      }
      if (body.status === 'failed') {
        const msg = String(body.errorMessage || 'Unknown error').slice(0, 500);
        await this.service.fail(runId, msg);
        if (isInvoice) await this.payments().failExtraction(runId, msg);
        else if (quiet) await this.tracker().failExtraction(runId, msg);
        else setImmediate(() => this.notifyRunFinished(runId, false, msg));
        return { ok: true };
      }
      if (body.currentStep !== undefined) {
        return this.service.updateStep(runId, body.currentStep, 'running', body.stepLabel);
      }
      return this.service.updateStatus(runId, body.status as any);
    }

    @Patch(':runId/log')
    @Public()
    @UseGuards(PipelineSecretGuard)  // ← add this line
    appendLog(
      @Param('runId') runId: string,
      @Body() body: { message: string },
    ) {
      return this.service.appendLog(runId, body.message || '');
    }
  
    // Soft delete
    @Delete(':runId')
    softDelete(@Param('runId') runId: string, @Req() req: any) {
      return this.service.softDelete(runId, req.user._id.toString());
    }

    // Email + dashboard notification to the service's owner.
    private async notifyRunFinished(runId: string, ok: boolean, error?: string) {
      try {
        const run: any = await this.service.findByRunId(runId);
        if (!run) return;
        const user: any = await this.userModel.findById(run.userId).lean();
        if (!user) return;
        let serviceName = run.moduleType || 'Your service';
        if (run.agentId) {
          const us: any = await this.userModel.db.model('UserService').findById(run.agentId).select('name').lean();
          if (us?.name) serviceName = us.name;
        }
        if (ok) {
          await this.emailService.sendPipelineCompleteEmail(
            { name: user.name, email: user.email },
            { title: run.title || serviceName, resultUrl: run.resultUrl, moduleName: serviceName, cost: run.totalCost },
          );
          await this.notificationsService.create({
            userId: String(run.userId),
            type: NotificationType.PIPELINE_COMPLETE,
            title: `${serviceName} finished`,
            message: run.title ? `"${run.title}" is done` : 'The run finished successfully',
            actionUrl: run.resultUrl || (run.agentId ? `/dashboard/modules/${run.agentId}?tab=runs` : '/dashboard/modules'),
          });
        } else {
          await this.emailService.sendPipelineFailedEmail(
            { name: user.name, email: user.email },
            { moduleName: serviceName, errorMessage: error || 'Unknown error' },
          );
          await this.notificationsService.create({
            userId: String(run.userId),
            type: NotificationType.PIPELINE_FAILED,
            title: `${serviceName} failed`,
            message: (error || 'Unknown error').slice(0, 140),
            actionUrl: run.agentId ? `/dashboard/modules/${run.agentId}?tab=runs` : '/dashboard/modules',
          });
        }
      } catch (e: any) {
        console.error(`[pipeline-runs] notify ${runId}: ${e?.message}`);
      }
    }
  }
