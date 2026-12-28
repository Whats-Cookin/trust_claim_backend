// A blocked account is turned away whichever way it comes in; everyone else is not.
import jwt from 'jsonwebtoken';
process.env.ACCESS_SECRET = 'a-secret-long-enough-for-this-test-only';
import { optionalToken, verifyToken } from '../src/lib/auth';
import { isBlocked } from '../src/lib/blockedUsers';

beforeEach(() => { process.env.LT_BLOCKED_USERS = '283, 290'; });

it('goes by the whole id', () => {
  expect([283, '290', 28, 2830, null, undefined, ''].map(isBlocked)).toEqual([true, true, false, false, false, false, false]);
  delete process.env.LT_BLOCKED_USERS;
  expect(isBlocked(283)).toBe(false);
});

it.each([['verifyToken', verifyToken], ['optionalToken', optionalToken]])('%s refuses its token', (_, check) => {
  const come = (userId: string) => {
    const res: any = { json: jest.fn() };
    res.status = jest.fn(() => res);
    const next = jest.fn();
    check({ headers: { authorization: `Bearer ${jwt.sign({ userId, type: 'access' }, process.env.ACCESS_SECRET!)}` } } as any, res, next);
    return [res.status.mock.calls[0]?.[0], next.mock.calls.length];
  };
  expect(come('283')).toEqual([401, 0]);
  expect(come('227')).toEqual([undefined, 1]);
});
