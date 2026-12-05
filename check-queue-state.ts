import { prisma } from './apps/server/src/lib/db.js';

async function main() {
  // List all tables to check the correct name
  const tables = await prisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `;
  console.log('Tables in database:');
  console.table(tables);

  // Use Prisma client to query applications (safer)
  const queuedRows = await prisma.application.findMany({
    where: { status: 'QUEUED' },
    select: {
      id: true,
      status: true,
      executionRequested: true,
      executionOwner: true,
      deadLettered: true,
      dryRun: true,
      updatedAt: true,
    },
  });

  console.log('\nQUEUED rows details:');
  console.table(queuedRows);

  // Group by status, executionRequested, owned, deadLettered
  const allApps = await prisma.application.findMany({
    select: {
      status: true,
      executionRequested: true,
      executionOwner: true,
      deadLettered: true,
    },
  });

  const grouped = allApps.reduce((acc, app) => {
    const key = `${app.status}|${app.executionRequested}|${app.executionOwner ? 'owned' : 'not-owned'}|${app.deadLettered}`;
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  console.log('\nGrouped by status, executionRequested, owned, deadLettered:');
  console.table(Object.entries(grouped).map(([key, count]) => {
    const [status, executionRequested, owned, deadLettered] = key.split('|');
    return { status, executionRequested, owned, deadLettered, count };
  }));

  await prisma.$disconnect();
}

main().catch(console.error);
