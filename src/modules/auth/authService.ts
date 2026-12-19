import crypto from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import type { AppConfig } from '../../config/index.js'

export const SESSION_COOKIE_NAME = 'acremote_session'
const ADMIN_USER_ID = 'admin-primary'

export interface AdminPrincipal {
  userId: string
  email: string
}

interface AdminJWTPayload {
  purpose: 'admin_session'
  sub: string
  email: string
}

/**
 * Constant-time string comparison using SHA-256 digests (safe for differing lengths).
 */
export function safeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest()
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest()
  return crypto.timingSafeEqual(hashA, hashB)
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!cookieHeader) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) {
      try {
        out[k] = decodeURIComponent(v)
      } catch {
        out[k] = v
      }
    }
  }
  return out
}

export class AuthService {
  constructor(private readonly config: AppConfig) {}

  authenticateAdmin(email: string, password: string): AdminPrincipal | null {
    const normalizedInputEmail = email.trim().toLowerCase()
    const normalizedAdminEmail = this.config.admin.email.trim().toLowerCase()

    const emailMatch = safeEqualStrings(
      normalizedInputEmail,
      normalizedAdminEmail
    )
    const passwordMatch = safeEqualStrings(password, this.config.admin.password)

    if (!emailMatch || !passwordMatch) {
      return null
    }

    return {
      userId: ADMIN_USER_ID,
      email: this.config.admin.email,
    }
  }

  issueAdminToken(principal: AdminPrincipal): string {
    const payload: AdminJWTPayload = {
      purpose: 'admin_session',
      sub: principal.userId,
      email: principal.email,
    }
    return jwt.sign(payload, this.config.jwtSecret, { expiresIn: '7d' })
  }

  verifyAdminToken(token: string): AdminPrincipal | null {
    try {
      const decoded = jwt.verify(
        token,
        this.config.jwtSecret
      ) as Partial<AdminJWTPayload>
      if (
        decoded.purpose !== 'admin_session' ||
        typeof decoded.sub !== 'string' ||
        typeof decoded.email !== 'string'
      ) {
        return null
      }
      return {
        userId: decoded.sub,
        email: decoded.email,
      }
    } catch {
      return null
    }
  }

  verifyDeviceSecret(candidate: string | undefined | null): boolean {
    if (!candidate || typeof candidate !== 'string') return false
    return safeEqualStrings(candidate, this.config.deviceSecretKey)
  }

  extractAdminFromRequest(req: Request): AdminPrincipal | null {
    const authHeader = req.headers.authorization
    if (authHeader?.startsWith('Bearer ')) {
      const principal = this.verifyAdminToken(authHeader.slice(7).trim())
      if (principal) return principal
    }

    const cookies = parseCookies(req.headers.cookie)
    if (cookies[SESSION_COOKIE_NAME]) {
      const principal = this.verifyAdminToken(cookies[SESSION_COOKIE_NAME])
      if (principal) return principal
    }

    if (typeof req.query.token === 'string' && req.query.token) {
      const principal = this.verifyAdminToken(req.query.token)
      if (principal) return principal
    }

    return null
  }

  requireAdminPage = (req: Request, res: Response, next: NextFunction): void => {
    const principal = this.extractAdminFromRequest(req)
    if (!principal) {
      res.redirect('/api/auth/signin-page')
      return
    }
    ;(req as Request & { admin?: AdminPrincipal }).admin = principal
    next()
  }

  requireAdminApi = (req: Request, res: Response, next: NextFunction): void => {
    const principal = this.extractAdminFromRequest(req)
    if (!principal) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    ;(req as Request & { admin?: AdminPrincipal }).admin = principal
    next()
  }
}
