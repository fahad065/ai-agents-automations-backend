import {
  Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PipelineSecretGuard } from '../auth/guards/pipeline-secret.guard';
import { Public } from '../auth/decorators/public.decorator';
import { Caller, DocumentTrackerService } from './document-tracker.service';

const who = (req: any): Caller => ({ userId: String(req.user._id), isAdmin: req.user.role === 'admin' });

// Document Expiry & Renewal Tracker. Every route is scoped to one tracker
// (a userservices row) owned by the caller — another customer gets 404.
@Controller('document-tracker')
@UseGuards(JwtAuthGuard)
export class DocumentTrackerController {
  constructor(private readonly tracker: DocumentTrackerService) {}

  // Python job service only: a fresh 5-minute link to the file being read.
  @Get('internal/runs/:runId/file')
  @Public()
  @UseGuards(PipelineSecretGuard)
  fileForRun(@Param('runId') runId: string) {
    return this.tracker.fileForRun(runId);
  }

  @Get(':sid/summary')
  summary(@Req() req: any, @Param('sid') sid: string) {
    return this.tracker.summary(sid, who(req));
  }

  @Get(':sid/items')
  list(@Req() req: any, @Param('sid') sid: string, @Query() q: any) {
    return this.tracker.list(sid, who(req), q || {});
  }

  @Get(':sid/export.csv')
  async export(@Req() req: any, @Res() res: any, @Param('sid') sid: string) {
    const { filename, csv } = await this.tracker.exportCsv(sid, who(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  @Post(':sid/items')
  @Throttle({ default: { limit: 300, ttl: 60000 } })
  add(@Req() req: any, @Param('sid') sid: string, @Body() body: any) {
    return body?.key ? this.tracker.addFromUpload(sid, who(req), body) : this.tracker.addManual(sid, who(req), body);
  }

  @Post(':sid/items/import')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  importRows(@Req() req: any, @Param('sid') sid: string, @Body() body: any) {
    return this.tracker.importRows(sid, who(req), body);
  }

  // What the AI read from one file (File reading tab).
  @Get(':sid/reads/:runId')
  readResult(@Req() req: any, @Param('sid') sid: string, @Param('runId') runId: string) {
    return this.tracker.readResult(sid, runId, who(req));
  }

  @Get(':sid/items/:id')
  one(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.getOne(sid, id, who(req));
  }

  @Patch(':sid/items/:id')
  update(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) {
    return this.tracker.update(sid, id, who(req), body);
  }

  @Post(':sid/items/:id/confirm')
  confirm(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.confirm(sid, id, who(req));
  }

  @Post(':sid/items/:id/renew')
  renew(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string, @Body() body: any) {
    return this.tracker.renew(sid, id, who(req), body);
  }

  @Post(':sid/items/:id/archive')
  archive(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.setArchived(sid, id, who(req), true);
  }

  @Post(':sid/items/:id/restore')
  restore(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.setArchived(sid, id, who(req), false);
  }

  @Post(':sid/items/:id/read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  reread(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.reread(sid, id, who(req));
  }

  @Get(':sid/items/:id/file')
  file(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.fileUrl(sid, id, who(req));
  }

  @Delete(':sid/items/:id')
  remove(@Req() req: any, @Param('sid') sid: string, @Param('id') id: string) {
    return this.tracker.remove(sid, id, who(req));
  }

  @Patch(':sid/settings')
  settings(@Req() req: any, @Param('sid') sid: string, @Body() body: any) {
    return this.tracker.updateSettings(sid, who(req), body);
  }

  // Admin only, Custom plan: this customer's own limits ({documents,
  // importsPerMonth, storageGB} or {reset:true}).
  @Patch(':sid/limits')
  limits(@Req() req: any, @Param('sid') sid: string, @Body() body: any) {
    return this.tracker.setCustomLimits(sid, who(req), body);
  }
}
