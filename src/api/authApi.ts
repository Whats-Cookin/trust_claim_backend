import crypto from 'crypto';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { prisma } from '../lib/prisma';
import { findUserByEmail } from '../lib/userEmail';
import { takeOwnershipByVerifiedEmail } from '../lib/emailProof';
import { recordProvenDid, custodialDidDocument } from '../lib/userIdentity';
import bcrypt from 'bcryptjs';
import { generateVerificationToken } from './linkedin/verifyProfile';
import { AtprotoOAuth } from '../services/atprotoOAuth';
import { isBlocked } from '../lib/blockedUsers';
import { requireSecret } from '../lib/secrets';
import { normalizeAddress, issueWalletChallenge, verifyWalletChallenge } from '../lib/walletAuth';

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
// Read at use: dotenv loads after module imports are evaluated.
const ACCESS_SECRET = () => requireSecret('ACCESS_SECRET');
// bcrypt hash of a random string, compared when no account matches.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
// Read at use: dotenv loads after module imports are evaluated.
const REFRESH_SECRET = () => requireSecret('REFRESH_SECRET');

// How the person proved who they are at sign-in. It rides in the session token so
// anything they sign later can record what the server actually witnessed.
export type LoginVia =
  | 'google-oauth' | 'github-oauth' | 'linkedin-oauth' | 'bluesky-oauth'
  | 'password' | 'ethereum-signature';

function generateTokens(userId: number, via: LoginVia, did?: string) {
  if (isBlocked(userId)) throw new Error(`Account ${userId} is blocked`);
  const accessToken = jwt.sign(
    { userId: userId.toString(), type: 'access', did, via },
    ACCESS_SECRET(),
    { expiresIn: '1h' },
  );

  const refreshToken = jwt.sign(
    { userId: userId.toString(), type: 'refresh', did, via },
    REFRESH_SECRET(),
    { expiresIn: '7d' },
  );

  return { accessToken, refreshToken };
}

// Google OAuth login - supports both ID token and authorization code
export async function googleAuth(req: Request, res: Response): Promise<Response | void> {
  try {
    const { googleAuthCode, code, idToken } = req.body;

    let payload;

    // Support both flows:
    // 1. ID token from Google Sign-In (googleAuthCode or idToken)
    // 2. Authorization code from OAuth flow (code)

    if (googleAuthCode || idToken) {
      // Google Sign-In flow - we have an ID token
      const tokenToVerify = googleAuthCode || idToken;

      try {
        const ticket = await googleClient.verifyIdToken({
          idToken: tokenToVerify,
          audience: [process.env.GOOGLE_CLIENT_ID ?? '', process.env.ALLOWED_CLIENT_ID_2 ?? ''],
        });

        payload = ticket.getPayload();
        if (!payload) {
          return res.status(401).json({ error: 'Invalid Google token' });
        }
      } catch (error) {
        console.error('Token verification error:', error);
        return res.status(401).json({ error: 'Invalid Google token' });
      }
    } else if (code) {
      // OAuth 2.0 authorization code flow
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/auth/google/callback',
          grant_type: 'authorization_code',
        }),
      });

      const tokenData = (await tokenResponse.json()) as any;

      if (tokenData.error || !tokenData.id_token) {
        console.error('Google token exchange error:', tokenData);
        return res.status(401).json({ error: 'Failed to exchange Google authorization code' });
      }

      // Verify the ID token we got from the exchange
      try {
        const ticket = await googleClient.verifyIdToken({
          idToken: tokenData.id_token,
          audience: [process.env.GOOGLE_CLIENT_ID ?? '', process.env.ALLOWED_CLIENT_ID_2 ?? ''],
        });

        payload = ticket.getPayload();
        if (!payload) {
          return res.status(401).json({ error: 'Invalid Google token' });
        }
      } catch (error) {
        console.error('Token verification error:', error);
        return res.status(401).json({ error: 'Invalid Google token' });
      }
    } else {
      return res.status(400).json({ error: 'Google auth code or ID token required' });
    }

    // Extract user info from payload
    const { name, picture, sub: googleId } = payload;
    // Only an address Google verified can identify or link an account.
    const email = payload.email_verified === true ? payload.email : undefined;

    // Find or create user: by Google id first, then through findUserByEmail so a
    // person who signs in with their second address lands on the account they
    // already have.
    let user =
      (await prisma.user.findFirst({ where: { authProviderId: googleId, authType: 'OAUTH' } })) ||
      (await findUserByEmail(email));

    if (!user) {
      user = await prisma.user.create({
        data: {
          email: email || null,
          name: name || email?.split('@')[0] || 'User',
          authProviderId: googleId,
          authType: 'OAUTH' as const,
        },
      });
    } else {
      // Update Google ID if not set
      if (!user.authProviderId && user.authType === 'OAUTH') {
        await prisma.user.update({
          where: { id: user.id },
          data: { authProviderId: googleId },
        });
      }
    }

    if (email) await takeOwnershipByVerifiedEmail(user, email, 'google');

    const { accessToken, refreshToken } = generateTokens(user.id, 'google-oauth');

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        profileImage: picture || null,
      },
      // Include the Google ID for DID purposes
      googleData: {
        googleId,
        email,
        name,
        picture,
      },
    });
  } catch (error) {
    console.error('Google auth error:', error);
    return res.status(500).json({ error: 'Google authentication failed' });
  }
}

