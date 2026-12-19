import { metric } from '@vercel/functions'
import { Router, type Request, type Response } from 'express'
import type { AuthService } from '../auth/authService.js'
import type { OAuthService } from './oauthService.js'

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Extract OAuth2 client credentials from either HTTP Basic Authorization header (RFC 6749 §2.3.1)
 * or POST body parameters.
 */
function extractClientCredentials(req: Request): {
  clientId: string | null
  clientSecret: string | null
} {
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString(
        'utf8'
      )
      const colonIdx = decoded.indexOf(':')
      if (colonIdx > 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
          clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1)),
        }
      }
    } catch {
      // Fall back to body params
    }
  }

  return {
    clientId:
      typeof req.body?.client_id === 'string' ? req.body.client_id : null,
    clientSecret:
      typeof req.body?.client_secret === 'string'
        ? req.body.client_secret
        : null,
  }
}

export function createOAuthRoutes(
  authService: AuthService,
  oauthService: OAuthService
): Router {
  const router = Router()

  /**
   * GET /oauth/authorize
   * Google Home Account Linking authorization screen.
   */
  router.get('/authorize', (req: Request, res: Response) => {
    const clientId =
      typeof req.query.client_id === 'string' ? req.query.client_id : ''
    const redirectUri =
      typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : ''
    const state = typeof req.query.state === 'string' ? req.query.state : ''
    const responseType =
      typeof req.query.response_type === 'string' ? req.query.response_type : ''

    if (!clientId || !redirectUri || !state || responseType !== 'code') {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'Missing or invalid required OAuth2 parameters',
      })
      return
    }

    if (!oauthService.validateClientId(clientId)) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Unknown client_id',
      })
      return
    }

    if (!oauthService.validateRedirectUri(redirectUri)) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'Disallowed redirect_uri',
      })
      return
    }

    res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Link Google Home · AC Remote</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main class="card auth-card">
      <h1>Authorize Google Home</h1>
      <p class="muted">Sign in to allow Google Home to control your Air Conditioner.</p>
      <form
        id="oauthForm"
        data-client-id="${escapeHtmlAttr(clientId)}"
        data-redirect-uri="${escapeHtmlAttr(redirectUri)}"
        data-state="${escapeHtmlAttr(state)}"
      >
        <div class="field">
          <label for="email">Admin Email</label>
          <input type="email" id="email" name="email" autocomplete="username" required />
        </div>
        <div class="field">
          <label for="password">Admin Password</label>
          <input type="password" id="password" name="password" autocomplete="current-password" required />
        </div>
        <button type="submit" id="authorizeBtn">Authorize &amp; Link</button>
        <p id="error" class="error-msg" role="alert"></p>
      </form>
    </main>
    <script>
      const form = document.getElementById('oauthForm');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = document.getElementById('email').value;
        const password = document.getElementById('password').value;
        const errorEl = document.getElementById('error');
        const btn = document.getElementById('authorizeBtn');
        errorEl.textContent = '';
        btn.disabled = true;

        try {
          const signInRes = await fetch('/api/auth/signin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
          });
          const signInData = await signInRes.json();
          if (!signInRes.ok) {
            errorEl.textContent = signInData.error || 'Authentication failed';
            btn.disabled = false;
            return;
          }

          const grantRes = await fetch('/oauth/grant', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + signInData.token
            },
            body: JSON.stringify({
              client_id: form.dataset.clientId,
              redirect_uri: form.dataset.redirectUri,
              state: form.dataset.state
            })
          });
          const grantData = await grantRes.json();
          if (!grantRes.ok) {
            errorEl.textContent = grantData.error || 'Authorization failed';
            btn.disabled = false;
            return;
          }

          window.location.href = grantData.redirect_url;
        } catch {
          errorEl.textContent = 'Network error. Please try again.';
          btn.disabled = false;
        }
      });
    </script>
  </body>
