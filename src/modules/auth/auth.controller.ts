import { sanitizeUser } from '../users/schemas/user.schema';
import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Req,
  Res,
  Query,
  Param,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Throttle, SkipThrottle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import {
  RegisterDto,
  LoginDto,
  RefreshTokenDto,
  ForgotPasswordDto,
  ResetPasswordDto,
} from './dto/auth.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import { ConfigService } from '@nestjs/config';

@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private config: ConfigService,
  ) {}

  // ── Standard auth ─────────────────────────────────────────────

  @Throttle({ short: { limit: 5, ttl: 60000 } })
  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Throttle({ short: { limit: 10, ttl: 60000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshTokenDto) {
    if (!dto['userId'] || !dto.refreshToken) {
      throw new Error('userId and refreshToken required');
    }
    return this.authService.refreshTokens(dto['userId'], dto.refreshToken);
  }

  @Throttle({ short: { limit: 5, ttl: 60000 } })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Throttle({ short: { limit: 5, ttl: 60000 } })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.newPassword);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  logout(@Req() req: any) {
    return this.authService.logout(req.user._id.toString());
  }

  @SkipThrottle()
  @Get('me')
  @UseGuards(JwtAuthGuard)
  getMe(@Req() req: any) {
    const user = req.user.toObject ? req.user.toObject() : req.user;
    return { user: sanitizeUser(user) };
  }

  // ── Google OAuth — manual redirect to force account selection ──

  @SkipThrottle()
  @Get('google')
  async googleAuth(@Query('redirect') redirect: string, @Query('remember') remember: string, @Res() res: any) {
    const clientId = this.config.get('GOOGLE_CLIENT_ID');
    const callbackUrl = this.config.get('GOOGLE_CALLBACK_URL');

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: 'email profile',
      prompt: 'select_account',
      access_type: 'offline',
    });
    // Google's OAuth `state` param round-trips opaque data through the
    // whole consent-screen detour and hands it back verbatim on callback —
    // used here purely to carry the frontend's post-login destination
    // (e.g. /chatbots/some-slug?autostart=1) through, since GoogleButton's
    // navigation is a full page redirect with no other way to preserve it.
    // state = "<1|0>|<redirect>": the Remember me choice + where to go next.
    params.set('state', `${remember === '0' ? '0' : '1'}|${redirect || ''}`);

    return res.redirect(
      `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
    );
  }

  @SkipThrottle()
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('error') error: string,
    @Query('state') state: string,
    @Res() res: any,
  ) {
    const frontendUrl = this.config.get('FRONTEND_URL') || 'http://localhost:3000';
    const m = /^([01])\|(.*)$/s.exec(state || '');
    const remember = m ? m[1] === '1' : true;
    const redirectTo = m ? m[2] : state || '';
    const redirectParam = (redirectTo ? `&redirect=${encodeURIComponent(redirectTo)}` : '') + `&remember=${remember ? 1 : 0}`;

    if (error || !code) {
      return res.redirect(`${frontendUrl}/auth/login?error=cancelled`);
    }

    try {
      const clientId = this.config.get('GOOGLE_CLIENT_ID');
      const clientSecret = this.config.get('GOOGLE_CLIENT_SECRET');
      const callbackUrl = this.config.get('GOOGLE_CALLBACK_URL');

      // Exchange code for tokens
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: callbackUrl,
          grant_type: 'authorization_code',
        }),
      });

      const tokens = await tokenRes.json() as any;

      if (!tokens.access_token) {
        throw new Error('Failed to get access token');
      }

      // Get user profile
      const profileRes = await fetch(
        'https://www.googleapis.com/oauth2/v2/userinfo',
        { headers: { Authorization: `Bearer ${tokens.access_token}` } }
      );
      const profile = await profileRes.json() as any;

      const googleUser = {
        googleId: profile.id,
        email: profile.email,
        name: profile.name,
        avatar: profile.picture,
      };

      const result = await this.authService.googleLogin(googleUser, remember);

      return res.redirect(
        `${frontendUrl}/auth/callback?token=${result.accessToken}&refresh=${result.refreshToken}${redirectParam}`
      );
    } catch (err) {
      console.error('[GOOGLE CALLBACK ERROR]', err);
      return res.redirect(`${frontendUrl}/auth/login?error=oauth_failed`);
    }
  }

  @Get('verify-email/:token')
  verifyEmail(@Param('token') token: string) {
    return this.authService.verifyEmail(token);
  }
  
  @Post('resend-verification')
  resendVerification(@Body() body: { email: string }) {
    return this.authService.resendVerification(body.email);
  }
  
}