// Email/password login
export async function login(req: Request, res: Response): Promise<Response | void> {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    const user = await findUserByEmail(email);

    // Same bcrypt work whether or not the account exists, so response time
    // doesn't reveal which emails are registered.
    const validPassword = await bcrypt.compare(String(password), user?.passwordHash || DUMMY_HASH);
    if (!user || !user.passwordHash || isBlocked(user.id)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const { accessToken, refreshToken } = generateTokens(user.id, 'password');

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        profileImage: null,
      },
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Login failed' });
  }
}

// Register with email/password
export async function register(req: Request, res: Response): Promise<Response | void> {
  try {
    const { email, password, name } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    // Check if user exists. Any case, and aliases too — registering an address
    // that already belongs to someone must not fork them into a second account.
    const existing = await findUserByEmail(email);

    if (existing) {
      return res.status(409).json({ error: 'User already exists' });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: hashedPassword,
        name: name || email.split('@')[0],
        authType: 'PASSWORD' as const,
      },
    });

    const { accessToken, refreshToken } = generateTokens(user.id, 'password');

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  } catch (error) {
    console.error('Register error:', error);
    return res.status(500).json({ error: 'Registration failed' });
  }
}

// Refresh token
export async function refreshToken(req: Request, res: Response): Promise<Response | void> {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return res.status(400).json({ error: 'Refresh token required' });
    }

    const decoded = jwt.verify(refreshToken, REFRESH_SECRET()) as any;

    if (decoded.type !== 'refresh') {
      return res.status(401).json({ error: 'Invalid token type' });
    }

    // A deleted account's refresh token must not keep minting sessions.
    const stillThere = await prisma.user.findUnique({ where: { id: parseInt(decoded.userId) }, select: { id: true } });
    if (!stillThere) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    const tokens = generateTokens(parseInt(decoded.userId), decoded.via, decoded.did);
    return res.json(tokens);
  } catch (error) {
    console.error('Refresh token error:', error);
    return res.status(401).json({ error: 'Invalid refresh token' });
  }
}

