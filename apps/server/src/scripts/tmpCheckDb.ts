import { prisma } from '../lib/db.js';
async function main() {
  const companies = await prisma.company.count();
  const enabled = await prisma.company.count({ where: { enabled: true } });
  const profiles = await prisma.profile.count();
  const leads = await prisma.jobLead.count();
  console.log({ companies, enabled, profiles, leads });
  const bySource = await prisma.company.groupBy({ by: ['source'], _count: true });
  console.log(bySource);
}
main().finally(() => prisma.$disconnect());
