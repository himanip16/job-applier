/**
 * Cluster open PendingQuestion rows by canonical key and diagnose where the
 * answer ladder stopped: no rule, no profile fact, no bank entry, or a bank
 * entry the wording/option checks rejected.
 *
 * Read-only. Run with:
 *   pnpm --filter @ja/server exec tsx src/scripts/clusterPending.ts
 */
import { prisma } from '../lib/db.js';
import { cosine, matchCanonical, normalizeLabel, vectorize, type SparseVector } from '@ja/shared';

const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function main() {
  const rows = await prisma.pendingQuestion.findMany({
    where: { answeredAt: null },
    include: {
      application: {
        select: {
          profileId: true,
          job: { select: { company: true, title: true } },
          profile: { select: { facts: { select: { key: true, label: true, value: true } } } },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`${rows.length} open question(s)\n`);

  const profileIds = [...new Set(rows.map((r) => r.application.profileId))];
  const answersByProfile = new Map<string, Awaited<ReturnType<typeof bankFor>>>();
  for (const profileId of profileIds) answersByProfile.set(profileId, await bankFor(profileId));

  interface Cluster {
    key: string;
    canonical: string | null;
    count: number;
    kinds: Set<string>;
    reasons: Map<string, number>;
    options: number;
    examples: string[];
    companies: Set<string>;
  }
  const clusterKey = (label: string) => matchCanonical(label)?.key ?? `label:${normalizeLabel(label)}`;
  const clusters = new Map<string, Cluster>();
  for (const row of rows) {
    const canonical = matchCanonical(row.rawLabel)?.key ?? null;
    const key = canonical ?? `label:${normalizeLabel(row.rawLabel)}`;
    let c = clusters.get(key);
    if (!c) {
      c = { key, canonical, count: 0, kinds: new Set(), reasons: new Map(), options: 0, examples: [], companies: new Set() };
      clusters.set(key, c);
    }
    c.count++;
    c.kinds.add(row.fieldKind);
    c.reasons.set(row.reason, (c.reasons.get(row.reason) ?? 0) + 1);
    c.options = Math.max(c.options, Array.isArray(row.options) ? row.options.length : 0);
    if (c.examples.length < 2) c.examples.push(short(row.rawLabel));
    c.companies.add(row.application.job.company);
  }

  const sorted = [...clusters.values()].sort((a, b) => b.count - a.count);
  const causeWeights = new Map<string, number>();
  let shown = 0;
  for (const c of sorted) {
    const row = rows.find((r) => clusterKey(r.rawLabel) === c.key)!;
    const facts = row.application.profile.facts;
    const answers = answersByProfile.get(row.application.profileId) ?? [];
    const norm = normalizeLabel(row.rawLabel);
    const fact = c.canonical ? facts.find((f) => f.key === c.canonical) : undefined;
    const bankCanonical = c.canonical ? answers.find((a) => a.canonicalKey === c.canonical) : undefined;
    const bankExact = answers.find((a) => a.normalizedLabel === norm);
    const target = vectorize(row.rawLabel);
    let best: { sim: number; label: string; value: string } | null = null;
    for (const a of answers) {
      const sim = cosine(target, a.vector as SparseVector);
      if (!best || sim > best.sim) best = { sim, label: a.rawLabel, value: a.displayValue };
    }
    const cause = !c.canonical
      ? 'no canonical rule'
      : fact || bankCanonical
        ? 'rule/fact exists but the field could not be shaped'
        : bankExact
          ? 'bank has the same label'
          : best && best.sim >= 0.5
            ? 'bank has a similar label'
            : 'nothing stored for it';

    causeWeights.set(cause, (causeWeights.get(cause) ?? 0) + c.count);
    if (shown >= 25) continue;

    console.log(`${String(c.count).padStart(3)} x ${c.canonical ?? c.examples[0]}`);
    console.log(`      reasons=${[...c.reasons].map(([r, n]) => `${r}:${n}`).join(',')} kinds=${[...c.kinds].join(',')} options=${c.options} companies=${c.companies.size}`);
    console.log(`      fact=${fact ? short(fact.value, 70) : '-'}`);
    console.log(`      bankKey=${bankCanonical ? short(bankCanonical.displayValue, 50) : '-'} bankExact=${bankExact ? short(bankExact.displayValue, 50) : '-'}`);
    console.log(`      bestFuzzy=${best ? `${best.sim.toFixed(2)} "${short(best.label, 60)}" -> ${short(best.value, 50)}` : '-'}`);
    console.log(`      cause=${cause}`);
    if (c.examples.length > 1) console.log(`      also: ${c.examples.slice(1).join(' || ')}`);
    console.log();
    shown++;
  }

  console.log('=== cause summary (all rows) ===');
  for (const [cause, count] of [...causeWeights].sort((a, b) => b[1] - a[1])) {
    console.log(`${String(count).padStart(3)} rows: ${cause}`);
  }
  console.log();

  console.log('=== candidate sources for the top 10 ===');
  for (const c of sorted.slice(0, 10)) {
    const row = rows.find((r) => clusterKey(r.rawLabel) === c.key)!;
    const facts = row.application.profile.facts;
    const answers = answersByProfile.get(row.application.profileId) ?? [];
    const words = normalizeLabel(row.rawLabel).split(' ').filter((w) => w.length > 3);
    const relatedFacts = facts.filter((f) => c.canonical
      ? f.key === c.canonical || f.key.startsWith(`${c.canonical.split('.')[0]}.`)
      : words.some((w) => `${f.key} ${f.label} ${f.value}`.toLowerCase().includes(w)));
    const target = vectorize(row.rawLabel);
    const relatedAnswers = answers
      .map((a) => ({ ...a, sim: cosine(target, a.vector as SparseVector) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 3);
    console.log(`\n## ${c.count} x ${c.canonical ?? c.examples[0]}`);
    for (const f of relatedFacts.slice(0, 6)) console.log(`   fact ${f.key} (${f.label}): ${short(f.value, 120)}`);
    for (const a of relatedAnswers) console.log(`   bank ${a.sim.toFixed(2)} [${a.source}] ${short(a.rawLabel, 70)} -> ${short(a.displayValue, 70)}`);
  }

  await prisma.$disconnect();
}

function bankFor(profileId: string) {
  return prisma.answer.findMany({
    where: { profileId },
    select: { rawLabel: true, normalizedLabel: true, displayValue: true, vector: true, canonicalKey: true, source: true },
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
