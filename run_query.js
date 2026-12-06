const { PrismaClient } = require('./generated/prisma');
const prisma = new PrismaClient();

async function main() {
  // Query 1: Greenhouse blocked reasons
  const greenhouseReasons = await prisma.$queryRaw`
    SELECT a."blockedReason", count(*) AS n
    FROM applications a
    WHERE a."jobId" IN (SELECT id FROM jobs WHERE "applyUrl" LIKE '%greenhouse%')
      AND a.status IN ('NEEDS_HUMAN','NEEDS_INPUT')
    GROUP BY 1
    ORDER BY n DESC
  `;
  console.log('=== Greenhouse Blocked Reasons ===');
  console.log(greenhouseReasons);

  // Query 2: Pending questions
  const questions = await prisma.$queryRaw`
    SELECT lower(trim("rawLabel")) AS q, count(*) AS n
    FROM pending_questions
    GROUP BY 1
    ORDER BY n DESC
    LIMIT 30
  `;
  console.log('\n=== Top 30 Pending Questions ===');
  console.log(questions);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
