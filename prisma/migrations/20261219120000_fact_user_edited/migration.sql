-- Facts written by the candidate are marked, so a resume merge never
-- overwrites a hand-edited summary, history entry or search focus.
ALTER TABLE "profile_facts" ADD COLUMN "userEdited" BOOLEAN NOT NULL DEFAULT false;
