import { prisma } from './src/lib/db.js';

async function checkApplications() {
  const applications = await prisma.application.findMany({
    where: {
      status: {
        in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'PREPARING', 'FILLING', 'REVIEW', 'SUBMITTING']
      }
    },
    include: {
      job: {
        select: {
          url: true,
          company: true,
          title: true
        }
      },
      profile: {
        select: {
          email: true
        }
      }
    },
    orderBy: {
      createdAt: 'desc'
    }
  });

  console.log(`Found ${applications.length} applications in non-final status:`);
  console.log('\n');

  for (const app of applications) {
    console.log(`Application ID: ${app.id}`);
    console.log(`Job: ${app.job.company} - ${app.job.title}`);
    console.log(`Status: ${app.status}`);
    console.log(`Blocked Reason: ${app.blockedReason || 'None'}`);
    console.log(`Submitted At: ${app.submittedAt || 'Not submitted'}`);
    console.log(`Profile: ${app.profile.email}`);
    console.log(`Created: ${app.createdAt.toISOString()}`);
    console.log(`---\n`);
  }

  await prisma.$disconnect();
}

checkApplications().catch(console.error);
