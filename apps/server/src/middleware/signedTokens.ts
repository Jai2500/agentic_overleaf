import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface SignedPdfResult {
  sig: string;
  expiresAt: string;
}

export interface SignedGitReadResult {
  token: string;
  expiresAt: string;
}

export interface SignedBlobUploadResult {
  sig: string;
  expiresAt: string;
}

const BUILD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
export const GIT_SIGNED_TOKEN_PREFIX = 'gitsig_';
export const GIT_PUSH_TOKEN_PREFIX = 'gitpush_';

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Unified HMAC-SHA256 short-lived signed token service for:
 * - Canonical PDF downloads (`?sig=<exp>.<hmac>`)
 * - Read-only Git Smart HTTP tokens (`gitsig_<payloadB64Url>.<hmacHex>`)
 * - Proposal-isolated binary blob uploads (`?mode=proposal&sig=<payloadB64Url>.<hmacHex>`)
 */
export class SignedTokenService {
  private readonly secret: Buffer;
  /** Single-use JTI replay guard for signed blob upload URLs (jti -> expSec), bounded to 10,000 entries. */
  private readonly consumedBlobUploadJtis = new Map<string, number>();

  constructor(secret?: string | Buffer) {
    if (Buffer.isBuffer(secret) && secret.length > 0) {
      this.secret = secret;
    } else if (typeof secret === 'string' && secret.length > 0) {
      this.secret = Buffer.from(secret, 'utf8');
    } else {
      this.secret = randomBytes(32);
    }
  }

  private hmacBase64Url(purpose: string, input: string): string {
    return createHmac('sha256', this.secret).update(`${purpose}\0${input}`).digest('base64url');
  }

  private hmacHex(purpose: string, input: string): string {
    return createHmac('sha256', this.secret).update(`${purpose}\0${input}`).digest('hex');
  }

