-- A failed run now keeps a short, safe message plus a stable code in
-- `error`/`errorCode`; the raw driver text stays in the server log.
ALTER TABLE "discovery_runs" ADD COLUMN "errorCode" TEXT;
