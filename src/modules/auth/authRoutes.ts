import { Router, type Request, type Response } from 'express'
import { type AuthService, SESSION_COOKIE_NAME } from './authService.js'

export function createAuthRoutes(authService: AuthService): Router {
  const router = Router()

  router.get('/signin-page', (req: Request, res: Response) => {
    const existing = authService.extractAdminFromRequest(req)
    if (existing) {
      res.redirect('/')
      return
    }

    res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign In · AC Remote</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main class="card auth-card">
      <h1>AC Remote Admin</h1>
      <p class="muted">Sign in to view system &amp; device status</p>
      <form id="signinForm">
        <div class="field">
          <label for="email">Email</label>
          <input type="email" id="email" name="email" autocomplete="username" required />
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" name="password" autocomplete="current-password" required />
        </div>
        <button type="submit" id="submitBtn">Sign In</button>
        <p id="error" class="error-msg" role="alert"></p>
      </form>
    </main>
    <script>
      document.getElementById('signinForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = document.getElementById('email').value;
        const password = document.getElementById('password').value;
        const errorEl = document.getElementById('error');
        const btn = document.getElementById('submitBtn');
        errorEl.textContent = '';
        btn.disabled = true;

        try {
          const res = await fetch('/api/auth/signin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
          });
          const data = await res.json();
          if (!res.ok) {
            errorEl.textContent = data.error || 'Sign in failed';
            btn.disabled = false;
            return;
          }
          window.location.href = '/';
        } catch {
          errorEl.textContent = 'Network error. Please try again.';
          btn.disabled = false;
        }
      });
    </script>
  </body>
</html>`)
  })

  router.post('/signin', (req: Request, res: Response) => {
    const { email, password } = req.body ?? {}
    if (typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ error: 'Email and password are required' })
      return
    }

    const principal = authService.authenticateAdmin(email, password)
    if (!principal) {
      res.status(401).json({ error: 'Invalid email or password' })
      return
    }

    const token = authService.issueAdminToken(principal)
    const isSecure =
      req.secure ||
      req.headers['x-forwarded-proto'] === 'https' ||
      Boolean(process.env.VERCEL)

    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${isSecure ? '; Secure' : ''}`
    )

    res.json({
      message: 'Signed in successfully',
      token,
      user: {
        id: principal.userId,
        email: principal.email,
      },
    })
  })

  router.post('/signout', (_req: Request, res: Response) => {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    )
    res.json({ ok: true })
  })

  router.get('/me', authService.requireAdminApi, (req: Request, res: Response) => {
    const admin = (req as Request & { admin: { userId: string; email: string } })
      .admin
    res.json({
      user: {
        id: admin.userId,
        email: admin.email,
      },
    })
  })

  return router
}
