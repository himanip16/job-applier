import { findJobs } from '../discovery/findJobs.js';
import { prisma } from '../lib/db.js';

async function runManualDiscovery() {
  console.log('=== Running Manual Job Discovery ===\n');

  const profile = await prisma.profile.findFirst();
  if (!profile) {
    console.log('No profile found!');
    await prisma.$disconnect();
    return;
  }

  console.log(`Profile: ${profile.email}\n`);
  console.log('Starting job discovery (this may take several minutes)...\n');

  try {
    const report = await findJobs(profile.id, {
      maxBoards: 10, // Limit to 10 companies for testing
      deepScoreTop: 10,
      mode: 'incremental',
      // Don't use catalogOnly - fetch fresh jobs
    });

    console.log('\n=== Discovery Report ===\n');
    console.log(`Plan Source: ${report.planSource}`);
    console.log(`Role Titles: ${report.roleTitles.join(', ')}`);
    console.log(`Queries: ${report.queries.map(q => `${q.query} (${q.hits} hits)`).join(', ')}`);
    console.log(`\nCompanies Read: ${report.boards.length}`);
    console.log(`Jobs Fetched: ${report.jobsFetched}`);
    console.log(`New Leads: ${report.newLeads}`);
    console.log(`Deep Scored: ${report.deepScored}`);
    console.log(`\nRejections:`);
    console.log(`  Too Old: ${report.skippedTooOld}`);
    console.log(`  Wrong Domain: ${report.skippedWrongDomain}`);
    console.log(`  Off Plan: ${report.skippedOffPlan}`);
    console.log(`  Other Country: ${report.skippedOtherCountry}`);
    console.log(`  Too Senior: ${report.skippedTooSenior}`);
    console.log(`  Too Junior: ${report.skippedTooJunior}`);
    console.log(`  Already Seen: ${report.skippedAlreadySeen}`);

    if (report.errors.length > 0) {
      console.log(`\nErrors (${report.errors.length}):`);
      for (const error of report.errors.slice(0, 5)) {
        console.log(`  ${error.where}: ${error.error}`);
      }
    }

    if (report.notes.length > 0) {
      console.log(`\nNotes:`);
      for (const note of report.notes) {
        console.log(`  - ${note}`);
      }
    }

    console.log('\n=== Board Outcomes ===\n');
    for (const board of report.boards.slice(0, 10)) {
      const status = board.error ? `FAILED: ${board.error}` : `${board.openings} openings, ${board.kept} kept`;
      console.log(`${board.company} (${board.source}): ${status}`);
    }

  } catch (err) {
    console.error('Discovery failed:', err);
  }

  await prisma.$disconnect();
}

runManualDiscovery().catch(console.error);
