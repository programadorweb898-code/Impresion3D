import { Router } from 'express';
import { cartItemsSchema } from '@impresion3d/shared';
import { z } from 'zod';
import { User } from './models.js';

const cartUpdate = z.strictObject({
  owner: z.string(),
  version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  items: cartItemsSchema,
});

export function accountCartRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    const user = await User.findById(req.user._id).select('+cartItems +cartVersion').lean();
    if (!user) return res.sendStatus(401);
    res.set('Cache-Control', 'no-store').json({
      owner: String(user._id),
      version: user.cartVersion ?? 0,
      items: user.cartItems ?? [],
    });
  });

  router.put('/', async (req, res) => {
    const parsed = cartUpdate.safeParse(req.body);
    if (!parsed.success)
      return res.status(400).json({ message: 'Revisá los productos y las cantidades del carrito.' });

    const { owner, version, items } = parsed.data;
    if (owner !== String(req.user._id))
      return res.status(409).json({ message: 'Tu sesión cambió. Volvé a intentar.' });
    const filter = {
      _id: req.user._id,
      ...(version ? { cartVersion: version } : { cartVersion: { $exists: false } }),
    };
    const result = await User.updateOne(filter, {
      $set: { cartItems: items, cartVersion: version + 1 },
    }, { timestamps: false });
    if (!result.matchedCount)
      return res.status(409).json({
        code: 'CART_CHANGED',
        message: 'Tu carrito cambió en otro dispositivo. Volvé a intentar.',
      });

    res.json({ version: version + 1, items });
  });

  return router;
}