  private consumeBlobUploadJti(jti: string, expSec: number): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.consumedBlobUploadJtis.has(jti)) {
      return false;
    }
    if (this.consumedBlobUploadJtis.size >= 10_000) {
      for (const [k, exp] of this.consumedBlobUploadJtis.entries()) {
        if (exp < nowSec) {
          this.consumedBlobUploadJtis.delete(k);
        }
      }
      if (this.consumedBlobUploadJtis.size >= 10_000) {
        const oldestKey = this.consumedBlobUploadJtis.keys().next().value;
        if (oldestKey) this.consumedBlobUploadJtis.delete(oldestKey);
      }
    }
    this.consumedBlobUploadJtis.set(jti, expSec);
    return true;
  }

  signPdfDownload(
    projectId: string,
    buildId: string,
    actorPrincipalId: string,
    ttlSeconds = 900,
    sessionId?: string,
  ): SignedPdfResult {
    const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
    const payload: Record<string, unknown> = { p: projectId, b: buildId, a: actorPrincipalId, e: exp };
    if (sessionId) payload.s = sessionId;
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = this.hmacBase64Url('pdf', payloadB64);
    return {
      sig: `${payloadB64}.${mac}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyPdfDownload(
    projectId: string,
    buildId: string,
    sig: string,
  ): { actorPrincipalId: string; sessionId?: string } | null {
    if (!sig || typeof sig !== 'string' || !BUILD_ID_RE.test(buildId)) return null;
    const parts = sig.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, providedMac] = parts;
    if (!payloadB64 || !providedMac) return null;

    const expectedMac = this.hmacBase64Url('pdf', payloadB64);
    if (!constantTimeStringEqual(providedMac, expectedMac)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        p?: unknown;
        b?: unknown;
        a?: unknown;
        s?: unknown;
        e?: unknown;
      };
      if (
        typeof parsed.p !== 'string' ||
        parsed.p !== projectId ||
        typeof parsed.b !== 'string' ||
        parsed.b !== buildId ||
        typeof parsed.a !== 'string' ||
        !parsed.a ||
        typeof parsed.e !== 'number' ||
        parsed.e < Math.floor(Date.now() / 1000)
      ) {
        return null;
      }
      return {
        actorPrincipalId: parsed.a,
        ...(typeof parsed.s === 'string' && parsed.s ? { sessionId: parsed.s } : {}),
      };
    } catch {
      return null;
    }
  }

  signGitRead(
    projectId: string,
    actorPrincipalId: string,
    ttlSeconds = 900,
    sessionId?: string,
  ): SignedGitReadResult {
    const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
    const payload: Record<string, unknown> = { p: projectId, a: actorPrincipalId, e: exp };
    if (sessionId) payload.s = sessionId;
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = this.hmacHex('git_read', payloadB64);
    return {
      token: `${GIT_SIGNED_TOKEN_PREFIX}${payloadB64}.${mac}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyGitRead(
    projectId: string,
    token: string,
  ): { actorPrincipalId: string; sessionId?: string } | null {
    if (!token || typeof token !== 'string' || !token.startsWith(GIT_SIGNED_TOKEN_PREFIX)) {
      return null;
    }
    const body = token.slice(GIT_SIGNED_TOKEN_PREFIX.length);
    const parts = body.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, providedMac] = parts;
    if (!payloadB64 || !providedMac) return null;

    const expectedMac = this.hmacHex('git_read', payloadB64);
    if (!constantTimeStringEqual(providedMac, expectedMac)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        p?: unknown;
        a?: unknown;
        s?: unknown;
        e?: unknown;
      };
      if (
        typeof parsed.p !== 'string' ||
        parsed.p !== projectId ||
        typeof parsed.a !== 'string' ||
        !parsed.a ||
        typeof parsed.e !== 'number' ||
        parsed.e < Math.floor(Date.now() / 1000)
      ) {
        return null;
      }
      return {
        actorPrincipalId: parsed.a,
        ...(typeof parsed.s === 'string' && parsed.s ? { sessionId: parsed.s } : {}),
      };
    } catch {
      return null;
    }
  }

  signGitPush(
    projectId: string,
    actorPrincipalId: string,
    ttlSeconds = 900,
    sessionId?: string,
  ): SignedGitReadResult {
    const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
    const payload: Record<string, unknown> = { p: projectId, a: actorPrincipalId, e: exp };
    if (sessionId) payload.s = sessionId;
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = this.hmacHex('git_push', payloadB64);
    return {
      token: `${GIT_PUSH_TOKEN_PREFIX}${payloadB64}.${mac}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyGitPush(
    projectId: string,
    token: string,
  ): { actorPrincipalId: string; sessionId?: string } | null {
    if (!token || typeof token !== 'string' || !token.startsWith(GIT_PUSH_TOKEN_PREFIX)) {
      return null;
    }
    const body = token.slice(GIT_PUSH_TOKEN_PREFIX.length);
    const parts = body.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, providedMac] = parts;
    if (!payloadB64 || !providedMac) return null;

    const expectedMac = this.hmacHex('git_push', payloadB64);
    if (!constantTimeStringEqual(providedMac, expectedMac)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        p?: unknown;
        a?: unknown;
        s?: unknown;
        e?: unknown;
      };
      if (
        typeof parsed.p !== 'string' ||
        parsed.p !== projectId ||
        typeof parsed.a !== 'string' ||
        !parsed.a ||
        typeof parsed.e !== 'number' ||
        parsed.e < Math.floor(Date.now() / 1000)
      ) {
        return null;
      }
      return {
        actorPrincipalId: parsed.a,
        ...(typeof parsed.s === 'string' && parsed.s ? { sessionId: parsed.s } : {}),
      };
    } catch {
      return null;
    }
  }

  signBlobUpload(
    projectId: string,
    actorPrincipalId: string,
    targetPath: string,
    ttlSeconds = 900,
    sessionId?: string,
  ): SignedBlobUploadResult {
    const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
    const jti = randomBytes(16).toString('hex');
    const payload: Record<string, unknown> = {
      p: projectId,
      a: actorPrincipalId,
      t: targetPath,
      e: exp,
      j: jti,
    };
    if (sessionId) payload.s = sessionId;
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = this.hmacHex('blob_upload', payloadB64);
    return {
      sig: `${payloadB64}.${mac}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyBlobUpload(
    projectId: string,
    sig: string,
  ): { actorPrincipalId: string; targetPath: string; sessionId?: string } | null {
    if (!sig || typeof sig !== 'string') return null;
    const parts = sig.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, providedMac] = parts;
    if (!payloadB64 || !providedMac) return null;

    const expectedMac = this.hmacHex('blob_upload', payloadB64);
    if (!constantTimeStringEqual(providedMac, expectedMac)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        p?: unknown;
        a?: unknown;
        t?: unknown;
        e?: unknown;
        j?: unknown;
        s?: unknown;
      };
      if (
        typeof parsed.p !== 'string' ||
        parsed.p !== projectId ||
        typeof parsed.a !== 'string' ||
        !parsed.a ||
        typeof parsed.t !== 'string' ||
        !parsed.t ||
        typeof parsed.e !== 'number' ||
        parsed.e < Math.floor(Date.now() / 1000) ||
        typeof parsed.j !== 'string' ||
        !parsed.j
      ) {
        return null;
      }
      if (!this.consumeBlobUploadJti(parsed.j, parsed.e)) {
        return null;
      }
      return {
        actorPrincipalId: parsed.a,
        targetPath: parsed.t,
        ...(typeof parsed.s === 'string' && parsed.s ? { sessionId: parsed.s } : {}),
      };
    } catch {
      return null;
    }
  }
}