// GitHub OAuth
export async function githubAuth(req: Request, res: Response): Promise<Response | void> {
  try {
    const { code, client_id } = req.body;
    console.log('[GitHub Auth] Request body:', { code: code?.substring(0, 10) + '...', client_id });

    if (!code) {
      return res.status(400).json({ error: 'GitHub auth code required' });
    }

    let clientId: string | undefined;
    let clientSecret: string | undefined;

    // Check if client_id provided (new way)
    if (client_id) {
      console.log('[GitHub Auth] Looking up client_id in auth_apps table:', client_id);
      // Look up secret from auth_apps table
      const authApp = await prisma.authApp.findUnique({
        where: { clientId: client_id },
      });

      if (!authApp) {
        console.error('[GitHub Auth] Client ID not found in auth_apps table:', client_id);
        return res.status(400).json({ error: 'Invalid client_id' });
      }

      console.log('[GitHub Auth] Found auth app:', authApp.appName, authApp.provider);
      clientId = authApp.clientId;
      clientSecret = authApp.clientSecret;
    } else {
      // Fall back to env vars (existing way for backwards compatibility)
      console.log('[GitHub Auth] No client_id provided, using env vars');
      clientId = process.env.GITHUB_CLIENT_ID;
      clientSecret = process.env.GITHUB_CLIENT_SECRET;
    }

    if (!clientId || !clientSecret) {
      console.error('[GitHub Auth] Missing credentials:', { clientId: !!clientId, clientSecret: !!clientSecret });
      return res.status(500).json({ error: 'GitHub OAuth not configured' });
    }

    console.log('[GitHub Auth] Exchanging code with GitHub, client_id:', clientId);
    // Exchange code for access token
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
      }),
    });

    const tokenData = (await tokenResponse.json()) as any;
    console.log('[GitHub Auth] GitHub response:', {
      status: tokenResponse.status,
      error: tokenData.error,
      error_description: tokenData.error_description,
      has_access_token: !!tokenData.access_token,
    });

    if (tokenData.error || !tokenData.access_token) {
      console.error('GitHub token error:', tokenData);
      return res.status(401).json({ error: 'Failed to get GitHub access token' });
    }

    // Get user info with the access token
    const userResponse = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    });

    if (!userResponse.ok) {
      return res.status(401).json({ error: 'Failed to get GitHub user info' });
    }

    const githubUser = (await userResponse.json()) as any;

    // /user omits the email when the GitHub account keeps it private. Fall back to
    // /user/emails (needs the user:email scope) and take the primary verified one —
    // without an email the id_token/userinfo carry no email claim and relying apps
    // that key accounts on email (Django allauth, Taiga) can't complete signup.
    if (!githubUser.email) {
      try {
        const emailsResponse = await fetch('https://api.github.com/user/emails', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            Accept: 'application/vnd.github.v3+json',
          },
        });
        if (emailsResponse.ok) {
          const emails = (await emailsResponse.json()) as any[];
          const chosen =
            emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
          if (chosen?.email) githubUser.email = chosen.email;
        } else {
          console.warn('[GitHub Auth] /user/emails returned', emailsResponse.status);
        }
      } catch (e) {
        console.error('[GitHub Auth] failed to fetch /user/emails', e);
      }
    }

    // Find or create user
    let user = await prisma.user.findFirst({
      where: {
        authProviderId: githubUser.id.toString(),
        authType: 'GITHUB',
      },
    });

    if (!user) {
      // Check if email already exists with different auth
      if (githubUser.email) {
        const existingUser = await findUserByEmail(githubUser.email);

        if (existingUser) {
          console.log('[GitHub Auth] Email already exists, linking accounts:', githubUser.email);
          // User exists with same email - this is OK! Just log them in
          user = existingUser;

          // Optionally update GitHub-specific info if not already set
          // Note: We don't have a githubUsername field in the schema currently
          // Could store in authProviderId if authType is not GITHUB
          if (existingUser.authType !== 'GITHUB') {
            console.log('[GitHub Auth] User authenticated with different method, keeping existing auth info');
          }
        }
      }

      // If still no user, create new one
      if (!user) {
        console.log('[GitHub Auth] Creating new user');
        user = await prisma.user.create({
          data: {
            email: githubUser.email,
            name: githubUser.name || githubUser.login,
            authType: 'GITHUB',
            authProviderId: githubUser.id.toString(),
          },
        });
      }
    } else if (!user.email && githubUser.email) {
      // Account predates the /user/emails fallback and was created without an email.
      // Backfill it, unless another account already owns that address.
      const owner = await prisma.user.findUnique({ where: { email: githubUser.email } });
      if (!owner) {
        console.log('[GitHub Auth] Backfilling missing email for user', user.id);
        user = await prisma.user.update({ where: { id: user.id }, data: { email: githubUser.email } });
      } else {
        console.log('[GitHub Auth] Cannot backfill, email owned by user', owner.id);
      }
    }

    // GitHub only shows a verified address as the public email, and the fallback
    // above takes only verified ones.
    if (githubUser.email && user.email && githubUser.email.toLowerCase() === user.email.toLowerCase()) {
      await takeOwnershipByVerifiedEmail(user, githubUser.email, 'github');
    }

    const { accessToken, refreshToken } = generateTokens(user.id, 'github-oauth');

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        githubUsername: githubUser.login,
        profileImage: githubUser.avatar_url,
      },
      // Return GitHub data for the frontend to use
      githubData: {
        username: githubUser.login,
        profileUrl: githubUser.html_url,
        publicRepos: githubUser.public_repos,
        followers: githubUser.followers,
        following: githubUser.following,
        createdAt: githubUser.created_at,
        bio: githubUser.bio,
        company: githubUser.company,
        location: githubUser.location,
        hireable: githubUser.hireable,
        // Include the access token so frontend can make additional API calls
        accessToken: tokenData.access_token,
      },
    });
  } catch (error) {
    console.error('GitHub auth error:', error);
    return res.status(500).json({ error: 'GitHub authentication failed' });
  }
}

