import { prisma } from '../lib/db.js';
import { buildSearchPlan } from '../discovery/searchQueries.js';

async function checkRolePlan() {
  console.log('=== Checking Actual Role Plan ===\n');

  const profiles = await prisma.profile.findMany({ take: 1 });
  if (profiles.length === 0) {
    console.log('No profiles found!');
    await prisma.$disconnect();
    return;
  }

  const profile = profiles[0];
  if (!profile) {
    console.log('Profile is null!');
    await prisma.$disconnect();
    return;
  }
  console.log(`Profile: ${profile.email}\n`);

  try {
    const plan = await buildSearchPlan(profile.id, { maxQueries: 6 });
    console.log('Generated role plan:');
    console.log(`  Source: ${plan.source}`);
    console.log(`  Role titles: ${plan.roleTitles.join(', ')}`);
    console.log(`  Queries: ${plan.queries.join(', ')}`);
    console.log(`  Target skills: ${plan.targetSkills?.join(', ') || 'none'}`);
    console.log(`  Notes: ${plan.notes.join('; ')}`);
  } catch (err) {
    console.log(`Error building plan: ${(err as Error).message}`);
  }

  await prisma.$disconnect();
}

checkRolePlan().catch(console.error);
