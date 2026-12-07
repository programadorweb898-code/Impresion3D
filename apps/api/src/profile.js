import { newPasswordSchema } from '@impresion3d/shared';
import { hashPassword } from './passwords.js';
import { validate } from './http-validation.js';
import { Router } from 'express';
import { z } from 'zod';
import argon2 from 'argon2';
import { randomBytes, createHash } from 'node:crypto';
import { User, SocialIdentity } from './models.js';
import { createAccountServices } from './account-access.js';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const email = z.string().trim().toLowerCase().pipe(z.email());
export function createProfileRouter({
  services = createAccountServices(),
  webOrigin,
  authLimit,
  save,
  regenerate,
}) {
  const router = Router();
  const summary = async (user) => ({
    id: String(user._id),
    name: user.name,
    email: user.email || null,
    canUpdateEmail: !!services.sendEmailChange,
    canLinkFacebook: !!services.providers.facebook && !!user.passwordHash && user.role === 'customer',
    canLinkGoogle: !!services.providers.google && !!user.email,
    role: user.role,
    hasPassword: !!user.passwordHash,
    providers: (
      await SocialIdentity.find({ userId: user._id }).select('provider').lean()
    ).map((x) => x.provider),
  });
  const confirmIdentity = async (req, res, next) => {
    const user = await User.findById(req.user._id).select(
      '+passwordHash +authVersion',
    );
    if (!user || (user.authVersion || 0) !== (req.session.authVersion || 0))
      return res.status(401).json({ message: 'Iniciá sesión nuevamente.' });
    if (user.passwordHash) {
      if (
        !req.body.currentPassword ||
        !(await argon2.verify(user.passwordHash, req.body.currentPassword))
      )
        return res
          .status(400)
          .json({ message: 'La contraseña actual no es correcta.' });
    } else if (
      !req.session.reauthenticatedAt ||
      Date.now() - req.session.reauthenticatedAt > 5 * 60000
    )
      return res.status(403).json({
        code: 'REAUTH_REQUIRED',
        message:
          'Confirmá tu identidad con Google o Facebook antes de continuar.',
      });
    req.profileUser = user;
    next();
  };
  const renew = async (req, user) => {
    await regenerate(req);
    req.session.userId = String(user._id);
    req.session.authVersion = user.authVersion || 0;
    await save(req);
  };
  const facebookReview = (req) => {
    const review = req.session.facebookLinkReview;
    return review && review.expires > Date.now() &&
      review.userId === req.session.userId &&
      review.authVersion === (req.session.authVersion || 0)
      ? review
      : null;
  };
  router.get('/', async (req, res) =>
    res.json({
      ...(await summary(
        await User.findById(req.user._id).select('+passwordHash'),
      )),
      facebookLinkReview: (() => {
        const review = facebookReview(req);
        return review ? { name: review.name, email: review.email, nonce: review.nonce } : null;
      })(),
      reauthenticatedUntil: (req.session.reauthenticatedAt || 0) + 5 * 60000,
    }),
  );
  router.patch(
    '/',
    validate(z.object({ name: z.string().trim().min(2).max(80) }).strict()),
    async (req, res) => {
      const user = await User.findOneAndUpdate(
        { _id: req.user._id, authVersion: req.user.authVersion || 0 },
        { $set: { name: req.body.name } },
        { new: true },
      ).select('+passwordHash');
      // Accounts created before authVersion was introduced have no field in MongoDB.
      if (!user) {
        const old = await User.findOneAndUpdate(
          { _id: req.user._id, authVersion: { $exists: false } },
          { $set: { name: req.body.name } },
          { new: true },
        ).select('+passwordHash');
        if (old) return res.json(await summary(old));
        return res
          .status(409)
          .json({ message: 'Tu cuenta cambió. Volvé a iniciar sesión.' });
      }
      res.json(await summary(user));
    },
  );
  router.post(
    '/facebook-link',
    authLimit,
    validate(z.object({ currentPassword: z.string().min(1).max(128) }).strict()),
    confirmIdentity,
    async (req, res) => {
      const user = req.profileUser;
      if (!services.providers.facebook || !user.active || !user.passwordHash || user.role !== 'customer')
        return res.status(403).json({ message: 'La vinculación con Facebook no está disponible para esta cuenta.' });
      if (await SocialIdentity.exists({ provider: 'facebook', userId: user._id }))
        return res.status(409).json({ message: 'Tu cuenta ya tiene Facebook vinculado.' });
      delete req.session.facebookLinkReview;
      req.session.facebookLink = {
        userId: String(user._id),
        authVersion: user.authVersion || 0,
        expires: Date.now() + 5 * 60000,
      };
      await save(req);
      res.json({ url: '/api/auth/facebook/start?linkFacebook=1' });
    },
  );
  router.post('/facebook-link/cancel', authLimit, async (req, res) => {
    delete req.session.facebookLink;
    delete req.session.facebookLinkReview;
    await save(req);
    res.json({ message: 'Vinculación cancelada.', user: await summary(req.user) });
  });
  router.post(
    '/facebook-link/confirm',
    authLimit,
    validate(z.object({ nonce: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
    async (req, res) => {
      const review = facebookReview(req);
      if (!review || review.nonce !== req.body.nonce)
        return res.status(400).json({ message: 'La confirmación venció. Volvé a iniciar la vinculación.' });
      delete req.session.facebookLinkReview;
      await save(req);
      const owner = await User.findById(review.userId).select('+authVersion +passwordHash');
      if (!owner?.active || owner.role !== 'customer' || !owner.passwordHash ||
          (owner.authVersion || 0) !== review.authVersion || review.expires <= Date.now())
        return res.status(409).json({ message: 'Tu cuenta cambió. Volvé a iniciar sesión.' });
      try {
        await SocialIdentity.create({ provider: 'facebook', subject: review.subject, userId: owner._id });
      } catch (error) {
        if (error.code !== 11000) throw error;
        return res.status(409).json({ message: 'Ese perfil de Facebook ya está vinculado, o tu cuenta ya tiene otro. No se unieron cuentas.' });
      }
      res.json({ message: 'Facebook vinculado. Ya podés ingresar con Facebook o con tu contraseña.', user: await summary(owner) });
    },
  );
  router.post(
    '/google-link',
    authLimit,
    validate(
      z.object({ currentPassword: z.string().max(128).optional() }).strict(),
    ),
    confirmIdentity,
    async (req, res) => {
      if (!services.providers.google || !req.profileUser.email)
        return res
          .status(400)
          .json({ message: 'Google requiere un correo agregado a tu cuenta.' });
      if (
        await SocialIdentity.exists({
          userId: req.user._id,
          provider: 'google',
        })
      )
        return res
          .status(409)
          .json({ message: 'Tu cuenta ya tiene Google vinculado.' });
      req.session.googleLink = {
        userId: String(req.profileUser._id),
        authVersion: req.profileUser.authVersion || 0,
        expires: Date.now() + 5 * 60000,
      };
      await save(req);
      res.json({ url: '/api/auth/google/start?link=1' });
    },
  );
  router.post(
    '/password',
    authLimit,
    validate(
      z
        .object({
          currentPassword: z.string().max(128).optional(),
          password: newPasswordSchema,
        })
        .strict(),
    ),
    confirmIdentity,
    async (req, res) => {
      if (!req.profileUser.email)
        return res.status(400).json({
          code: 'EMAIL_REQUIRED',
          message:
            'Agregá y confirmá un correo antes de crear una contraseña. Podés seguir ingresando con Facebook.',
        });
      const passwordHash = await hashPassword(req.body.password);
      const version = req.profileUser.authVersion || 0;
      const user = await User.findOneAndUpdate(
        {
          _id: req.user._id,
          $or: [
            { authVersion: version },
            ...(version === 0 ? [{ authVersion: { $exists: false } }] : []),
          ],
        },
        {
          $set: { passwordHash },
          $unset: {
            resetTokenHash: 1,
            resetExpiresAt: 1,
            pendingEmail: 1,
            emailChangeTokenHash: 1,
            emailChangeExpiresAt: 1,
          },
          $inc: { authVersion: 1 },
        },
        { new: true },
      ).select('+authVersion +passwordHash');
      if (!user)
        return res
          .status(409)
          .json({ message: 'Tu cuenta cambió. Volvé a iniciar sesión.' });
      await renew(req, user);
      res.json({
        user: await summary(user),
        message: 'Contraseña actualizada. Cerramos tus otras sesiones.',
      });
    },
  );
  router.post(
    '/email',
    authLimit,
    validate(
      z
        .object({ email, currentPassword: z.string().max(128).optional() })
        .strict(),
    ),
    confirmIdentity,
    async (req, res) => {
      if (req.body.email === req.profileUser.email)
        return res
          .status(400)
          .json({ message: 'Ingresá un correo diferente al actual.' });
      if (!services.sendEmailChange)
        return res.status(503).json({
          message:
            'Para agregar o cambiar el email hay que confirmarlo. El envío de correos todavía no está disponible.',
        });
      if (await User.exists({ email: req.body.email }))
        return res
          .status(409)
          .json({ message: 'No se puede usar ese correo. Elegí otro.' });
      const token = randomBytes(32).toString('hex'),
        hash = digest(token),
        version = req.profileUser.authVersion || 0;
      const stored = await User.findOneAndUpdate(
        {
          _id: req.user._id,
          $and: [
            {
              $or: [
                { authVersion: version },
                ...(version === 0 ? [{ authVersion: { $exists: false } }] : []),
              ],
            },
            {
              $or: [
                { emailChangeRequestedAt: { $exists: false } },
                {
                  emailChangeRequestedAt: { $lt: new Date(Date.now() - 60000) },
                },
              ],
            },
          ],
        },
        {
          $set: {
            pendingEmail: req.body.email,
            emailChangeTokenHash: hash,
            emailChangeExpiresAt: new Date(Date.now() + 30 * 60000),
            emailChangeRequestedAt: new Date(),
          },
        },
      );
      if (!stored)
        return res.status(429).json({
          message:
            'Esperá un minuto antes de solicitar otro cambio o volvé a iniciar sesión.',
        });
      try {
        await services.sendEmailChange({
          email: req.body.email,
          url: webOrigin + '/perfil#email=' + token,
        });
      } catch {
        await User.updateOne(
          { _id: req.user._id, emailChangeTokenHash: hash },
          {
            $unset: {
              pendingEmail: 1,
              emailChangeTokenHash: 1,
              emailChangeExpiresAt: 1,
            },
          },
        );
        return res.status(502).json({
          message:
            'No pudimos enviar la confirmación. Volvé a intentarlo más tarde.',
        });
      }
      res.json({
        message:
          'Enviamos un enlace al nuevo correo. Confirmalo para asociar esa dirección a tu cuenta.',
      });
    },
  );
  router.post(
    '/email/confirm',
    authLimit,
    validate(z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
    async (req, res) => {
      const hash = digest(req.body.token),
        pending = await User.findOne({
          _id: req.user._id,
          emailChangeTokenHash: hash,
          emailChangeExpiresAt: { $gt: new Date() },
        }).select('+pendingEmail');
      if (!pending)
        return res.status(400).json({
          message:
            'El enlace venció o ya fue utilizado. Solicitá un nuevo cambio de email.',
        });
      let user;
      try {
        user = await User.findOneAndUpdate(
          {
            _id: req.user._id,
            emailChangeTokenHash: hash,
            emailChangeExpiresAt: { $gt: new Date() },
          },
          {
            $set: {
              email: pending.pendingEmail,
              emailVerifiedAt: new Date(),
              verificationRequired: false,
            },
            $unset: {
              pendingEmail: 1,
              emailChangeTokenHash: 1,
              emailChangeExpiresAt: 1,
              resetTokenHash: 1,
              resetExpiresAt: 1,
              verificationTokenHash: 1,
              verificationExpiresAt: 1,
            },
            $inc: { authVersion: 1 },
          },
          { new: true },
        ).select('+authVersion +passwordHash');
      } catch (error) {
        if (error.code === 11000)
          return res.status(409).json({
            message:
              'Ese correo ya no está disponible. Solicitá el cambio a otro.',
          });
        throw error;
      }
      if (!user)
        return res.status(400).json({ message: 'El enlace ya fue utilizado.' });
      await renew(req, user);
      res.json({
        user: await summary(user),
        message: user.passwordHash
          ? 'Email actualizado. Usá tu nuevo correo para ingresar.'
          : 'Correo confirmado. Podés crear una contraseña desde tu perfil o seguir ingresando con tu proveedor.',
      });
    },
  );
  router.post(
    '/deactivate',
    authLimit,
    async (req, res) => {
      const user = await User.findOneAndUpdate(
        { _id: req.user._id },
        { $set: { active: false } },
        { new: true },
      ).select('+passwordHash +authVersion');
      if (!user)
        return res.status(404).json({ message: 'Cuenta no encontrada.' });
      // Cerrar la sesión activa al darse de baja.
      await regenerate(req);
      req.session.userId = undefined;
      await save(req);
      res.json({ message: 'Tu cuenta fue dada de baja. Tus datos se conservan.' });
    },
  );
  return router;
}