// LinkedIn OAuth
export async function linkedinAuth(req: Request, res: Response): Promise<Response | void> {
  try {
    const { code, client_id } = req.body;
    console.log('[LinkedIn Auth] Request body:', { code: code?.substring(0, 10) + '...', client_id });

    if (!code) {
      return res.status(400).json({ error: 'LinkedIn auth code required' });
    }

    let clientId: string | undefined;
    let clientSecret: string | undefined;

    // Check if client_id provided (new way)
    if (client_id) {
      console.log('[LinkedIn Auth] Looking up client_id in auth_apps table:', client_id);
      // Look up secret from auth_apps table
      const authApp = await prisma.authApp.findUnique({
        where: { clientId: client_id },
      });

      if (!authApp) {
        console.error('[LinkedIn Auth] Client ID not found in auth_apps table:', client_id);
        return res.status(400).json({ error: 'Invalid client_id' });
      }

      console.log('[LinkedIn Auth] Found auth app:', authApp.appName, authApp.provider);
      clientId = authApp.clientId;
      clientSecret = authApp.clientSecret;
    } else {
      // Fall back to env vars (existing way for backwards compatibility)
      console.log('[LinkedIn Auth] No client_id provided, using env vars');
      clientId = process.env.LINKEDIN_CLIENT_ID;
      clientSecret = process.env.LINKEDIN_CLIENT_SECRET;
    }

    if (!clientId || !clientSecret) {
      console.error('[LinkedIn Auth] Missing credentials:', { clientId: !!clientId, clientSecret: !!clientSecret });
      return res.status(500).json({ error: 'LinkedIn OAuth not configured' });
    }

    console.log('[LinkedIn Auth] Exchanging code with LinkedIn, client_id:', clientId);
    // Exchange code for access token
    const tokenResponse = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: 'https://talent.linkedtrust.us/auth/linkedin/callback',
      }),
    });

    const tokenData = (await tokenResponse.json()) as any;
    console.log('[LinkedIn Auth] LinkedIn response:', {
      status: tokenResponse.status,
      error: tokenData.error,
      error_description: tokenData.error_description,
      has_access_token: !!tokenData.access_token,
    });

    if (tokenData.error || !tokenData.access_token) {
      console.error('LinkedIn token error:', tokenData);
      return res.status(401).json({ error: 'Failed to get LinkedIn access token' });
    }

    // Initialize user data
    let linkedinId: string | undefined;
    let email: string | null = null;
    let firstName = '';
    let lastName = '';
    let fullName = '';
    let profilePicture: string | null = null;

    // With OpenID Connect, decode the ID token if available
    if (tokenData.id_token) {
      try {
        // Decode the ID token (it's a JWT)
        const idTokenPayload = JSON.parse(
          Buffer.from(tokenData.id_token.split('.')[1], 'base64').toString()
        );
        
        console.log('[LinkedIn Auth] Decoded ID token:', {
          sub: idTokenPayload.sub,
          email: idTokenPayload.email,
          name: idTokenPayload.name,
        });
        
        // Extract user info from ID token
        linkedinId = idTokenPayload.sub; // This is the unique LinkedIn ID
        email = idTokenPayload.email_verified === true || idTokenPayload.email_verified === 'true' ? idTokenPayload.email || null : null;
        fullName = idTokenPayload.name || '';
        profilePicture = idTokenPayload.picture || null;
        
        // Try to split name into first/last
        const nameParts = fullName.split(' ');
        if (nameParts.length >= 2) {
          firstName = nameParts[0];
          lastName = nameParts.slice(1).join(' ');
        } else {
          firstName = fullName;
        }
      } catch (error) {
        console.error('[LinkedIn Auth] Failed to decode ID token:', error);
        // Fall back to userinfo endpoint
      }
    }
    
    // If no ID token or decode failed, try userinfo endpoint
    if (!linkedinId) {
      try {
        const userInfoResponse = await fetch('https://api.linkedin.com/v2/userinfo', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
          },
        });

        if (!userInfoResponse.ok) {
          console.error('[LinkedIn Auth] Userinfo response not ok:', userInfoResponse.status);
          // Try legacy v2/me endpoint as last resort
          const legacyResponse = await fetch('https://api.linkedin.com/v2/me', {
            headers: {
              Authorization: `Bearer ${tokenData.access_token}`,
              'X-Restli-Protocol-Version': '2.0.0',
            },
          });
          
          if (!legacyResponse.ok) {
            return res.status(401).json({ error: 'Failed to get LinkedIn user info' });
          }
          
          const legacyUser = (await legacyResponse.json()) as any;
          linkedinId = legacyUser.id;
          firstName = legacyUser.localizedFirstName || '';
          lastName = legacyUser.localizedLastName || '';
          fullName = `${firstName} ${lastName}`.trim();
        } else {
          const userInfo = (await userInfoResponse.json()) as any;
          console.log('[LinkedIn Auth] UserInfo response:', userInfo);
          
          linkedinId = userInfo.sub;
          email = userInfo.email_verified === true || userInfo.email_verified === 'true' ? userInfo.email || null : null;
          fullName = userInfo.name || '';
          profilePicture = userInfo.picture || null;
          
          // Try to split name
          const nameParts = fullName.split(' ');
          if (nameParts.length >= 2) {
            firstName = nameParts[0];
            lastName = nameParts.slice(1).join(' ');
          } else {
            firstName = fullName;
          }
        }
      } catch (error) {
        console.error('[LinkedIn Auth] Failed to get user info:', error);
        return res.status(401).json({ error: 'Failed to get LinkedIn user info' });
      }
    }

    // Ensure we have at least a LinkedIn ID
    if (!linkedinId) {
      console.error('[LinkedIn Auth] No LinkedIn ID found');
      return res.status(401).json({ error: 'Failed to extract LinkedIn user ID' });
    }

    // Find or create user
    let user = await prisma.user.findFirst({
      where: {
        authProviderId: linkedinId,
        authType: 'OAUTH',
      },
    });

    if (!user) {
      // Check if email already exists with different auth
      if (email) {
        const existingUser = await findUserByEmail(email);

        if (existingUser) {
          console.log('[LinkedIn Auth] Email already exists, linking accounts:', email);
          // User exists with same email - this is OK! Just log them in
          user = existingUser;

          // Optionally update LinkedIn-specific info if not already set
          if (existingUser.authType !== 'OAUTH') {
            console.log('[LinkedIn Auth] User authenticated with different method, keeping existing auth info');
          }
        }
      }

      // If still no user, create new one
      if (!user) {
        console.log('[LinkedIn Auth] Creating new user');
        user = await prisma.user.create({
          data: {
            email: email || `linkedin_${linkedinId}@linkedin.local`,
            name: fullName || 'LinkedIn User',
            authType: 'OAUTH',
            authProviderId: linkedinId,
          },
        });
      }
    }

    if (email && user.email && email.toLowerCase() === user.email.toLowerCase()) {
      await takeOwnershipByVerifiedEmail(user, email, 'linkedin');
    }

    const { accessToken, refreshToken } = generateTokens(user.id, 'linkedin-oauth');
    
    // Generate verification token for bookmarklet
    // Don't include vanityName since we don't know it at OAuth time
    const verificationToken = linkedinId ? generateVerificationToken(user.id, linkedinId) : undefined;

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        linkedinId: linkedinId,
        profileImage: profilePicture,
      },
      // Return LinkedIn data for the frontend to use
      linkedinData: {
        linkedinId,
        firstName,
        lastName,
        profilePicture,
        // Include the access token so frontend can make additional API calls
        accessToken: tokenData.access_token,
        // Include verification token for bookmarklet
        verificationToken
      },
    });
  } catch (error) {
    console.error('LinkedIn auth error:', error);
    return res.status(500).json({ error: 'LinkedIn authentication failed' });
  }
}

