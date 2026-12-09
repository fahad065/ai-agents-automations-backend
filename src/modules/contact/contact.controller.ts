import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Public } from '../auth/decorators/public.decorator';
import { EmailService } from '../email/email.service';
import { safeEmail } from '../email/escape-html';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationPriority, NotificationType } from '../notifications/schemas/notification.schema';

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// "Request a quote" from a service's Custom plan card. Public (visitors may
// not have an account yet) and rate-limited; nothing is stored — it emails
// the LogicMate team (Reply-To = the requester) and notifies every admin in
// the dashboard.
@Controller('contact')
export class ContactController {
  constructor(
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
    @InjectModel('User') private readonly userModel: Model<any>,
  ) {}

  @Post('quote')
  @Public()
  @Throttle({ short: { limit: 2, ttl: 10000 }, medium: { limit: 5, ttl: 3600000 } })
  async quote(@Body() body: any) {
    // Bots fill hidden fields; answer as if it worked.
    if (str(body?.website, 200)) return { ok: true };
    const name = str(body?.name, 120);
    const email = safeEmail(body?.email);
    const message = str(body?.message, 3000);
    if (!name) throw new BadRequestException('Please add your name');
    if (!email) throw new BadRequestException('Please add a valid email address');
    if (message.length < 10) throw new BadRequestException('Tell us a little about what you need (10 characters or more)');
    const req = {
      name, email, message,
      company: str(body?.company, 160),
      phone: str(body?.phone, 40),
      teamSize: str(body?.teamSize, 40),
      volume: str(body?.volume, 120),
      serviceName: str(body?.serviceName, 160) || 'a LogicMate service',
      serviceSlug: str(body?.serviceSlug, 120),
      serviceType: ['agent', 'automation', 'chatbot'].includes(body?.serviceType) ? body.serviceType : '',
    };

    await this.email.sendQuoteRequestEmail(req);
    const admins = await this.userModel.find({ role: 'admin' }).select('_id').lean();
    for (const a of admins as any[]) {
      await this.notifications.create({
        userId: String(a._id),
        type: NotificationType.SYSTEM_ALERT,
        title: `Custom plan request: ${req.serviceName}`,
        message: `${req.name}${req.company ? ` (${req.company})` : ''} — ${req.email}`,
        priority: NotificationPriority.HIGH,
        icon: '💼',
        actionUrl: '/dashboard/users',
        metadata: { kind: 'quote_request', serviceSlug: req.serviceSlug, email: req.email },
      } as any).catch(() => undefined);
    }
    return { ok: true };
  }
}
