// Load .env before any module reads process.env at import time.
import 'dotenv/config';
import express, { RequestHandler } from 'express';
import cors from 'cors';
import morgan from 'morgan';
import helmet from 'helmet';
import compression from 'compression';
import dotenv from 'dotenv';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './lib/swagger';
import { initializeServerKeys, getServerPublicKey } from './lib/crypto';
import { AtprotoIndexer } from './services/atprotoIndexer';
import { keepPublishing } from './services/atprotoBackfill';

// Load environment variables
dotenv.config();

// Import middleware
import { verifyToken, optionalToken, AuthRequest } from './lib/auth';

// Import API routes
import * as claimsApi from './api/claims';
import * as credentialsApi from './api/credentials';
import * as credentialAdminApi from './api/credentialAdmin';
import * as credentialOffersApi from './api/credentialOffers';
import * as testimonialRequestsApi from './api/testimonialRequests';
import * as lettersApi from './api/letters';
import * as documentsApi from './api/documents';
import * as signOwnApi from './api/signOwn';
import * as requestViewsApi from './api/requestViews';
import * as claimPagesApi from './api/claimPages';
import { requestLimit } from './lib/requestLimits';
import { viewNamed, viewRoutes } from './views';
import { rateLimit, clientIp } from './lib/rateLimit';
import * as myClaimsApi from './api/myClaims';
import * as graphApi from './api/graph';
import * as feedApi from './api/feed';
import * as reportApi from './api/report';
import * as authApi from './api/authApi';
import * as trustApi from './api/trust';
import { requireWriteTrust } from './lib/trustScore';
import * as oidcApi from './api/oidcApi';
import * as internalOidcApi from './api/internalOidcApi';
import { internalOnly } from './lib/internalOnly';
import { atTheDoor, heedExposure, publicOnly } from './lib/exposure';
import * as imagesApi from './api/images';
import * as identityApi from './api/identity';
import * as legacyClaimsApi from './api/legacyClaims';
import * as videoApi from './api/video/upload';
import * as badgeApi from './api/badge/image';
import * as shareApi from './api/share';
import * as atprotoApi from './api/atproto';
import { verifyLinkedInProfile } from './api/linkedin/verifyProfile';
import { verifyLinkedInAge } from './api/linkedin/verifyAge';
import { verifyGitHubProfile } from './api/github/verifyProfile';

// Import Swagger documentation
import './api/swagger-docs';

// Initialize server keys on startup
initializeServerKeys();

// Create Express app
const app = express();

