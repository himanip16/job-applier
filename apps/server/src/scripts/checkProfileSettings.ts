import { prisma } from '../lib/db.js';

async function checkProfileSettings() {
  console.log('=== Profile Discovery Settings ===\n');

  const profile = await prisma.profile.findFirst({
    select: {
      id: true,
      email: true,
      discoveryCountry: true,
      discoveryOpenToIndia: true,
      countryCode: true,
      city: true,
      region: true,
      country: true,
      resumeText: true,
      summary: true,
      resumeKeywords: true,
      preferredWorkMode: true,
      preferredLocation: true,
      willingToRelocate: true,
    },
  });

  if (!profile) {
    console.log('No profile found!');
    await prisma.$disconnect();
    return;
  }

  console.log(`Email: ${profile.email}`);
  console.log(`Discovery Country: ${profile.discoveryCountry || 'Not set'}`);
  console.log(`Open to India: ${profile.discoveryOpenToIndia}`);
  console.log(`Profile Country: ${profile.country || 'Not set'} (${profile.countryCode || 'No code'})`);
  console.log(`City: ${profile.city || 'Not set'}`);
  console.log(`Region: ${profile.region || 'Not set'}`);
  console.log(`Preferred Work Mode: ${profile.preferredWorkMode || 'Any'}`);
  console.log(`Preferred Location: ${profile.preferredLocation || 'Any'}`);
  console.log(`Willing to Relocate: ${profile.willingToRelocate}`);
  console.log(`Has Resume: ${profile.resumeText ? 'Yes' : 'No'}`);
  console.log(`Has Summary: ${profile.summary ? 'Yes' : 'No'}`);
  console.log(`Has Resume Keywords: ${profile.resumeKeywords ? 'Yes' : 'No'}`);

  if (profile.resumeKeywords) {
    console.log('\nResume Keywords:');
    const keywords = profile.resumeKeywords as Array<{ keyword: string; weight: number; category: string }>;
    console.log(keywords.slice(0, 10).map(k => `  - ${k.keyword} (weight: ${k.weight}, category: ${k.category})`).join('\n'));
  }

  await prisma.$disconnect();
}

checkProfileSettings().catch(console.error);