</html>`)
  })

  /**
   * POST /oauth/grant
   * Issues an authorization code for an authenticated admin session.
   */
  router.post(
    '/grant',
    authService.requireAdminApi,
    async (req: Request, res: Response) => {
      try {
        const { client_id, redirect_uri, state } = req.body ?? {}
        if (
          typeof client_id !== 'string' ||
          typeof redirect_uri !== 'string' ||
          typeof state !== 'string'
        ) {
          res.status(400).json({ error: 'Missing required parameters' })
          return
        }

        if (!oauthService.validateClientId(client_id)) {
          res.status(401).json({ error: 'Invalid client_id' })
          return
        }

        if (!oauthService.validateRedirectUri(redirect_uri)) {
          res.status(400).json({ error: 'Invalid redirect_uri' })
          return
        }

        const admin = (
          req as Request & { admin: { userId: string; email: string } }
        ).admin
        const code = await oauthService.createAuthorizationCode({
          userId: admin.userId,
          clientId: client_id,
          redirectUri: redirect_uri,
        })

        const redirectUrl = new URL(redirect_uri)
        redirectUrl.searchParams.set('code', code)
        redirectUrl.searchParams.set('state', state)

        res.json({ redirect_url: redirectUrl.toString() })
      } catch (err) {
        console.error('[OAuth] Grant error:', err)
        res.status(500).json({ error: 'Internal server error' })
      }
    }
  )

  /**
   * POST /oauth/token
   * Exchanges authorization_code or refresh_token for OAuth2 tokens.
   */
  router.post('/token', async (req: Request, res: Response) => {
    const grantType =
      typeof req.body?.grant_type === 'string' ? req.body.grant_type : 'unknown'
    let outcome = 'success'

    try {
      const { clientId, clientSecret } = extractClientCredentials(req)
      if (
        !clientId ||
        !clientSecret ||
        !oauthService.validateClientCredentials(clientId, clientSecret)
      ) {
        outcome = 'invalid_client'
        res.status(401).json({
          error: 'invalid_client',
          error_description: 'Invalid client credentials',
        })
        return
      }

      if (grantType === 'authorization_code') {
        const code = typeof req.body?.code === 'string' ? req.body.code : ''
        const redirectUri =
          typeof req.body?.redirect_uri === 'string'
            ? req.body.redirect_uri
            : undefined

        if (!code) {
          outcome = 'invalid_request'
          res.status(400).json({
            error: 'invalid_request',
            error_description: 'Missing authorization code',
          })
          return
        }

        const tokens = await oauthService.exchangeAuthorizationCode({
          code,
          clientId,
          redirectUri,
        })
        if (!tokens) {
          outcome = 'invalid_grant'
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Invalid or expired authorization code',
          })
          return
        }

        res.setHeader('Cache-Control', 'no-store')
        res.json({
          token_type: 'Bearer',
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.expiresIn,
        })
        return
      }

      if (grantType === 'refresh_token') {
        const refreshToken =
          typeof req.body?.refresh_token === 'string'
            ? req.body.refresh_token
            : ''

        if (!refreshToken) {
          outcome = 'invalid_request'
          res.status(400).json({
            error: 'invalid_request',
            error_description: 'Missing refresh_token',
          })
          return
        }

        const refreshed = await oauthService.refreshAccessToken({
          refreshToken,
          clientId,
        })
        if (!refreshed) {
          outcome = 'invalid_grant'
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Invalid refresh token',
          })
          return
        }

        res.setHeader('Cache-Control', 'no-store')
        res.json({
          token_type: 'Bearer',
          access_token: refreshed.accessToken,
          expires_in: refreshed.expiresIn,
        })
        return
      }

      outcome = 'unsupported_grant_type'
      res.status(400).json({
        error: 'unsupported_grant_type',
        error_description:
          'Only authorization_code and refresh_token grant types are supported',
      })
    } catch (err) {
      outcome = 'error'
      console.error('[OAuth] Token endpoint error:', err)
      res.status(500).json({ error: 'server_error' })
    } finally {
      const boundedGrant =
        grantType === 'authorization_code' || grantType === 'refresh_token'
          ? grantType
          : 'other'
      metric('oauth.token_exchanges', 1, {
        grant_type: boundedGrant,
        outcome,
      })
    }
  })

  return router
}
