const fs = require('fs');

function parseMinSalary(sde2_ctc_lpa) {
  if (!sde2_ctc_lpa || sde2_ctc_lpa === "") {
    return null; // Unknown, keep it
  }

  // Handle "150+ (offshore)" - extract the number before +
  const plusMatch = sde2_ctc_lpa.match(/^(\d+)\+/);
  if (plusMatch) {
    return parseInt(plusMatch[1], 10);
  }

  // Handle range "55-110"
  const rangeMatch = sde2_ctc_lpa.match(/^(\d+)-/);
  if (rangeMatch) {
    return parseInt(rangeMatch[1], 10);
  }

  // Handle single number
  const singleMatch = sde2_ctc_lpa.match(/^(\d+)$/);
  if (singleMatch) {
    return parseInt(singleMatch[1], 10);
  }

  return null; // Unknown format, keep it
}

const filePath = '/Users/himani/Documents/projects/job-applier/companies_50lpa.json';
const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

// List all companies with known salaries to verify
const withSalary = data.filter(c => c.sde2_ctc_lpa && c.sde2_ctc_lpa !== "");
console.log('Companies with known salaries:');
withSalary.forEach(c => {
  const minSalary = parseMinSalary(c.sde2_ctc_lpa);
  console.log(`- ${c.company}: ${c.sde2_ctc_lpa} (min: ${minSalary})`);
});

const removed = data.filter(company => {
  const minSalary = parseMinSalary(company.sde2_ctc_lpa);

  // Remove if we know the salary and it's < 40
  if (minSalary !== null && minSalary < 40) {
    return true;
  }

  return false;
});

const filtered = data.filter(company => {
  const minSalary = parseMinSalary(company.sde2_ctc_lpa);

  // Keep if unknown (null) or if min salary >= 40
  if (minSalary === null) {
    return true;
  }

  return minSalary >= 40;
});

console.log(`\nOriginal count: ${data.length}`);
console.log(`Filtered count: ${filtered.length}`);
console.log(`Removed: ${removed.length}`);

if (removed.length > 0) {
  console.log('\nCompanies to be removed:');
  removed.forEach(c => {
    console.log(`- ${c.company}: ${c.sde2_ctc_lpa}`);
  });
}

// Write back
fs.writeFileSync(filePath, JSON.stringify(filtered, null, 2));
console.log('File updated successfully');
