import { randomUUID } from 'crypto';
import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  Logger
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { User, UserDocument, AuthProvider, PlanType, UserStatus, sanitizeUser } from '../users/schemas/user.schema';
import { RegisterDto, LoginDto } from './dto/auth.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import * as crypto from 'crypto';

export const SESSION_REMEMBERED = '30d';
export const SESSION_DEFAULT = '12h';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    private jwtService: JwtService,
    private config: ConfigService,
    private notificationsService: NotificationsService,
    private readonly emailService: EmailService
  ) {}

  // ── Auth methods ──────────────────────────────────────────────

  async register(dto: RegisterDto) {
    const exists = await this.userModel.findOne({ email: dto.email.toLowerCase() });
    if (exists) throw new ConflictException('Email already registered');
   
    const hashed = await bcrypt.hash(dto.password, 12);
    
    // Generate verification token
    const emailVerificationToken = crypto.randomBytes(32).toString('hex');
    const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
   
    const trialEnd = new Date();
    trialEnd.setDate(trialEnd.getDate() + 30);
   
    const user = await this.userModel.create({
      name: dto.name,
      email: dto.email.toLowerCase(),
      password: hashed,
      auth: { isEmailVerified: false, emailVerificationToken, emailVerificationExpires },
      plan: { planType: PlanType.TRIAL, trialStartDate: new Date(), trialEndDate: trialEnd },
    });
   
    // Send verification email (not welcome email yet)
    await this.emailService.sendVerificationEmail(
      { name: user.name, email: user.email },
      emailVerificationToken,
    );
   
    // Admin alert
    await this.emailService.sendAdminAlert(
      `New signup: ${user.name}`,
      `${user.name} (${user.email}) just signed up and needs to verify their email.`,
    );
   
    // Create in-app notification for admin
    await this.notificationsService.onUserRegistered(
      user._id.toString(), user.name, user.email,
    ).catch(() => {});
   
    const tokens = await this.generateTokens(user, true);
    await this.saveRefreshToken(user._id.toString(), tokens.refreshToken);
    return {
      user: this.sanitize(user),
      ...tokens,
      emailVerified: false,
    };
  }

  async verifyEmail(token: string) {
    const user = await this.userModel.findOne({
      'auth.emailVerificationToken': token,
      'auth.emailVerificationExpires': { $gt: new Date() },
      'auth.isEmailVerified': false,
    });
   
    if (!user) throw new BadRequestException('Invalid or expired verification link');
   
    user.auth.isEmailVerified = true;
    user.auth.emailVerificationToken = undefined;
    user.auth.emailVerificationExpires = undefined;
    await user.save();
   
    // Send welcome email after verification
    await this.emailService.sendWelcomeEmail({ name: user.name, email: user.email });
   
    const tokens = await this.generateTokens(user, true);
    await this.saveRefreshToken(user._id.toString(), tokens.refreshToken);
    return {
      user: this.sanitize(user),
      ...tokens,
      message: 'Email verified successfully!',
    };
  }
   
  // ADD resend verification method:
  async resendVerification(email: string) {
    const user = await this.userModel.findOne({ email: email.toLowerCase() });
    if (!user) throw new NotFoundException('User not found');
    if (user.auth?.isEmailVerified) throw new BadRequestException('Email already verified');
   
    const emailVerificationToken = crypto.randomBytes(32).toString('hex');
    const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
   
    await this.userModel.findByIdAndUpdate(user._id, {
      'auth.emailVerificationToken': emailVerificationToken,
      'auth.emailVerificationExpires': emailVerificationExpires,
    });
   
    await this.emailService.sendVerificationEmail(
      { name: user.name, email: user.email },
      emailVerificationToken,
    );
   
    return { message: 'Verification email sent' };
  }

  // Deliberately returns the same generic message whether or not the
  // email exists — telling a caller "no account with that email" turns
  // this endpoint into a way to enumerate registered users.
  async forgotPassword(email: string) {
    const user = await this.userModel.findOne({ email: email.toLowerCase() });
    const genericResponse = {
      message: 'If an account exists for that email, a password reset link has been sent.',
    };
    if (!user) return genericResponse;

    const passwordResetToken = crypto.randomBytes(32).toString('hex');
    // Matches the 1-hour window already promised in
    // EmailService.sendPasswordResetEmail's copy.
    const passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);

    await this.userModel.findByIdAndUpdate(user._id, {
      'auth.passwordResetToken': passwordResetToken,
      'auth.passwordResetExpires': passwordResetExpires,
    });

    await this.emailService.sendPasswordResetEmail(
      { name: user.name, email: user.email },
      passwordResetToken,
    );

    return genericResponse;
  }

  async resetPassword(token: string, newPassword: string) {
    const user = await this.userModel.findOne({
      'auth.passwordResetToken': token,
      'auth.passwordResetExpires': { $gt: new Date() },
    });

    if (!user) throw new BadRequestException('Invalid or expired reset link');

    user.password = await bcrypt.hash(newPassword, 12);
    user.auth.passwordResetToken = undefined;
    user.auth.passwordResetExpires = undefined;
    // Force re-login on every other device/session — a password reset is
    // exactly the moment a stolen refresh token should stop working.
    user.auth.refreshToken = undefined;
    await user.save();

    return { message: 'Password reset successful — sign in with your new password.' };
  }

  async login(dto: LoginDto) {
    const user = await this.userModel
      .findOne({ email: dto.email })
      .select('+password');

    if (!user || !user.password) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordMatch = await bcrypt.compare(dto.password, user.password);
    if (!passwordMatch) throw new UnauthorizedException('Invalid credentials');

    if (user.status === UserStatus.INACTIVE) throw new UnauthorizedException('Account deactivated');

    const tokens = await this.generateTokens(user, !!dto.remember);
    await this.saveRefreshToken(user._id.toString(), tokens.refreshToken);

    return { user: this.sanitize(user), ...tokens };
  }

  async googleLogin(googleUser: any, remember = true) {
    let user = await this.userModel.findOne({ email: googleUser.email });

    if (!user) {
      // Google has already verified this person owns this email address as
      // part of the OAuth handshake — isEmailVerified: true from the start,
      // not the schema's false default. Without this, every Google signup
      // would sit permanently "unverified" (no verification email is ever
      // sent for this path) and get blocked by anything gated on
      // isEmailVerified, e.g. ChatbotsService.update()'s go-live check.
      user = await this.userModel.create({
        name: googleUser.name,
        email: googleUser.email,
        profile: { avatar: googleUser.avatar },
        auth: { googleId: googleUser.googleId, provider: AuthProvider.GOOGLE, isEmailVerified: true },
      });
    } else if (!user.auth?.googleId) {
      user.auth.googleId = googleUser.googleId;
      user.auth.provider = AuthProvider.GOOGLE;
      if (!user.profile?.avatar) user.profile.avatar = googleUser.avatar;
      // Linking Google to an existing (possibly still-unverified) account is
      // itself proof of ownership of the email — same reasoning as above.
      user.auth.isEmailVerified = true;
      await user.save();
    }

    const tokens = await this.generateTokens(user, remember);
    await this.saveRefreshToken(user._id.toString(), tokens.refreshToken);

    return { user: this.sanitize(user), ...tokens };
  }

  async refreshTokens(userId: string, refreshToken: string) {
    const user = await this.userModel.findById(userId);
    if (!user || !user.auth?.refreshToken) {
      throw new UnauthorizedException('Access denied');
    }

    // The refresh token must be ours, unexpired and for this user — the
    // stored hash alone never expired, so a copied token used to work forever.
    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(refreshToken, { secret: this.config.get('JWT_REFRESH_SECRET') });
    } catch {
      throw new UnauthorizedException('Session expired — please sign in again');
    }
    if (payload?.sub !== String(user._id)) throw new UnauthorizedException('Invalid refresh token');

    // Stored as SHA-256 of the whole token. (bcrypt only reads the first 72
    // characters, and every refresh token of a user starts the same way, so
    // an old token used to match a newer hash. Hashes from before the switch
    // start with "$2" and are accepted once, then replaced.)
    const stored = user.auth.refreshToken;
    const tokenMatch = stored.startsWith('$2')
      ? await bcrypt.compare(refreshToken, stored)
      : stored.length === 64 && crypto.timingSafeEqual(Buffer.from(stored, 'hex'), crypto.createHash('sha256').update(refreshToken).digest());
    if (!tokenMatch) throw new UnauthorizedException('Invalid refresh token');

    // Keeps the session type chosen at sign-in ("Remember me" or not).
    const tokens = await this.generateTokens(user, payload.rem === 1);
    await this.saveRefreshToken(user._id.toString(), tokens.refreshToken);

    return tokens;
  }

  async logout(userId: string) {
    await this.userModel.findByIdAndUpdate(userId, { 'auth.refreshToken': null });
    return { message: 'Logged out successfully' };
  }

  // ── Private helpers ───────────────────────────────────────────

  // Session length (owner decision 2026-12-09): "Remember me" → signed in
  // for 30 days of inactivity; otherwise 12 hours (and the browser ends it
  // when it closes). Each refresh starts the window again.
  private async generateTokens(user: UserDocument, remember = false) {
    const payload = { sub: user._id.toString(), email: user.email };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.config.get('JWT_SECRET'),
        expiresIn: this.config.get('JWT_EXPIRES_IN'),
      }),
      // jti: every refresh token is unique, so an old one stops working once replaced.
      this.jwtService.signAsync({ ...payload, rem: remember ? 1 : 0, jti: randomUUID() }, {
        secret: this.config.get('JWT_REFRESH_SECRET'),
        expiresIn: remember ? SESSION_REMEMBERED : SESSION_DEFAULT,
      }),
    ]);

    return { accessToken, refreshToken };
  }

  private async saveRefreshToken(userId: string, token: string) {
    const hashed = crypto.createHash('sha256').update(token).digest('hex');
    await this.userModel.findByIdAndUpdate(userId, { 'auth.refreshToken': hashed });
  }

  private sanitize(user: UserDocument) {
    const obj = user.toObject();
    return sanitizeUser(obj);
  }
}