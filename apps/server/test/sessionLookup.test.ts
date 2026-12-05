import type { FastifyRequest } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ findUnique: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() }));
vi.mock('../src/lib/db.js', () => ({ prisma: { session: db } }));
import { currentUser, destroySession } from '../src/auth/sessions.js';

const request = (token = 'session') => ({ headers: { cookie: `ja_session=${token}` } }) as FastifyRequest;
const user = { id: 'user-1', email: 'test@example.com' };

beforeEach(() => {
  vi.resetAllMocks();
  db.findUnique.mockResolvedValue({ id: 'session-1', expiresAt: new Date(Date.now() + 60_000), user });
  db.delete.mockResolvedValue({});
  db.deleteMany.mockResolvedValue({ count: 1 });
});

describe('request-scoped session lookup', () => {
  it('shares one query between concurrent callers and the later route handler', async () => {
    const req = request();
    expect(await Promise.all([currentUser(req), currentUser(req)])).toEqual([user, user]);
    expect(await currentUser(req)).toEqual(user);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('checks again on the next request so logout immediately revokes access', async () => {
    expect(await currentUser(request())).toEqual(user);
    await destroySession('session');
    db.findUnique.mockResolvedValue(null);
    expect(await currentUser(request())).toBeNull();
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('does not share authentication between different users', async () => {
    const other = { id: 'user-2', email: 'other@example.com' };
    db.findUnique.mockResolvedValueOnce({ expiresAt: new Date(Date.now() + 60_000), user: other });
    expect(await currentUser(request('other'))).toEqual(other);
    expect(await currentUser(request())).toEqual(user);
  });

  it('rejects and removes an expired session only once per request', async () => {
    db.findUnique.mockResolvedValue({ id: 'expired', expiresAt: new Date(0), user });
    const req = request();
    expect(await Promise.all([currentUser(req), currentUser(req)])).toEqual([null, null]);
    expect(db.delete).toHaveBeenCalledTimes(1);
    expect(db.delete).toHaveBeenCalledWith({ where: { id: 'expired' } });
  });

  it('does not query for an anonymous request', async () => {
    expect(await currentUser({ headers: {} } as FastifyRequest)).toBeNull();
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('fails closed on a database error and retries on a new request', async () => {
    db.findUnique.mockRejectedValueOnce(new Error('unavailable'));
    const req = request();
    expect(await currentUser(req)).toBeNull();
    expect(await currentUser(req)).toBeNull();
    expect(await currentUser(request())).toEqual(user);
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });
});
