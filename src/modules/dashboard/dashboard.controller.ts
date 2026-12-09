import { Controller, ForbiddenException, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { DashboardService } from './dashboard.service';
import type { ListQuery } from './dashboard.service';

// GET /dashboard/my/* — the signed-in customer's own numbers.
// GET /dashboard/admin/* — platform-wide, admins only.
@Controller('dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  private uid(req: any) { return String(req.user._id || req.user.id); }
  private admin(req: any) { if (req.user.role !== 'admin') throw new ForbiddenException(); }

  @Get('my/summary')
  mySummary(@Req() req: any) { return this.dashboard.mySummary(this.uid(req)); }

  @Get('my/services')
  myServices(@Req() req: any, @Query() q: ListQuery) { return this.dashboard.myServices(this.uid(req), q); }

  @Get('my/billing')
  myBilling(@Req() req: any, @Query() q: ListQuery) { return this.dashboard.myBilling(this.uid(req), q); }

  @Get('admin/summary')
  adminSummary(@Req() req: any) { this.admin(req); return this.dashboard.adminSummary(); }

  @Get('admin/subscriptions')
  adminSubscriptions(@Req() req: any, @Query() q: ListQuery) { this.admin(req); return this.dashboard.adminSubscriptions(q); }

  @Get('admin/users')
  adminUsers(@Req() req: any, @Query() q: ListQuery) { this.admin(req); return this.dashboard.adminUsers(q); }

  @Get('admin/invoices')
  adminInvoices(@Req() req: any, @Query() q: ListQuery) { this.admin(req); return this.dashboard.adminInvoices(q); }
}
