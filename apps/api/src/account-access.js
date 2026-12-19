import { newPasswordSchema } from '@impresion3d/shared';
import { createMailer, MailDeliveryError } from './mail.js';
import { hashPassword } from './passwords.js';
import { Router } from 'express';
import { z } from 'zod';
import {
  randomBytes,
  createHash,
  createHmac,
  timingSafeEqual,
} from 'node:crypto';
import { User, SocialIdentity } from './models.js';
import { createVerificationRouter } from './email-verification.js';
import {
  googleConfirmationRouter,
  googleConfirmationUser,
  completeGoogleSignIn,
} from './google-signin-confirmation.js';
const hash = (value) => createHash('sha256').update(value).digest('hex');
export function createAccountServices(env = {}, transport = fetch) {
  const providers = {};
  for (const name of ['google', 'facebook']) {
    const prefix = name.toUpperCase();
    if (env[prefix + '_CLIENT_ID'] && env[prefix + '_CLIENT_SECRET'])
      providers[name] = {
        clientId: env[prefix + '_CLIENT_ID'],
        clientSecret: env[prefix + '_CLIENT_SECRET'],
      };
  }
  const sendMail = createMailer(env, transport);
  const linkEmail = (subject, text) =>
    sendMail
      ? ({ email, url }) => sendMail({ email, subject, text: text(url) })
      : null;
  return {
    sendEmailChange: linkEmail(
      'Confirmá tu nuevo email de impresión3D',
      (url) =>
        `Confirmá el nuevo correo de tu cuenta abriendo este enlace dentro de 30 minutos: ${url}\n\nSi no solicitaste este cambio, ignorá el mensaje.`,
    ),
    requireEmailVerification:
      env.REQUIRE_EMAIL_VERIFICATION === '1' ||
      (env.REQUIRE_EMAIL_VERIFICATION !== '0' && !!sendMail),
    sendVerification: linkEmail(
      'Confirmá tu cuenta de impresión3D',
      (url) =>
        `Confirmá tu correo y elegí tu contraseña abriendo este enlace dentro de 30 minutos: ${url}\n\nSi no solicitaste una cuenta, ignorá este mensaje.`,
    ),
    sendReset: linkEmail(
      'Recuperá tu cuenta de impresión3D',
      (url) =>
        `Recibimos una solicitud para cambiar tu contraseña. Abrí este enlace dentro de los próximos 30 minutos: ${url}\n\nSi no lo solicitaste, ignorá este correo. Tu contraseña no cambió.`,
    ),
    sendWelcome: sendMail
      ? ({ email }) =>
          sendMail({
            email,
            subject: 'Bienvenido a impresión3D',
            text: `¡Bienvenido a impresión3D!\n\nTu cuenta ya está confirmada. Gracias por registrarte.\n\nAhora podés explorar el catálogo, pedir impresiones y gestionar tus pedidos desde tu perfil.`,
          })
      : null,
    providers,
    fetch: transport,
    facebookVersion: env.FACEBOOK_GRAPH_VERSION || 'v23.0',
  };
}

