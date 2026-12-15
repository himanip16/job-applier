/**
 * Analyze pending questions to identify missing profile facts.
 *
 * This script looks at all NEEDS_INPUT applications and their pending questions
 * to identify common gaps that could be filled by adding profile facts.
 */

import { prisma } from '../lib/db.js';

async function analyzeGaps() {
  console.log('Analyzing pending questions for gap patterns...');

  const pendingQuestions = await prisma.pendingQuestion.findMany({
    where: { answeredAt: null },
    include: {
      application: {
        include: {
          profile: {
            include: {
              facts: true,
            },
          },
        },
      },
    },
  });

  console.log(`Found ${pendingQuestions.length} unanswered questions`);

  // Group by reason
  const byReason = new Map<string, { count: number; examples: string[] }>();
  const byLabel = new Map<string, { count: number; examples: string[] }>();

  for (const q of pendingQuestions) {
    // Group by reason
    const reason = q.reason;
    if (!byReason.has(reason)) {
      byReason.set(reason, { count: 0, examples: [] });
    }
    const reasonGroup = byReason.get(reason)!;
    reasonGroup.count++;
    if (reasonGroup.examples.length < 3) {
      reasonGroup.examples.push(q.rawLabel);
    }

    // Group by label (normalized)
    const label = q.rawLabel.toLowerCase().trim();
    if (!byLabel.has(label)) {
      byLabel.set(label, { count: 0, examples: [] });
    }
    const labelGroup = byLabel.get(label)!;
    labelGroup.count++;
    if (labelGroup.examples.length < 3) {
      labelGroup.examples.push(q.applicationId);
    }
  }

  console.log('\n=== GAPS BY REASON ===');
  for (const [reason, data] of [...byReason.entries()].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`\n${reason}: ${data.count} occurrences`);
    console.log(`  Example questions: ${data.examples.join(', ')}`);
  }

  console.log('\n=== TOP 10 MOST COMMON QUESTIONS ===');
  for (const [label, data] of [...byLabel.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10)) {
    console.log(`\n"${label}": ${data.count} times`);
  }

  // Check for common missing facts
  console.log('\n=== SUGGESTED PROFILE FACTS TO ADD ===');

  const suggestedFacts = [
    { key: 'employment.company_1', label: 'Most recent company name' },
    { key: 'employment.title_1', label: 'Most recent job title' },
    { key: 'employment.start_date_1', label: 'Most recent start date' },
    { key: 'employment.end_date_1', label: 'Most recent end date (if applicable)' },
    { key: 'education.school_1', label: 'University name' },
    { key: 'education.degree_1', label: 'Degree obtained' },
    { key: 'education.field_1', label: 'Field of study' },
    { key: 'education.graduation_year_1', label: 'Graduation year' },
    { key: 'contact.phone_extension', label: 'Phone extension (if applicable)' },
    { key: 'links.portfolio', label: 'Portfolio URL' },
    { key: 'links.github', label: 'GitHub profile' },
    { key: 'links.blog', label: 'Blog URL' },
  ];

  const allProfiles = await prisma.profile.findMany({
    include: { facts: true },
  });

  for (const suggestion of suggestedFacts) {
    const missingCount = allProfiles.filter(
      p => !p.facts.some(f => f.key === suggestion.key)
    ).length;

    if (missingCount > 0) {
      console.log(`\n${suggestion.label} (${suggestion.key}): missing from ${missingCount}/${allProfiles.length} profiles`);
    }
  }

  await prisma.$disconnect();
}

analyzeGaps().catch(console.error);
