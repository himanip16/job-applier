SELECT a."blockedReason", count(*) AS n
FROM "Application" a
WHERE a."jobId" IN (SELECT id FROM "Job" WHERE "applyUrl" LIKE '%greenhouse%')
  AND a.status IN ('NEEDS_HUMAN','NEEDS_INPUT')
GROUP BY 1
ORDER BY n DESC;
