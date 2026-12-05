#!/usr/bin/env tsx
/**
 * Extract experience and education information from a resume.
 *
 * Usage: npx tsx extract-resume-info.ts <path-to-resume>
 *
 * This script reads a resume file, extracts text, and uses an LLM to parse
 * out structured experience and education information.
 */

import path from 'node:path';
import { extractResumeText } from '../lib/resumeText.js';
import { extractResumeInfo, formatExperienceForForm, formatEducationForForm } from '../resume/extractInfo.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: npx tsx extract-resume-info.ts <path-to-resume>');
    process.exit(1);
  }

  // Resolve path relative to the project root or make it absolute
  let resumePath = args[0];
  if (!resumePath) {
    console.error('Error: No resume path provided');
    process.exit(1);
  }
  if (!path.isAbsolute(resumePath)) {
    // If relative, resolve from the current working directory
    resumePath = path.resolve(process.cwd(), resumePath);
  }

  const ext = path.extname(resumePath).toLowerCase();

  console.log(`Extracting info from: ${resumePath}`);

  try {
    // Extract text from resume
    console.log('\n📄 Extracting text from resume...');
    const mimeType = ext === '.pdf' ? 'application/pdf' :
                     ext === '.docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' :
                     'text/plain';
    const resumeText = await extractResumeText(resumePath, mimeType);

    console.log(`✓ Extracted ${resumeText.split(/\s+/).length} words`);

    // Use LLM to parse experience and education
    console.log('\n🤖 Parsing experience and education...');
    const info = await extractResumeInfo(resumeText);

    // Display results
    console.log('\n' + '='.repeat(60));
    console.log('EXPERIENCE');
    console.log('='.repeat(60));

    if (info.experience.length === 0) {
      console.log('No experience found');
    } else {
      info.experience.forEach((exp, i) => {
        console.log(`\n${i + 1}. ${exp.title} at ${exp.company}`);
        if (exp.location) console.log(`   Location: ${exp.location}`);
        console.log(`   Period: ${exp.startDate} - ${exp.isCurrent ? 'Present' : exp.endDate || '???'}`);
        if (exp.description) {
          console.log(`   Description: ${exp.description}`);
        }
      });
    }

    console.log('\n' + '='.repeat(60));
    console.log('EDUCATION');
    console.log('='.repeat(60));

    if (info.education.length === 0) {
      console.log('No education found');
    } else {
      info.education.forEach((edu, i) => {
        console.log(`\n${i + 1}. ${edu.degree}`);
        if (edu.field) console.log(`   Field: ${edu.field}`);
        console.log(`   Institution: ${edu.institution}`);
        if (edu.location) console.log(`   Location: ${edu.location}`);
        console.log(`   Graduated: ${edu.endDate}`);
        if (edu.gpa) console.log(`   GPA: ${edu.gpa}`);
        if (edu.honors) console.log(`   Honors: ${edu.honors}`);
      });
    }

    // Output formatted for forms
    console.log('\n' + '='.repeat(60));
    console.log('FORMATTED FOR APPLICATION FORMS');
    console.log('='.repeat(60));

    console.log('\nExperience (copy-paste ready):');
    console.log(formatExperienceForForm(info.experience));

    console.log('\nEducation (copy-paste ready):');
    console.log(formatEducationForForm(info.education));

    // Output as JSON for programmatic use
    console.log('\n' + '='.repeat(60));
    console.log('JSON OUTPUT');
    console.log('='.repeat(60));
    console.log(JSON.stringify(info, null, 2));

  } catch (error) {
    console.error('\n❌ Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main();