export function createAccountAccess({
  webOrigin,
  services = createAccountServices(),
  authLimit,
  regenerate,
  save,
}) {
  const router = Router();
  router.use(
    googleConfirmationRouter({ services, authLimit, regenerate, save }),
  );
  router.use(
    createVerificationRouter({
      services,
      webOrigin,
      authLimit,
      regenerate,
      save,
    }),
  );
  const emailSchema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email()),
  });
  const resetSchema = z.object({
    token: z.string().regex(/^[a-f0-9]{64}$/),
    password: newPasswordSchema,
  });
  router.get('/options', (_req, res) =>
    res.json({
      verification: !!services.sendVerification,
      google: !!services.providers.google,
      facebook: !!services.providers.facebook,
      recovery: !!services.sendReset,
    }),
  );
  router.post('/forgot-password', authLimit, async (req, res) => {
    const parsed = emailSchema.safeParse(req.body);
    if (!parsed.success)
      return res.status(400).json({ message: 'Ingresá un correo válido.' });
    if (!services.sendReset)
      return res.status(503).json({
        message:
          'La recuperación por correo todavía no está disponible. Intentá más tarde.',
      });
    // Return the same response whether an address exists, has social access, or mail delivery fails.
    const token = randomBytes(32).toString('hex');
    const user = await User.findOneAndUpdate(
      {
        email: parsed.data.email,
        passwordHash: { $type: 'string' },
        $or: [
          { resetRequestedAt: { $lt: new Date(Date.now() - 60000) } },
          { resetRequestedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          resetTokenHash: hash(token),
          resetExpiresAt: new Date(Date.now() + 30 * 60000),
          resetRequestedAt: new Date(),
        },
      },
    );
    if (user) {
      try {
        const status = await services.sendReset({
          email: user.email,
          url: webOrigin + '/login#reset=' + token,
        });
        console.info(JSON.stringify({
          event: 'password_reset_delivery_accepted',
          requestId: req.requestId,
          ...(Number.isInteger(status) && status >= 200 && status < 300
            ? { providerStatus: status }
            : {}),
        }));
      } catch (error) {
        const kind = error instanceof MailDeliveryError ? error.kind : 'unexpected_error';
        const status = error instanceof MailDeliveryError ? error.status : undefined;
        console.error(JSON.stringify({
          event: 'password_reset_delivery_failed',
          requestId: req.requestId,
          kind,
          ...(Number.isInteger(status) && status >= 300 && status <= 599
            ? { providerStatus: status }
            : {}),
        }));
      }
    }
    res.json({
      message:
        'Si el correo corresponde a una cuenta con contraseña, recibirás un enlace para recuperarla. Revisá también la carpeta de spam.',
    });
  });
  router.post('/reset-password', authLimit, async (req, res) => {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success)
      return res.status(400).json({
        message: parsed.error.issues[0].path.includes('password')
          ? parsed.error.issues[0].message
          : 'Enlace inválido. Solicitá uno nuevo.',
      });
    const passwordHash = await hashPassword(parsed.data.password);
    const user = await User.findOneAndUpdate(
      {
        resetTokenHash: hash(parsed.data.token),
        resetExpiresAt: { $gt: new Date() },
      },
      {
        $set: {
          passwordHash,
          emailVerifiedAt: new Date(),
          verificationRequired: false,
        },
        $unset: {
          resetTokenHash: 1,
          resetExpiresAt: 1,
          verificationTokenHash: 1,
          verificationExpiresAt: 1,
          pendingEmail: 1,
          emailChangeTokenHash: 1,
          emailChangeExpiresAt: 1,
        },
        $inc: { authVersion: 1 },
      },
    );
    if (!user)
      return res.status(400).json({
        message: 'El enlace venció o ya fue utilizado. Solicitá uno nuevo.',
      });
    await regenerate(req);
    await save(req);
    res.json({
      message:
        'Cambiaste tu contraseña. Iniciá sesión con tu nueva contraseña.',
    });
  });
  router.get('/oauth-return.js', (_req, res) => {
    res
      .type('application/javascript')
      .send(
        "const u = new URL(location.href); u.searchParams.set('returnCheck', '1'); location.replace(u.pathname + u.search);",
      );
  });
  router.get('/reauth-popup.js', (_req, res) => {
    res.type('application/javascript').send('window.close();');
  });
  router.get('/:provider/start', authLimit, async (req, res) => {
    const provider = req.params.provider;
    const config =
      Object.hasOwn(services.providers, provider) &&
      services.providers[provider];
    if (!config) return res.redirect('/login?authError=unavailable');
    let googleConfirmation;
    if (req.query.confirmGoogle === '1') {
      const user = await googleConfirmationUser(req);
      if (
        provider !== 'facebook' ||
        !user ||
        !(await SocialIdentity.exists({ provider, userId: user._id }))
      )
        return res.redirect('/login?googleConfirmError=expired');
      googleConfirmation = req.session.googleSignIn;
    } else if (provider === 'google') {
      delete req.session.googleSignIn;
    }
    let facebookLink;
    if (provider === 'facebook' && req.query.linkFacebook === '1') {
      const ticket = req.session.facebookLink;
      delete req.session.facebookLink;
      delete req.session.facebookLinkReview;
      await save(req);
      if (!ticket || ticket.expires <= Date.now() ||
          ticket.userId !== req.session.userId ||
          ticket.authVersion !== (req.session.authVersion || 0))
        return res.redirect('/perfil?facebookLink=expired');
      facebookLink = ticket;
    }
    let linkAccount;
    if (req.query.link === '1') {
      const ticket = req.session.googleLink;
      delete req.session.googleLink;
      await save(req);
      if (
        provider !== 'google' ||
        !ticket ||
        ticket.expires < Date.now() ||
        ticket.userId !== req.session.userId ||
        ticket.authVersion !== (req.session.authVersion || 0)
      )
        return res.redirect('/perfil?googleLink=expired');
      linkAccount = ticket;
    }
    const state = randomBytes(32).toString('hex'),
      verifier = randomBytes(32).toString('base64url');
    req.session.oauth = {
      provider,
      state,
      verifier,
      expires: Date.now() + 10 * 60000,
      attemptId: req.requestId,
      linkAccount,
      facebookLink,
      googleConfirmation,
      popup:
        req.query.popup === '1' &&
        req.query.reauthenticate === '1' &&
        !!req.session.userId,
      returnToProfile: req.query.returnTo === 'profile',
      expectedUserId:
        req.query.reauthenticate === '1' ? req.session.userId : undefined,
    };
    await save(req);
    const redirectUri = webOrigin + '/api/auth/' + provider + '/callback';
    const url = new URL(
      provider === 'google'
        ? 'https://accounts.google.com/o/oauth2/v2/auth'
        : `https://www.facebook.com/${services.facebookVersion}/dialog/oauth`,
    );
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope:
        provider === 'google' ? 'openid email profile' : 'email,public_profile',
      state,
    });
    if (provider === 'facebook' && req.query.rerequest === '1')
      url.searchParams.set('auth_type', 'rerequest');
    if (provider === 'google') {
      if (linkAccount) url.searchParams.set('prompt', 'select_account');
      url.searchParams.set(
        'code_challenge',
        createHash('sha256').update(verifier).digest('base64url'),
      );
      url.searchParams.set('code_challenge_method', 'S256');
    }
    res.redirect(url.href);
  });
  router.get('/:provider/callback', authLimit, async (req, res) => {
    const provider = req.params.provider,
      pending = req.session.oauth;
    // Some mobile consent flows omit the session cookie on the cross-site return.
    // Do not save an empty session and replace the original cookie before a same-site check.
    if (!pending && req.query.returnCheck !== '1') {
      res.set('Referrer-Policy', 'no-referrer');
      return res
        .type('html')
        .send(
          '<!doctype html><html lang="es"><meta charset="utf-8"><title>Mundo 3D</title><body><p>Comprobando el regreso a Mundo 3D…</p><script src="/api/auth/oauth-return.js"></script></body></html>',
        );
    }
    const finish = (destination) => {
      if (pending?.facebookLink)
        return res.redirect(
          destination.startsWith('/perfil?facebookLink=')
            ? destination
            : '/perfil?facebookLink=' +
                (destination === '/login?authError=cancelled' ? 'cancelled' : 'error'),
        );
      if (pending?.googleConfirmation && destination !== '/')
        return res.redirect(
          destination.startsWith('/login?googleConfirmError=')
            ? destination
            : '/login?googleConfirmError=' +
                (destination.startsWith('/login?authError=cancelled')
                  ? 'cancelled'
                  : 'provider'),
        );
      if (
        pending?.linkAccount &&
        !destination.startsWith('/perfil?googleLink=')
      )
        return res.redirect(
          '/perfil?googleLink=' +
            (destination.startsWith('/login?authError=cancelled')
              ? 'cancelled'
              : 'error'),
        );
      if (!pending?.popup)
        return res.redirect(
          ['/login?authError=provider', '/login?authError=cancelled'].includes(
            destination,
          )
            ? destination + '&authRef=' + req.requestId
            : destination,
        );
      return res
        .type('html')
        .send(
          '<!doctype html><html lang="es"><meta charset="utf-8"><title>Mundo 3D</title><body><p>Podés cerrar esta ventana y volver a Mundo 3D.</p><script src="/api/auth/reauth-popup.js"></script></body></html>',
        );
    };
    delete req.session.oauth;
    await save(req);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const started = Date.now();
    const report = (stage, reason, extra = {}) =>
      console.warn(
        JSON.stringify({
          event: 'oauth_access_failed',
          provider: ['google', 'facebook'].includes(provider)
            ? provider
            : 'unknown',
          requestId: req.requestId,
          attemptId: pending?.attemptId,
          stage,
          reason,
          durationMs: Date.now() - started,
          ...extra,
        }),
      );
    if (
      !pending ||
      pending.provider !== provider ||
      pending.expires < Date.now() ||
      Buffer.byteLength(state) !== Buffer.byteLength(pending.state) ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state)) ||
      typeof req.query.code !== 'string' ||
      req.query.code.length > 4096 ||
      req.query.error
    ) {
      report(
        'state',
        req.query.error
          ? 'provider_cancelled'
          : !pending
            ? 'missing_session'
            : pending.expires < Date.now()
              ? 'expired'
              : pending.provider !== provider
                ? 'provider_mismatch'
                : 'invalid_callback',
      );
      return finish('/login?authError=cancelled');
    }
    let stage = 'configuration',
      upstreamStatus;
    try {
      const config = services.providers[provider];
      if (!config) throw new Error('unavailable');
      const redirectUri = webOrigin + '/api/auth/' + provider + '/callback';
      const body = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectUri,
        code: req.query.code,
        grant_type: 'authorization_code',
      });
      if (provider === 'google') body.set('code_verifier', pending.verifier);
      stage = 'exchange';
      const exchange = await services.fetch(
        provider === 'google'
          ? 'https://oauth2.googleapis.com/token'
          : `https://graph.facebook.com/${services.facebookVersion}/oauth/access_token`,
        { method: 'POST', body, signal: AbortSignal.timeout(10000) },
      );
      upstreamStatus = exchange.status;
      if (!exchange.ok) throw new Error('exchange');
      const tokens = await exchange.json();
      if (typeof tokens.access_token !== 'string') throw new Error('token');
      const profileUrl = new URL(
        provider === 'google'
          ? 'https://openidconnect.googleapis.com/v1/userinfo'
          : `https://graph.facebook.com/${services.facebookVersion}/me`,
      );
      if (provider === 'facebook') {
        profileUrl.searchParams.set('fields', 'id,name,email');
        profileUrl.searchParams.set(
          'appsecret_proof',
          createHmac('sha256', config.clientSecret)
            .update(tokens.access_token)
            .digest('hex'),
        );
      }
      stage = 'profile';
      upstreamStatus = undefined;
      const response = await services.fetch(profileUrl.href, {
        headers: { Authorization: 'Bearer ' + tokens.access_token },
        signal: AbortSignal.timeout(10000),
      });
      upstreamStatus = response.status;
      if (!response.ok) throw new Error('profile');
      const profile = await response.json();
      const subject = provider === 'google' ? profile.sub : profile.id;
      if (typeof subject !== 'string' || !subject || subject.length > 255)
        throw new Error('subject');
      stage = 'account';
      upstreamStatus = undefined;
      const identity = await SocialIdentity.findOne({ provider, subject });
      if (pending.facebookLink) {
        const link = pending.facebookLink;
        const owner = await User.findById(link.userId).select('+authVersion +passwordHash');
        if (!owner?.active || owner.role !== 'customer' || !owner.passwordHash ||
            link.expires <= Date.now() || req.session.userId !== link.userId ||
            (req.session.authVersion || 0) !== link.authVersion ||
            (owner.authVersion || 0) !== link.authVersion)
          return finish('/perfil?facebookLink=expired');
        if (identity || await SocialIdentity.exists({ provider, userId: owner._id }))
          return finish('/perfil?facebookLink=conflict');
        const parsed = emailSchema.safeParse({ email: profile.email });
        req.session.facebookLinkReview = {
          ...link,
          subject,
          name: typeof profile.name === 'string' ? profile.name.trim().slice(0, 80) : '',
          email: parsed.success ? parsed.data.email : null,
          nonce: randomBytes(32).toString('hex'),
        };
        await save(req);
        return finish('/perfil?facebookLink=confirm');
      }
      if (pending.googleConfirmation) {
        const owner = await googleConfirmationUser(
          req,
          pending.googleConfirmation,
        );
        if (!owner) return finish('/login?googleConfirmError=expired');
        if (!identity || String(identity.userId) !== String(owner._id))
          return finish('/login?googleConfirmError=mismatch');
        if (
          !(await completeGoogleSignIn(req, owner, pending.googleConfirmation, {
            regenerate,
            save,
          }))
        )
          return finish('/login?googleConfirmError=expired');
        return finish('/');
      }
      if (pending.linkAccount) {
        const link = pending.linkAccount;
        const owner = await User.findById(link.userId).select('+authVersion');
        if (
          provider !== 'google' ||
          !owner ||
          link.expires < Date.now() ||
          req.session.userId !== link.userId ||
          (req.session.authVersion || 0) !== link.authVersion ||
          (owner.authVersion || 0) !== link.authVersion
        )
          return finish('/perfil?googleLink=expired');
        const parsed = emailSchema.safeParse({ email: profile.email });
        if (
          !parsed.success ||
          profile.email_verified !== true ||
          parsed.data.email !== owner.email
        )
          return finish('/perfil?googleLink=mismatch');
        if (
          (identity && String(identity.userId) !== link.userId) ||
          (await SocialIdentity.exists({
            userId: owner._id,
            provider: 'google',
            subject: { $ne: subject },
          }))
        )
          return finish('/perfil?googleLink=conflict');
        try {
          if (!identity)
            await SocialIdentity.create({
              provider,
              subject,
              userId: owner._id,
            });
        } catch (error) {
          if (error.code === 11000)
            return finish('/perfil?googleLink=conflict');
          throw error;
        }
        // Explicit linking proves the existing account first, then Google. It
        // never merges accounts, changes roles, or uses email alone as proof.
        await regenerate(req);
        req.session.userId = String(owner._id);
        req.session.authVersion = owner.authVersion || 0;
        req.session.reauthenticatedAt = Date.now();
        await save(req);
        return finish('/perfil?googleLink=linked');
      }
      let user =
        identity &&
        (await User.findById(identity.userId).select('+authVersion'));
      if (!user) {
        if (identity) throw new Error('identity_without_account');
        if (pending.expectedUserId) return finish('/login?authError=existing');
        const parsed = emailSchema.safeParse({ email: profile.email });
        if (
          provider === 'google' &&
          (!parsed.success || profile.email_verified !== true)
        )
          return finish('/login?authError=email');
        // Never link by matching email: that could let a different identity take over an existing account.
        const existingUser =
          parsed.success &&
          (await User.findOne({ email: parsed.data.email }).select(
            '+authVersion',
          ));
        if (existingUser) {
          if (provider !== 'google') return finish('/login?authError=existing');
          await regenerate(req);
          req.session.googleSignIn = {
            nonce: randomBytes(32).toString('hex'),
            userId: String(existingUser._id),
            authVersion: existingUser.authVersion || 0,
            email: parsed.data.email,
            subject,
            expires: Date.now() + 5 * 60000,
          };
          await save(req);
          return finish('/login?confirmGoogle=1');
        }
        user = await User.create({
          name:
            typeof profile.name === 'string'
              ? profile.name.trim().slice(0, 80) || 'Cliente'
              : 'Cliente',
          ...(parsed.success ? { email: parsed.data.email } : {}),
          role: 'customer',
          ...(provider === 'google' ? { emailVerifiedAt: new Date() } : {}),
        });
        try {
          await SocialIdentity.create({ provider, subject, userId: user._id });
        } catch (error) {
          await User.deleteOne({ _id: user._id });
          if (error.code !== 11000) throw error;
          // Concurrent first logins must resolve to the one identity that won the unique index.
          const existing = await SocialIdentity.findOne({ provider, subject });
          user =
            existing &&
            (await User.findById(existing.userId).select('+authVersion'));
          if (!user) throw error;
        }
      }
      // Al iniciar sesión con Facebook, guardá el correo del perfil en la
      // cuenta del sitio cuando todavía no tenga uno asignado.
      if (
        provider === 'facebook' &&
        !user.email &&
        typeof profile.email === 'string'
      ) {
        const parsedEmail = emailSchema.safeParse({ email: profile.email });
        if (parsedEmail.success) {
          try {
            await User.findByIdAndUpdate(user._id, {
              $set: { email: parsedEmail.data.email },
            });
            user.email = parsedEmail.data.email;
          } catch (error) {
            // El correo ya lo usa otra cuenta: no lo forzamos, seguimos con la sesión.
            if (error.code !== 11000) throw error;
          }
        }
      }
      if (pending.expectedUserId && pending.expectedUserId !== String(user._id))
        return finish('/login?authError=existing');
      stage = 'session';
      await regenerate(req);
      req.session.reauthenticatedAt = Date.now();
      req.session.userId = String(user._id);
      req.session.authVersion = user.authVersion || 0;
      await save(req);
      finish(pending.returnToProfile ? '/perfil' : '/');
    } catch (error) {
      const known = [
        'unavailable',
        'exchange',
        'token',
        'profile',
        'subject',
        'identity_without_account',
      ];
      report(
        stage,
        known.includes(error.message) ? error.message : 'operation_failed',
        {
          ...(Number.isInteger(upstreamStatus) ? { upstreamStatus } : {}),
          errorType: [
            'TimeoutError',
            'AbortError',
            'MongoServerError',
            'SyntaxError',
          ].includes(error.name)
            ? error.name
            : 'Error',
        },
      );
      finish('/login?authError=provider');
    }
  });
  return router;
}
