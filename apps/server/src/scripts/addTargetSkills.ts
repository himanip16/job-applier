import { prisma } from '../lib/db.js';

async function addTargetSkills() {
  console.log('=== Adding Target Skills to Profile ===\n');

  const profile = await prisma.profile.findFirst();
  if (!profile) {
    console.log('No profile found!');
    await prisma.$disconnect();
    return;
  }

  console.log(`Profile: ${profile.email}\n`);

  // Check existing target skills
  const existingSkills = await prisma.profileFact.findMany({
    where: { profileId: profile.id, key: 'preference.target_skills' },
  });

  if (existingSkills.length > 0) {
    console.log('Existing target skills:');
    for (const fact of existingSkills) {
      console.log(`  ${fact.value}`);
    }
    console.log('\nNo changes made.');
    await prisma.$disconnect();
    return;
  }

  // Add target skills based on resume keywords
  const targetSkills = 'go, golang, kafka, aws, typescript, react, backend, platform';

  await prisma.profileFact.create({
    data: {
      profileId: profile.id,
      key: 'preference.target_skills',
      label: 'Target Skills',
      value: targetSkills,
      kind: 'LIST',
    },
  });

  console.log(`Added target skills: ${targetSkills}\n`);

  // Also add primary role preference
  const existingRole = await prisma.profileFact.findMany({
    where: { profileId: profile.id, key: 'preference.primary_role' },
  });

  if (existingRole.length === 0) {
    await prisma.profileFact.create({
      data: {
        profileId: profile.id,
        key: 'preference.primary_role',
        label: 'Primary Role',
        value: 'Backend Engineer',
        kind: 'TEXT',
      },
    });
    console.log('Added primary role: Backend Engineer\n');
  }

  await prisma.$disconnect();
}

addTargetSkills().catch(console.error);
