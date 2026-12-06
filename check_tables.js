const { PrismaClient } = require('./generated/prisma');
const prisma = new PrismaClient();

async function main() {
  const tables = await prisma.$queryRaw`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
    ORDER BY table_name
  `;
  console.log('=== Tables in database ===');
  console.log(tables);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