// Wallet sign-in, step 1: the one-time message the wallet must sign.
export async function walletChallenge(req: Request, res: Response): Promise<Response | void> {
  const address = normalizeAddress(req.body?.address);
  if (!address) return res.status(400).json({ error: 'Wallet address required' });
  const host = (process.env.BASE_URL || 'https://live.linkedtrust.us').replace(/^https?:\/\//, '');
  return res.json({ message: issueWalletChallenge(address, host) });
}

// Wallet sign-in, step 2: a session only for a signature over that message.
export async function walletAuth(req: Request, res: Response): Promise<Response | void> {
  try {
    const address = normalizeAddress(req.body?.address);
    if (!address) {
      return res.status(400).json({ error: 'Wallet address required' });
    }
    if (!verifyWalletChallenge(address, req.body?.message, req.body?.signature)) {
      return res.status(401).json({ error: 'Wallet signature required', code: 'WALLET_SIGNATURE_INVALID' });
    }

    // The DID comes from the proven address, never from the request body.
    const did = `did:ethr:${address}`;

    // Earlier wallet sign-ins stored the DID (any letter case) or the bare address.
    let user = await prisma.user.findFirst({
      where: {
        authType: 'PASSWORD' as const, // wallet accounts use PASSWORD as their type
        OR: [
          { authProviderId: { equals: did, mode: 'insensitive' } },
          { authProviderId: { equals: address, mode: 'insensitive' } },
        ],
      },
      orderBy: { id: 'asc' },
    });

    if (!user) {
      user = await prisma.user.create({
        data: {
          authProviderId: did,
          name: `${address.slice(0, 6)}...${address.slice(-4)}`,
          authType: 'PASSWORD' as const,
        },
      });
    }

    await recordProvenDid(user.id, did, 'ethereum');
    const { accessToken, refreshToken } = generateTokens(user.id, 'ethereum-signature', did);

    return res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        walletAddress: address,
        did,
        name: user.name,
      },
    });
  } catch (error) {
    console.error('Wallet auth error:', error);
    return res.status(500).json({ error: 'Wallet authentication failed' });
  }
}

