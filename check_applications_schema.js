const { PrismaClient } = require('./generated/prisma');
const prisma = new PrismaClient();

async function main() {
  const columns = await prisma.$queryRaw`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_name = 'applications'
    ORDER BY ordinal_position
  `;
  console.log('=== Applications table columns ===');
  console.log(columns);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
