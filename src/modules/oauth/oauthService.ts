import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import type { AppConfig } from '../../config/index.js'
import { safeEqualStrings, sha256Hex } from '../auth/authService.js'
import { extractBlobAdapter } from '../storage/index.js'
import type { KVStorageAdapter } from '../storage/types.js'

const AUTH_CODE_TTL_SECONDS = 10 * 60 // 10 minutes
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 // 1 hour

interface StoredAuthCode {
  userId: string
  clientId: string
  redirectUri: string
  createdAt: string
}

interface StoredRefreshGrant {
  userId: string
  clientId: string
  createdAt: string
}

interface OAuthAccessJWTPayload {
  purpose: 'oauth_access'
  sub: string
  aud: string
}

interface LegacyBlobToken {
  userId: string
  clientId: string
  expiresAt?: string
}

export class OAuthService {
  constructor(
    private readonly config: AppConfig,
    private readonly storage: KVStorageAdapter
  ) {}

  validateClientId(clientId: string): boolean {
    return safeEqualStrings(clientId, this.config.oauth.clientId)
  }

  validateClientCredentials(clientId: string, clientSecret: string): boolean {
    return (
      safeEqualStrings(clientId, this.config.oauth.clientId) &&
      safeEqualStrings(clientSecret, this.config.oauth.clientSecret)
    )
  }

  validateRedirectUri(redirectUri: string): boolean {
    return this.config.oauth.redirectUris.includes(redirectUri)
  }

  async createAuthorizationCode(params: {
    userId: string
    clientId: string
    redirectUri: string
  }): Promise<string> {
    const code = crypto.randomBytes(32).toString('hex')
    const key = `oauth:code:${sha256Hex(code)}`
    const record: StoredAuthCode = {
      userId: params.userId,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      createdAt: new Date().toISOString(),
    }
    await this.storage.set(key, record, AUTH_CODE_TTL_SECONDS)
    return code
  }

  async exchangeAuthorizationCode(params: {
    code: string
    clientId: string
    redirectUri?: string
  }): Promise<{
    accessToken: string
    refreshToken: string
    expiresIn: number
  } | null> {
    const key = `oauth:code:${sha256Hex(params.code)}`
    const authCode = await this.storage.get<StoredAuthCode>(key)
    if (!authCode) return null

    // One-time use code
    await this.storage.delete(key)

    if (!safeEqualStrings(authCode.clientId, params.clientId)) {
      return null
    }
    if (
      params.redirectUri &&
      authCode.redirectUri !== params.redirectUri
    ) {
      return null
    }

    const refreshToken = crypto.randomBytes(32).toString('hex')
    const refreshKey = `oauth:refresh:${sha256Hex(refreshToken)}`
    const grant: StoredRefreshGrant = {
      userId: authCode.userId,
      clientId: params.clientId,
      createdAt: new Date().toISOString(),
    }
    await this.storage.set(refreshKey, grant)

    const accessToken = this.issueAccessToken(authCode.userId, params.clientId)
    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    }
  }

  /**
   * Non-rotating refresh token flow:
   * Keeps the refresh token stable so concurrent or retried Google Home refreshes
   * never invalidate the account link. Also upgrades legacy v1 Vercel Blob refresh tokens!
   */
  async refreshAccessToken(params: {
    refreshToken: string
    clientId: string
  }): Promise<{
    accessToken: string
    expiresIn: number
  } | null> {
    const refreshKey = `oauth:refresh:${sha256Hex(params.refreshToken)}`
    let grant = await this.storage.get<StoredRefreshGrant>(refreshKey)

    // Seamless migration fallback if Google Home presents a pre-redesign v1 refresh token
    const blobAdapter = extractBlobAdapter(this.storage)
    if (!grant && blobAdapter) {
      const legacy = await blobAdapter.getLegacyRawJson<LegacyBlobToken>(
        `oauth-refresh/${params.refreshToken}.json`
      )
      if (legacy && legacy.userId && legacy.clientId === params.clientId) {
        grant = {
          userId: legacy.userId,
          clientId: legacy.clientId,
          createdAt: new Date().toISOString(),
        }
        await this.storage.set(refreshKey, grant)
      }
    }

    if (!grant || !safeEqualStrings(grant.clientId, params.clientId)) {
      return null
    }

    const accessToken = this.issueAccessToken(grant.userId, grant.clientId)
    return {
      accessToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    }
  }

  issueAccessToken(userId: string, clientId: string): string {
    const payload: OAuthAccessJWTPayload = {
      purpose: 'oauth_access',
      sub: userId,
      aud: clientId,
    }
    return jwt.sign(payload, this.config.jwtSecret, {
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    })
  }

  async verifyAccessToken(token: string): Promise<{ userId: string } | null> {
    try {
      const decoded = jwt.verify(token, this.config.jwtSecret, {
        audience: this.config.oauth.clientId,
      }) as Partial<OAuthAccessJWTPayload>

      if (decoded.purpose === 'oauth_access' && typeof decoded.sub === 'string') {
        return { userId: decoded.sub }
      }
    } catch {
      // Fall through to legacy UUID access token check (valid up to 1h after deploy)
    }

    const blobAdapter = extractBlobAdapter(this.storage)
    if (blobAdapter && !token.includes('.')) {
      const legacy = await blobAdapter.getLegacyRawJson<LegacyBlobToken>(
        `oauth-token/${token}.json`
      )
      if (
        legacy &&
        legacy.userId &&
        (!legacy.expiresAt || new Date(legacy.expiresAt) > new Date())
      ) {
        return { userId: legacy.userId }
      }
    }

    return null
  }
}