// ATProto (Bluesky) OAuth - client metadata endpoint
export async function atprotoClientMetadata(_req: Request, res: Response): Promise<void> {
  res.json(AtprotoOAuth.getClientMetadata());
}

// ATProto OAuth - start authorization
export async function atprotoAuthorize(req: Request, res: Response): Promise<void> {
  try {
    const { handle, skipEmail } = req.body;
    if (!handle) {
      res.status(400).json({ error: 'Bluesky handle required' });
      return;
    }

    // Always send the person through Bluesky. A stored server-side session proves
    // nothing about who is asking: knowing a handle must never yield its account.
    // Login grants the narrow claim-write scope up front (only com.linkedclaims.claim,
    // never Bluesky posts) so claim publishing works without a mid-claim step-up.
    const url = await AtprotoOAuth.authorize(handle, { skipEmail });
    res.json({ url });
  } catch (error: any) {
    // Said by the library that looks names up, once it has looked: this one is nobody's.
    if (error?.cause?.name === 'IdentityResolverError') {
      res.status(400).json({ error: 'Bluesky doesn’t know that name' });
      return;
    }
    console.error('ATProto authorize error:', error);
    res.status(500).json({ error: error.message || 'Failed to start Bluesky login' });
  }
}

// ATProto OAuth - handle callback from PDS
export async function atprotoCallback(req: Request, res: Response): Promise<void> {
  try {
    const params = new URLSearchParams(req.query as Record<string, string>);

    const result = await AtprotoOAuth.handleCallback(params);

    // Find or create user by DID
    let user = await prisma.user.findFirst({
      where: {
        authProviderId: result.did,
        authType: 'OAUTH',
      },
    });

    if (!user) {
      // Check if handle-based email exists
      const syntheticEmail = `${result.handle}@atproto.local`;
      const confirmed = result.email && result.emailConfirmed && !(await findUserByEmail(result.email));
      const emailToStore = confirmed ? result.email! : syntheticEmail;

      user = await prisma.user.create({
        data: {
          email: emailToStore,
          name: result.displayName || result.handle,
          authType: 'OAUTH',
          authProviderId: result.did,
        },
      });
      console.log(`ATProto OAuth: created user ${user.id} for ${result.did} (${result.handle})`);
    } else {
      // Update name/email if changed
      const updateData: { name?: string; email?: string } = {};
      if (result.displayName && result.displayName !== user.name) {
        updateData.name = result.displayName;
      }
      // The address is never replaced from the PDS: a self-hosted PDS can report
      // any email, and the account's address is what other apps match on.

      if (Object.keys(updateData).length > 0) {
        await prisma.user.update({
          where: { id: user.id },
          data: updateData,
        });
      }
    }

    if (result.email && result.emailConfirmed && user.email && result.email.toLowerCase() === user.email.toLowerCase()) {
      await takeOwnershipByVerifiedEmail(user, result.email, 'bluesky');
    }

    await recordProvenDid(user.id, result.did, 'bluesky');
    const { accessToken, refreshToken } = generateTokens(user.id, 'bluesky-oauth', result.did);

    // Redirect back to frontend with tokens
    const baseUrl = process.env.BASE_URL || 'https://dev.linkedtrust.us';
    const redirectUrl = new URL('/login', baseUrl);
    // Fragment, not query: a fragment never reaches a server log or a Referer header.
    redirectUrl.hash = new URLSearchParams({ accessToken, refreshToken }).toString();

    res.redirect(redirectUrl.toString());
  } catch (error: any) {
    console.error('ATProto callback error:', error);
    // Redirect to login with error
    const baseUrl = process.env.BASE_URL || 'https://dev.linkedtrust.us';
    res.redirect(`${baseUrl}/login?error=atproto_auth_failed`);
  }
}

// GET /u/:id/did.json — the DID document for a custodial did:web user.
export async function custodialDid(req: Request, res: Response): Promise<Response | void> {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'not found' });
  const doc = await custodialDidDocument(id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Type', 'application/did+json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  return res.send(JSON.stringify(doc));
}
