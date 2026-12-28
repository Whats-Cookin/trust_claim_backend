import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../lib/auth';
import { trustScore, forgetTrustScore } from '../lib/trustScore';

// GET /api/trust/me — the signed-in person's score, its evidence, and what's next.
export async function getMyTrust(req: AuthRequest, res: Response): Promise<Response | void> {
  if (!req.user?.id) return res.status(401).json({ error: 'Not signed in' });
  return res.json(await trustScore(Number(req.user.id)));
}

const DOMAIN_RE = /^(?=.{4,253}$)(?!-)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
function normalizeDomain(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const d = v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  return DOMAIN_RE.test(d) && !net.isIP(d) ? d : null;
}

function instructions(domain: string, code: string) {
  return {
    domain,
    code,
    dnsTxt: { name: domain, value: `linkedtrust-verify=${code}` },
    file: { url: `https://${domain}/.well-known/linkedtrust.txt`, contents: code },
  };
}

// POST /api/trust/domains {domain} — the code to publish for this domain.
export async function startDomainProof(req: AuthRequest, res: Response): Promise<Response | void> {
  if (!req.user?.id) return res.status(401).json({ error: 'Not signed in' });
  const userId = Number(req.user.id);
  const domain = normalizeDomain(req.body?.domain);
  if (!domain) return res.status(400).json({ error: 'A domain name like example.org is required' });
  const existing = await prisma.$queryRaw<{ code: string; verified_at: Date | null }[]>`
    SELECT code, verified_at FROM user_domain_proofs WHERE user_id = ${userId} AND domain = ${domain}
  `;
  if (existing.length) {
    return res.json({ ...instructions(domain, existing[0].code), verified: !!existing[0].verified_at });
  }
  const code = crypto.randomBytes(16).toString('hex');
  await prisma.$executeRaw`
    INSERT INTO user_domain_proofs (user_id, domain, code) VALUES (${userId}, ${domain}, ${code})
  `;
  return res.json({ ...instructions(domain, code), verified: false });
}

function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224);
  }
  const v = ip.toLowerCase();
  return !(v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:'));
}

async function fileHasCode(domain: string, code: string): Promise<boolean> {
  try {
    const addrs = await dns.promises.lookup(domain, { all: true });
    if (!addrs.length || !addrs.every((a) => isPublicAddress(a.address))) return false;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(`https://${domain}/.well-known/linkedtrust.txt`, { redirect: 'manual', signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return false;
    return (await r.text()).slice(0, 4096).includes(code);
  } catch {
    return false;
  }
}

async function dnsHasCode(domain: string, code: string): Promise<boolean> {
  try {
    const records = await dns.promises.resolveTxt(domain);
    return records.some((parts) => parts.join('') === `linkedtrust-verify=${code}`);
  } catch {
    return false;
  }
}

// POST /api/trust/domains/verify {domain} — check the published code.
export async function verifyDomainProof(req: AuthRequest, res: Response): Promise<Response | void> {
  if (!req.user?.id) return res.status(401).json({ error: 'Not signed in' });
  const userId = Number(req.user.id);
  const domain = normalizeDomain(req.body?.domain);
  if (!domain) return res.status(400).json({ error: 'A domain name like example.org is required' });
  const rows = await prisma.$queryRaw<{ code: string; verified_at: Date | null }[]>`
    SELECT code, verified_at FROM user_domain_proofs WHERE user_id = ${userId} AND domain = ${domain}
  `;
  if (!rows.length) return res.status(404).json({ error: 'Start with POST /api/trust/domains' });
  const { code } = rows[0];
  const method = (await dnsHasCode(domain, code)) ? 'dns-txt' : (await fileHasCode(domain, code)) ? 'well-known-file' : null;
  if (!method) {
    return res.status(422).json({ verified: false, ...instructions(domain, code) });
  }
  await prisma.$executeRaw`
    UPDATE user_domain_proofs SET verified_at = NOW(), method = ${method} WHERE user_id = ${userId} AND domain = ${domain}
  `;
  forgetTrustScore(userId);
  return res.json({ verified: true, domain, method, trust: await trustScore(userId) });
}
