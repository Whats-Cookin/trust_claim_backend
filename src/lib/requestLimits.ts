// Limits for whoever holds a request link. A class or a meetup answers from one address, so
// what counts is the person and the link; the address only has a wide ceiling.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { prisma } from './prisma';
import { clientIp, overLimit } from './rateLimit';
import { hashKey, KEY_HEADER, keyHash } from './requests';
import { viewNamed } from '../views';

/** The request's token, when it is not in the path. */
export const TOKEN_HEADER = 'x-lt-request-token';

interface Holder { signer: string; link: number }

/** The person and the link behind a call, or null when it carries no open request link. */
async function holderOf(req: Request): Promise<Holder | null> {
  const signer = keyHash(req.headers[KEY_HEADER]);
  const token = req.params.token || req.headers[TOKEN_HEADER];
  if (typeof token === 'string' && token.length <= 64) {
    const request = await prisma.testimonialRequest.findUnique({ where: { tokenHash: hashKey(token) }, select: { id: true, view: true, expiresAt: true } });
    if (request && viewNamed(request.view) && (!request.expiresAt || request.expiresAt > new Date())) {
      return { signer: signer ?? clientIp(req), link: request.id };
    }
  }
  const answer = signer ? await prisma.requestAnswer.findFirst({ where: { signerKeyHash: signer, addsTo: null }, select: { requestId: true } }) : null;
  return answer ? { signer: signer!, link: answer.requestId } : null;
}

/** `max` calls in each window for one signer, one link and one address. Without a link, `otherwise` decides. */
export function requestLimit(name: string, max: { signer: number; link: number; address: number }, windowMs: number, otherwise: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    holderOf(req)
      .then((holder) => {
        if (!holder) return otherwise(req, res, next);
        const seconds =
          overLimit(`${name}-signer:${holder.signer}`, max.signer, windowMs) ??
          overLimit(`${name}-link:${holder.link}`, max.link, windowMs) ??
          overLimit(`${name}-address:${clientIp(req)}`, max.address, windowMs);
        if (seconds === null) return next();
        return res.set('Retry-After', String(seconds)).status(429).json({ error: 'Too many requests, please wait a moment' });
      })
      .catch(next);
  };
}
