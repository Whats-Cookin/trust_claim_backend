import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { isBlocked } from './blockedUsers';
import { requireSecret } from './secrets';
import type { Prisma } from '@prisma/client';
import type { Answering } from './requests';

export interface AuthRequest extends Request {
  user?: {
    id: string;
    email?: string;
    did?: string;  // DID for wallet-authenticated users
    via?: string;  // How they proved who they are at sign-in (see LoginVia)
  };
  /** Set by our own route handlers when the claim answers a request link. */
  answering?: Answering;
  /** Set by the internal route alone: this server makes the claim itself. */
  asServer?: boolean;
  /** Set by our own route handlers when files were made for the claim first: the id in them, and the files, whose hashes are signed with it. */
  prepared?: { claimId: number; evidence: Omit<Prisma.ImageCreateManyInput, 'claimId'>[] };
}

// Simple JWT verification middleware
export function verifyToken(req: AuthRequest, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }
  
  try {
    const decoded = jwt.verify(token, requireSecret('ACCESS_SECRET')) as any;
    if (decoded.type !== 'access') throw new Error('not an access token');
    if (isBlocked(decoded.userId || decoded.id)) return res.status(401).json({ error: 'Invalid token' });
    req.user = {
      id: decoded.userId || decoded.id,
      email: decoded.email,
      did: decoded.did,  // Preserve DID for wallet-authenticated users
      via: decoded.via
    };
  } catch (error) {
    if ((error as any).name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'jwt expired' });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
  return next();
}

// Like verifyToken but doesn't reject when no token provided.
// Sets req.user if token exists, continues without it if not.
export function optionalToken(req: AuthRequest, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split(' ')[1];

  if (!token) {
    return next();
  }

  try {
    const decoded = jwt.verify(token, requireSecret('ACCESS_SECRET')) as any;
    if (decoded.type !== 'access') throw new Error('not an access token');
    if (isBlocked(decoded.userId || decoded.id)) return res.status(401).json({ error: 'Invalid token' });
    req.user = {
      id: decoded.userId || decoded.id,
      email: decoded.email,
      did: decoded.did,
      via: decoded.via
    };
  } catch (error) {
    if ((error as any).name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'jwt expired' });
    }
    // Invalid token — continue without auth rather than blocking
  }
  return next();
}

// Generate user URI
export function getUserUri(userId: string): string {
  return `${process.env.BASE_URL || 'https://linkedtrust.us'}/users/${userId}`;
}
