import { prisma } from '../lib/db.js';

async function checkSchedulerLeases() {
  console.log('=== Scheduler Lease Status ===\n');

  const leases = await prisma.schedulerLease.findMany({
    orderBy: { heartbeatAt: 'desc' },
  });

  if (leases.length === 0) {
    console.log('No scheduler leases found. Jobs may not have run yet.');
    return;
  }

  const now = new Date();

  for (const lease of leases) {
    const isExpired = lease.expiresAt < now;
    const timeSinceHeartbeat = lease.heartbeatAt
      ? Math.floor((now.getTime() - lease.heartbeatAt.getTime()) / 1000)
      : null;
    const timeSinceAcquired = Math.floor((now.getTime() - lease.acquiredAt.getTime()) / 1000);

    console.log(`Lease Key: ${lease.leaseKey}`);
    console.log(`  Status: ${lease.status}`);
    console.log(`  Instance ID: ${lease.instanceId}`);
    console.log(`  Acquired: ${lease.acquiredAt.toISOString()} (${timeSinceAcquired}s ago)`);
    console.log(`  Expires: ${lease.expiresAt.toISOString()} (${isExpired ? 'EXPIRED' : 'active'})`);
    if (lease.heartbeatAt) {
      console.log(`  Last Heartbeat: ${lease.heartbeatAt.toISOString()} (${timeSinceHeartbeat}s ago)`);
    }
    console.log(`  Is Expired: ${isExpired}`);
    console.log('');
  }

  // Check recent activity for each job type
  console.log('=== Job Execution Summary ===\n');

  const jobTypes = [
    { key: 'catalog:employers', name: 'Employer Discovery' },
    { key: 'catalog:postings', name: 'Posting Refresh' },
    { key: 'catalog:matches', name: 'Daily Match Delivery' },
  ];

  for (const job of jobTypes) {
    const lease = leases.find((l) => l.leaseKey === job.key);
    if (!lease) {
      console.log(`${job.name}: NEVER RUN (no lease record)`);
    } else if (lease.status === 'RELEASED') {
      const lastRun = lease.heartbeatAt || lease.acquiredAt;
      const secondsSince = Math.floor((now.getTime() - lastRun.getTime()) / 1000);
      console.log(`${job.name}: LAST RUN ${lastRun.toISOString()} (${secondsSince}s ago)`);
    } else if (lease.status === 'ACTIVE') {
      if (lease.expiresAt < now) {
        console.log(`${job.name}: STUCK (lease expired but still marked ACTIVE)`);
      } else {
        console.log(`${job.name}: CURRENTLY RUNNING (heartbeat ${lease.heartbeatAt ? lease.heartbeatAt.toISOString() : 'never'})`);
      }
    } else {
      console.log(`${job.name}: STATUS ${lease.status}`);
    }
  }
}

checkSchedulerLeases()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Error checking scheduler leases:', err);
    process.exit(1);
  });
