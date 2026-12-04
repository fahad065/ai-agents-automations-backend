import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

// Python job service → backend. Same PIPELINE_SECRET on both services, sent
// as `x-pipeline-secret`. No fallback: if the variable isn't set every call
// is refused (a value written in this public repo would protect nothing).
export function secretMatches(given: unknown, expected: string | undefined): boolean {
  if (!expected) return false;
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Injectable()
export class PipelineSecretGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.PIPELINE_SECRET;
    if (!expected) throw new ServiceUnavailableException('PIPELINE_SECRET is not set');
    const req = context.switchToHttp().getRequest();
    if (!secretMatches(req.headers['x-pipeline-secret'], expected)) {
      throw new UnauthorizedException('Invalid pipeline secret');
    }
    return true;
  }
}
