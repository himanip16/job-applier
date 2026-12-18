import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerCompanyRoutes, REJECT_CATEGORIES } = await import('../src/routes/companies.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp } = await import('./helpers/routes.js');

const app = makeApp();
registerCompanyRoutes(app, requireProfile);

beforeEach(async () => {
  // TRUNCATE CASCADE because postings and leads point at companies.
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "companies" CASCADE');
});

const add = (body: unknown) => app.inject({ method: 'POST', url: '/api/companies', payload: body as object });

describe('company routes', () => {
  it('lists the supported sources and rejection categories', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sources' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const ids = body.sources.map((s: { id: string }) => s.id);
    expect(ids).toContain('greenhouse');
    expect(ids).toContain('workday');
    expect(ids[ids.length - 1]).toBe('careers-page');
    expect(body.rejectCategories).toEqual(REJECT_CATEGORIES);
    expect(typeof body.searchConfigured).toBe('boolean');
  });

  it('lists companies alphabetically', async () => {
    await prisma.company.createMany({
      data: [
        { name: 'Zeta', source: 'greenhouse', handle: 'zeta' },
        { name: 'Alpha', source: 'lever', handle: 'alpha' },
      ],
    });
    const res = await app.inject({ method: 'GET', url: '/api/companies' });
    expect(res.json().companies.map((c: { name: string }) => c.name)).toEqual(['Alpha', 'Zeta']);
  });

  it('adds a company', async () => {
    const res = await add({ name: 'Acme', source: 'greenhouse', handle: 'acme' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.company).toMatchObject({ name: 'Acme', source: 'greenhouse', handle: 'acme', enabled: true });
    expect(body.deduplicated).toBeUndefined();
  });

  it('collapses the same company on the same board onto one row, re-enabling it', async () => {
    const first = (await add({ name: 'Abnormal', source: 'greenhouse', handle: 'abnormal' })).json().company;
    await prisma.company.update({ where: { id: first.id }, data: { enabled: false } });

    const res = await add({ name: '  abnormal ', source: 'greenhouse', handle: 'abnormalsecurity' });
    const body = res.json();
    expect(body.deduplicated).toBe(true);
    expect(body.company.id).toBe(first.id);
    expect(body.company.enabled).toBe(true);
    expect(body.company.handle).toBe('abnormal');
    expect(await prisma.company.count()).toBe(1);
  });

  it('keeps one row per source and handle, updating the name', async () => {
    const first = (await add({ name: 'Old Name', source: 'lever', handle: 'same-handle' })).json().company;
    const second = (await add({ name: 'New Name', source: 'lever', handle: 'same-handle' })).json().company;
    expect(second.id).toBe(first.id);
    expect(second.name).toBe('New Name');
    expect(await prisma.company.count()).toBe(1);
  });

  it('rejects an unknown source', async () => {
    const res = await add({ name: 'Acme', source: 'myspace', handle: 'acme' });
    expect(res.statusCode).toBe(400);
  });

  it('deletes a company', async () => {
    const company = await prisma.company.create({ data: { name: 'Gone', source: 'ashby', handle: 'gone' } });
    const res = await app.inject({ method: 'DELETE', url: `/api/companies/${company.id}` });
    expect(res.statusCode).toBe(200);
    expect(await prisma.company.findUnique({ where: { id: company.id } })).toBeNull();
  });
});