// Global middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      // Recorded video is previewed from a blob: URL and played back from the
      // storage CDN; without this, default-src blocks both.
      mediaSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'", "https:"],
    },
  },
  crossOriginResourcePolicy: { policy: "cross-origin" }, // Allow cross-origin resources
}));
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-DID'],
  credentials: false
}));
app.use(compression() as unknown as RequestHandler);
// Request log without secrets: tokens and codes in a query string or Referer are
// replaced before the line is written.
const SECRET_PARAMS = /((?:access_token|accessToken|refreshToken|refresh_token|id_token|code|token|invite)=)[^&#\s]+/g;
morgan.token('safe-url', (req: express.Request) => (req.originalUrl || req.url).replace(SECRET_PARAMS, '$1[redacted]'));
morgan.token('safe-referrer', (req: express.Request) => String(req.headers.referer || req.headers.referrer || '-').replace(SECRET_PARAMS, '$1[redacted]'));
app.use(morgan(':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":safe-referrer" ":user-agent"'));
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(heedExposure);

// Serve uploaded images

// Swagger documentation with error handling
try {
  const swaggerMiddleware = (swaggerUi.serve as unknown) as RequestHandler[];
  const swaggerHandler = (swaggerUi.setup(swaggerSpec, {
    customCss: '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'LinkedTrust API Documentation',
  }) as unknown) as RequestHandler;
  
  app.use('/api/docs', swaggerMiddleware);
  app.get('/api/docs', swaggerHandler);
} catch (error) {
  console.error('Error setting up Swagger UI:', error);
  app.get('/api/docs', (_req, res) => {
    res.status(500).json({ error: 'API documentation temporarily unavailable' });
  });
}

// Serve Swagger JSON
app.get('/api/docs.json', (_req, res) => {
  try {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
  } catch (error) {
    console.error('Error serving Swagger JSON:', error);
    res.status(500).json({ error: 'API documentation JSON temporarily unavailable' });
  }
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes

// Auth endpoints
console.log('AUTH API:', Object.keys(authApi));
console.log('Has googleAuth?', typeof authApi.googleAuth);
// Sign-in and signup: a budget per address, against password guessing and
// account farming.
const authLimit = rateLimit({ name: 'auth', max: 30, windowMs: 10 * 60 * 1000 });
const signupLimit = rateLimit({ name: 'signup', max: 5, windowMs: 60 * 60 * 1000 });
app.use(['/auth/login', '/auth/google', '/auth/github', '/auth/linkedin', '/auth/wallet', '/auth/refresh_token', '/oauth/token'], (req, res, next) =>
  req.method === 'POST' ? authLimit(req, res, next) : next());
app.post('/auth/login', authApi.login);
app.post('/auth/signup', signupLimit, authApi.register);  // 'signup' maps to 'register'
app.post('/auth/refresh_token', authApi.refreshToken);
app.post('/auth/google', authApi.googleAuth);
app.post('/auth/github', authApi.githubAuth);
app.post('/auth/linkedin', authApi.linkedinAuth);
app.post('/auth/wallet/challenge', authApi.walletChallenge);
app.get('/u/:id/did.json', authApi.custodialDid);
// Trust: your score, and proving a domain (allowed at any score: it builds trust).
app.get('/api/trust/me', verifyToken, trustApi.getMyTrust);
app.post('/api/trust/domains', verifyToken, rateLimit({ name: 'domain-proof', max: 20, windowMs: 60 * 60 * 1000 }), trustApi.startDomainProof);
app.post('/api/trust/domains/verify', verifyToken, rateLimit({ name: 'domain-verify', max: 30, windowMs: 60 * 60 * 1000 }), trustApi.verifyDomainProof);
app.post('/auth/wallet', authApi.walletAuth);

// ATProto (Bluesky) OAuth
app.get('/oauth/atproto/client-metadata.json', authApi.atprotoClientMetadata);
app.post('/auth/atproto/authorize', authApi.atprotoAuthorize);
app.get('/auth/atproto/callback', authApi.atprotoCallback);

// OIDC provider — "Sign in with LinkedTrust" (LinkedTrust as trust provider)
app.get('/.well-known/openid-configuration', oidcApi.discovery);
app.get('/.well-known/jwks.json', oidcApi.jwksHandler);
app.get('/oauth/authorize', oidcApi.authorize);
app.post('/oauth/token', oidcApi.token);
app.get('/oauth/userinfo', oidcApi.userinfo);
app.get('/oauth/client/:clientId', oidcApi.clientInfo);
app.post('/oauth/session', oidcApi.session);
app.post('/oauth/bind-invite', oidcApi.bindInvite);

// Internal API — our other VMs only (LAN source + x-lt-internal-key), never
// reachable through the public front proxy. See src/lib/internalOnly.ts.
app.get('/internal/oidc/clients', internalOnly, internalOidcApi.listClients);
app.post('/internal/oidc/clients', internalOnly, internalOidcApi.createClient);
app.post('/internal/claims', internalOnly, (req, res, next) => { requestViewsApi.prepareServerClaim(req as AuthRequest, res, next).catch(next); }, claimsApi.createClaim);
app.patch('/internal/oidc/clients/:clientId', internalOnly, internalOidcApi.updateClient);
app.post('/internal/oidc/clients/:clientId/rotate-secret', internalOnly, internalOidcApi.rotateSecret);
app.delete('/internal/oidc/clients/:clientId', internalOnly, internalOidcApi.deleteClient);

// LinkedIn verification endpoints
app.post('/api/linkedin/verify-profile', verifyLinkedInProfile);
app.post('/api/linkedin/verify-age', verifyLinkedInAge);

// GitHub verification endpoints
app.post('/api/github/verify-profile', verifyToken, verifyGitHubProfile);

// Legacy claim endpoints (v3 compatibility)
app.post('/api/claim', verifyToken, requireWriteTrust, legacyClaimsApi.createClaimV3);          // LEGACY: Create one claim (v3 format)
app.post('/api/claim/v2', verifyToken, requireWriteTrust, (legacyClaimsApi.createClaimV3WithImages[0] as RequestHandler), publicOnly, (legacyClaimsApi.createClaimV3WithImages[1] as RequestHandler));
app.get('/api/claim/:id', atTheDoor, legacyClaimsApi.getClaimV3);
app.get('/api/claim', legacyClaimsApi.getClaimsV3);

// Modern v4 endpoints
// Claims endpoints
// Claim writes: anonymous callers get a small budget per address; signed-in
// people and partner servers a larger one (per person, per server address).
const anonClaimLimit = rateLimit({ name: 'claim-anon', max: 10, windowMs: 60 * 60 * 1000 });
const knownClaimLimit = rateLimit({
  name: 'claim-known', max: 120, windowMs: 60 * 60 * 1000,
  key: (req) => ((req as AuthRequest).user?.id ? `u:${(req as AuthRequest).user!.id}` : `ip:${clientIp(req)}`),
});
const claimWriteLimit: RequestHandler = (req, res, next) =>
  (req as AuthRequest).user?.id || req.headers['x-lt-client-id'] ? knownClaimLimit(req, res, next) : anonClaimLimit(req, res, next);
app.post('/api/v4/claims', optionalToken, claimWriteLimit, claimsApi.createClaim);
app.post('/api/claims', optionalToken, claimWriteLimit, claimsApi.createClaim);     // MODERN: Create one claim (v4 format, auth optional)
// Routes about one claim start atTheDoor: a private one says that it is private, to all but its signer.
// Without it a private claim is not there (lib/shown.ts).
app.get('/api/v4/claims/:id', atTheDoor, claimsApi.getClaim);
app.get('/api/claims/:id', atTheDoor, claimsApi.getClaim);
app.delete('/api/v4/claims/:id', optionalToken, claimsApi.deleteClaim);
app.delete('/api/claims/:id', optionalToken, claimsApi.deleteClaim);  // Plain delete (media preserved, auth-gated)
app.get('/api/v4/claims/subject/:uri(*)', claimsApi.getClaimsBySubject);
app.get('/api/claims/subject/:uri(*)', claimsApi.getClaimsBySubject);

// Identity endpoints - for checking SAME_AS transitive closure
app.get('/api/identity/subjects', identityApi.getLinkedSubjects);        // Get all subjects linked to a URI
app.get('/api/identity/linked', identityApi.checkLinkedIdentities);      // Check if two URIs are linked
app.get('/api/identity/is-me', verifyToken, identityApi.checkIsMe);      // Check if subjectUri is linked to logged-in user

// Credentials endpoints
app.post('/api/v4/credentials', verifyToken, requireWriteTrust, credentialsApi.submitCredential);
app.post('/api/credentials', verifyToken, requireWriteTrust, credentialsApi.submitCredential);
// Query endpoint MUST come before :uri(*) route to avoid path capture
app.get('/api/v4/credentials', credentialsApi.queryCredentials);
app.get('/api/credentials', credentialsApi.queryCredentials);
app.get('/api/v4/credentials/:uri(*)', credentialsApi.getCredential);
app.get('/api/credentials/:uri(*)', credentialsApi.getCredential);

// Credential admin endpoints
app.post('/api/credentials/admin/create', verifyToken, credentialAdminApi.createCredentialForAssignment);
app.get('/api/credentials/templates', credentialAdminApi.getCredentialTemplates);

// A partner site creates every one of its invites from one server address, so
// its budget is per client rather than per IP.
const inviteWriteLimit = rateLimit({
  name: 'invite-write',
  max: 60,
  windowMs: 10 * 60 * 1000,
  // A partner sends from one server address, so the address is its budget; an
  // unverified client-id header must not mint fresh buckets.
  key: (req) => clientIp(req)
});
// Reading an invite is one page load; the ceiling is here to stop token guessing.
const inviteReadLimit = rateLimit({ name: 'invite-read', max: 120, windowMs: 10 * 60 * 1000 });
// Same budget, but a person who hits it is looking at a page, not a response body.
const invitePageLimit = rateLimit({ name: 'invite-read', max: 120, windowMs: 10 * 60 * 1000, html: true });

// Testimonial invites. /t/:token is served here (not by nginx's static shell)
// so the link preview in a DM shows who is asking rather than a bare app title.
app.get('/t/:token/preview.png', inviteReadLimit, testimonialRequestsApi.renderInvitePreview);
app.get('/t/:token', invitePageLimit, testimonialRequestsApi.renderInvitePage);
// Same invite, development copy of the page (see Testimonial/Stable.tsx).
app.get('/t2/:token', invitePageLimit, testimonialRequestsApi.renderInvitePage);
app.post('/api/testimonial-requests', optionalToken, inviteWriteLimit, testimonialRequestsApi.createRequest);
app.get('/api/testimonial-requests/:token', inviteReadLimit, testimonialRequestsApi.getRequest);
app.get('/api/my/claims', verifyToken, myClaimsApi.getMyClaims);
app.post('/api/testimonial-requests/:token/responded', inviteWriteLimit, testimonialRequestsApi.markResponded);

// The request path (src/views): its pages and pictures, the answers and what signers add to them.
// A class or a meetup comes from one address, so an address has a wide budget and the person and
// the link have their own.
const HOUR = 60 * 60 * 1000;
const viewPageLimit = rateLimit({ name: 'view-page', max: 900, windowMs: 10 * 60 * 1000, html: true });
const viewDataLimit = rateLimit({ name: 'view-data', max: 900, windowMs: 10 * 60 * 1000 });
const pictureLimit = rateLimit({ name: 'picture', max: 1500, windowMs: 10 * 60 * 1000 });
// The asker's page looks for new answers three times a minute.
const answersLimit = rateLimit({ name: 'answers', max: 120, windowMs: 10 * 60 * 1000, key: (req) => `${clientIp(req)}:${req.params.token}` });
const answerLimit = requestLimit('answer', { signer: 40, link: 300, address: 600 }, HOUR, rateLimit({ name: 'answer', max: 60, windowMs: HOUR }));
const emailCodeLimit = requestLimit('email-code', { signer: 10, link: 60, address: 120 }, HOUR, rateLimit({ name: 'email-code', max: 10, windowMs: HOUR }));
const failSafe = (handler: (req: AuthRequest, res: express.Response, next: express.NextFunction) => Promise<any>): RequestHandler =>
  (req, res, next) => { handler(req as AuthRequest, res, next).catch(next); };
// Whoever made a claim before claims were signed signs it now.
app.get('/api/claims/:id/sign', verifyToken, viewDataLimit, failSafe(signOwnApi.canSignOwn));
app.post('/api/claims/:id/sign', verifyToken, claimWriteLimit, failSafe(signOwnApi.signOwn));
for (const route of viewRoutes) {
  const view = viewNamed(route)!;
  app.get(`/${route}/post.jpg`, pictureLimit, failSafe(requestViewsApi.renderPost(view)));
  app.get(`/${route}/:id/post.jpg`, pictureLimit, failSafe(requestViewsApi.renderPost(view)));
  app.get(`/${route}/:id?`, viewPageLimit, failSafe(requestViewsApi.renderPage(view)));
  app.get(`/${route}/:id/mine`, viewPageLimit, failSafe(requestViewsApi.renderPage(view, true)));
}
// The app's pages about a claim, with their own title, description and picture (nginx sends them here).
const claimPageLimit = rateLimit({ name: 'claim-page', max: 1500, windowMs: 10 * 60 * 1000, html: true });
app.get(['/claims/:id', '/report/:id', '/explore/:id', '/certificate/:id', '/present/:id', '/e/:id', '/endorse-request/:id'], claimPageLimit, failSafe(claimPagesApi.renderClaimPage));
app.get('/feed', claimPageLimit, failSafe(claimPagesApi.renderFeed));
app.get('/wall', claimPageLimit, failSafe(claimPagesApi.renderWall));
app.get('/sitemap.xml', viewPageLimit, failSafe(claimPagesApi.getSitemap));
app.get('/api/request-views/:route/:id?', viewDataLimit, failSafe(requestViewsApi.getPage));
app.get('/api/testimonial-requests/:token/answers', answersLimit, failSafe(requestViewsApi.listAnswers));
const vouchLimit = rateLimit({ name: 'vouch', max: 20, windowMs: HOUR });
// A letter's file comes in only from the asker who holds the key, a few times an hour.
const documentLimit = rateLimit({ name: 'letter-file', max: 20, windowMs: HOUR, key: (req) => req.params.token });
const documentAddressLimit = rateLimit({ name: 'letter-file-address', max: 200, windowMs: HOUR });
const documentSignLimit = rateLimit({ name: 'document-sign', max: 60, windowMs: HOUR });
app.post('/api/testimonial-requests/:token/unsigned', optionalToken, answerLimit, failSafe(requestViewsApi.prepareUnsigned), claimsApi.createClaim);
app.post('/api/claims/:id/vouch', optionalToken, vouchLimit, failSafe(requestViewsApi.prepareVouch), claimsApi.createClaim);
app.put('/api/testimonial-requests/:token/document', documentAddressLimit, documentLimit, failSafe(lettersApi.checkAsker), lettersApi.readFile, publicOnly, failSafe(lettersApi.putDocument));
app.delete('/api/testimonial-requests/:token/document', documentLimit, failSafe(lettersApi.removeDocument));
app.get('/api/testimonial-requests/:token/document.pdf', pictureLimit, failSafe(lettersApi.getDocument));
app.get('/api/testimonial-requests/:token/document/:page.jpg', pictureLimit, failSafe(lettersApi.getDocument));
app.get('/api/claims/:id/letter.pdf', pictureLimit, atTheDoor, failSafe(lettersApi.getLetter));
app.post('/api/documents/signatures', optionalToken, documentSignLimit, failSafe(documentsApi.prepareSignature), claimsApi.createClaim);
app.get('/api/documents/root-ca.pem', pictureLimit, documentsApi.getRoot);
app.get('/api/claims/:id/document.pdf', pictureLimit, atTheDoor, failSafe(documentsApi.getDocument));
app.get('/api/claims/:id/letter/:page.jpg', pictureLimit, atTheDoor, failSafe(lettersApi.getLetterPage));
app.post('/api/testimonial-requests/:token/answers', optionalToken, answerLimit, failSafe(requestViewsApi.prepareAnswer), claimsApi.createClaim);
app.put('/api/testimonial-requests/:token', inviteWriteLimit, failSafe(requestViewsApi.changeRequest));
app.post('/api/claims/:id/correction', optionalToken, answerLimit, failSafe(requestViewsApi.prepareCorrection), claimsApi.createClaim);
app.post('/api/claims/:id/additions', optionalToken, answerLimit, failSafe(requestViewsApi.prepareAddition), claimsApi.createClaim);
app.post('/api/claims/:id/email-code', emailCodeLimit, failSafe(requestViewsApi.sendEmailCode));
app.get('/api/claims/:id/picture.png', pictureLimit, atTheDoor, failSafe(requestViewsApi.getPicture));
app.get('/api/claims/:id/qr.svg', pictureLimit, atTheDoor, failSafe(requestViewsApi.getQr));
app.get('/api/claims/:id/still.jpg', pictureLimit, atTheDoor, failSafe(requestViewsApi.getStill));

// Credential offer (magic link) endpoints - public, token is the auth
app.get('/api/credential-offers/:token', credentialOffersApi.getOffer);
app.post('/api/credential-offers/:token/claim', rateLimit({ name: 'offer-claim', max: 20, windowMs: 10 * 60 * 1000 }), credentialOffersApi.claimOffer);

// Graph endpoints - claim-based exploration
app.get('/api/claim_graph/:claimId', graphApi.getClaimGraph);  // Main graph endpoint
app.get('/api/v4/claim_graph/:claimId', graphApi.getClaimGraph);
app.get('/api/graph/:uri(*)', graphApi.getGraph);  // Backwards compatibility
app.get('/api/v4/graph/:uri(*)', graphApi.getGraph);

// Node endpoints
app.get('/api/node/search', graphApi.searchNodes);
app.get('/api/v4/node/search', graphApi.searchNodes);
app.get('/api/node/:nodeId', graphApi.getNodeById);
app.get('/api/v4/node/:nodeId', graphApi.getNodeById);

// Node expansion endpoint
app.get('/api/node/:nodeId/expand', graphApi.expandNode);
app.get('/api/v4/node/:nodeId/expand', graphApi.expandNode);

// Deprecated full graph endpoints
app.get('/api/v4/graph', graphApi.getFullGraph);
app.get('/api/graph', graphApi.getFullGraph);

// Feed endpoints
app.get('/api/v4/feed', feedApi.getFeed);
app.get('/api/feed', feedApi.getFeed);
app.get('/api/v4/feed/entity/:entityType', feedApi.getFeedByEntityType);
app.get('/api/feed/entity/:entityType', feedApi.getFeedByEntityType);
app.get('/api/v4/feed/trending', feedApi.getTrending);
app.get('/api/feed/trending', feedApi.getTrending);

// Report endpoints
app.get('/api/v4/reports/claim/:claimId', atTheDoor, reportApi.getClaimReport);
app.get('/api/reports/claim/:claimId', atTheDoor, reportApi.getClaimReport);
app.post('/api/v4/reports/claim/:claimId/validate', verifyToken, requireWriteTrust, reportApi.submitValidation);
app.post('/api/reports/claim/:claimId/validate', verifyToken, requireWriteTrust, reportApi.submitValidation);
app.get('/api/v4/reports/entity/:uri(*)', reportApi.getEntityReport);
app.get('/api/reports/entity/:uri(*)', reportApi.getEntityReport);

// Image endpoints
app.get('/api/images/:id', imagesApi.getImage);
app.get('/api/images/:id/metadata', imagesApi.getImageMetadata);

// Server key endpoint
app.get('/api/keys/server', (_req, res) => {
  res.json(getServerPublicKey());
});
// The address a signature gives for its key (lib/crypto keyId).
app.get('/keys/server-key-1', (_req, res) => {
  res.set('Access-Control-Allow-Origin', '*').json(getServerPublicKey());
});

// Video upload endpoint
const videoUploadLimit = rateLimit({
  name: 'video-upload', max: 10, windowMs: 60 * 60 * 1000,
  key: (req) => ((req as AuthRequest).user?.id ? `u:${(req as AuthRequest).user!.id}` : `ip:${clientIp(req)}`),
});
// Whoever holds a request link is counted by person and by link; everyone else as before.
const linkedVideoLimit = requestLimit('video-upload', { signer: 10, link: 100, address: 200 }, 60 * 60 * 1000, videoUploadLimit);
app.post('/api/video/upload', optionalToken, linkedVideoLimit, videoApi.videoUploadMiddleware, videoApi.uploadVideo);

// Badge image endpoint (PNG for email embedding)
app.get('/api/badge-image/:claimId', atTheDoor, badgeApi.getBadgeImage);

// Social sharing endpoints (public, no auth)
app.get('/api/og-image/:claimId', pictureLimit, atTheDoor, failSafe(claimPagesApi.getClaimPost));
app.get('/api/page-title/:id', viewDataLimit, failSafe(claimPagesApi.getPageTitle));
app.get('/api/share/:claimId', atTheDoor, shareApi.getSharePage);

// ATProto indexer endpoints
app.get('/api/atproto/claims', atprotoApi.getAtprotoClaims);
app.get('/api/atproto/check', atprotoApi.checkAtprotoClaim);
app.post('/api/atproto/backfill', internalOnly, atprotoApi.triggerBackfill);

// Error handling middleware
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Trust Claims backend running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);

  // Start ATProto Jetstream indexer (if enabled via ATPROTO_INDEX_ENABLED=true)
  AtprotoIndexer.start();
  // Publish every claim not yet on ATProto (if enabled via ATPROTO_PUBLISH_ALL=true)
  keepPublishing().catch(console.error);
});

export default app;
