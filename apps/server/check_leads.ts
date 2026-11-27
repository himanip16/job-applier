import { prisma } from './src/lib/db.js';

async function checkLeads() {
  const leads = await prisma.jobLead.findMany({
    where: {
      status: 'SHORTLISTED',
      applicationId: {
        not: null
      }
    },
    orderBy: {
      discoveredAt: 'desc'
    }
  });

  const applicationIds = leads.map(l => l.applicationId).filter(Boolean) as string[];

  const applications = await prisma.application.findMany({
    where: {
      id: {
        in: applicationIds
      }
    },
    select: {
      id: true,
      status: true,
      blockedReason: true,
      submittedAt: true
    }
  });

  const appMap = new Map(applications.map(a => [a.id, a]));

  console.log(`Found ${leads.length} leads with application IDs (SHORTLISTED):`);
  console.log('\n');

  for (const lead of leads.slice(0, 10)) {
    const app = lead.applicationId ? appMap.get(lead.applicationId) : null;
    console.log(`Lead ID: ${lead.id}`);
    console.log(`Job: ${lead.companyName} - ${lead.title}`);
    console.log(`Status: ${lead.status}`);
    console.log(`Application ID: ${lead.applicationId}`);
    console.log(`Application Status: ${app?.status || 'Unknown'}`);
    console.log(`Blocked Reason: ${app?.blockedReason || 'None'}`);
    console.log(`Submitted At: ${app?.submittedAt || 'Not submitted'}`);
    console.log(`---\n`);
  }

  await prisma.$disconnect();
}

checkLeads().catch(console.error);
