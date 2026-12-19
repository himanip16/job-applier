import type { Page } from 'playwright';
import path from 'node:path';
import { normalizeLabel, type AnswerGap, type FormField, type ResolvedAnswer } from '@ja/shared';
import { prisma, type Prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { fileExists } from '../lib/files.js';
import { bus } from '../lib/events.js';
import { PageClosedError } from '../browser/session.js';
import { detectBlockers, inlineAccountPending } from '../browser/blockers.js';
import {
  looksLikeAGate,
  pageSignature,
  settle,
  type AdvanceControl,
} from '../browser/steps.js';
import type { AtsAdapter, JobMeta } from '../ats/types.js';
import { renderCandidateContext } from '../llm/candidateContext.js';
import { resolveFields, type ResolveContext } from './resolver.js';
import { pauseForHuman } from './humanGate.js';
import { artifact, setStatus, truncate, writeCoverLetterFile } from './runLog.js';
import type { FieldPlanEntry } from './fieldPlan.js';
import { fillApplicationFields } from './wizardFields.js';
import { readAnswerCache } from './answerCache.js';
import { BrowserEdits } from './browserEdits.js';
import { handleAutofillPrompt } from './autofillHandler.js';
import { readStepFields, workHistory } from './stepReader.js';
import { resolveStepAnswers, askAboutGaps, followsANo } from './stepResolver.js';
import { attachStepFiles, prepareCoverLetter } from './fileAttacher.js';
import { advanceStep, recoverNavigation, awaitingParentPick, pauseForRequiredFields, type StepOutcome } from './stepNavigator.js';
import { answersFromEarlierRuns, carryOverEarlierReplies, rekeyRereadStep } from './answerReuse.js';
import { logger } from '../lib/logger.js';

/**
 * Walking an application from its first screen to its last.
 *
 * An application is a wizard, not a form. Read what is on screen, fill it,
 * find the control that moves forward, press it, check something actually
 * changed - and repeat until reaching a control that ends the application. A
 * single-page Greenhouse form is the one-step case of the same loop.
 *
 * This is the whole middle of a run, and deliberately the only part that knows
 * about steps. Reaching the form, and deciding whether to submit once the end
 * is in sight, are each their own concern.
 */

export type RunRecord = Prisma.ApplicationGetPayload<{
  include: { job: true; profile: { include: { facts: true; resumes: true } }; tailoredResume: true };
}>;

/**
 * The resume a walk uses, whichever kind it came from: an uploaded ResumeFile
 * or a tailored version (which is not a ResumeFile row, so it is mapped to the
 * few fields the walk needs).
 */
export interface WalkResume {
  id: string;
  filename: string;
  path: string;
  text: string | null;
}

export type WalkOutcome =
  /** The human was asked to clear something and declined. Status is already set. */
  | { kind: 'ABANDONED' }
  /** Reached the end of the application. Nothing has been submitted yet. */
  | {
      kind: 'REACHED_END';
      plan: FieldPlanEntry[];
      answers: Map<string, ResolvedAnswer>;
      fields: FormField[];
      /**
       * The actual final button, when the walk ended holding one. More
       * reliable than the adapter's generic selector: on a wizard, "the submit
       * button" and "the button that ends the application" are only the same
       * thing on the last screen.
       */
      submitControl: import('../browser/steps.js').AdvanceControl | null;
      companyKey: string;
      edits: BrowserEdits;
    };

export interface WalkArgs {
  applicationId: string;
  page: Page;
  adapter: AtsAdapter;
  app: RunRecord;
  meta: JobMeta;
  /** Where the form was opened from; walls can leave the browser elsewhere. */
  formUrl: string;
  /** Watches the tab for answers you change there. */
  edits?: BrowserEdits;
}

export interface WalkContext extends WalkArgs {
  edits: BrowserEdits;
  resume: WalkResume | undefined;
  earlierReplies: Awaited<ReturnType<typeof answersFromEarlierRuns>>;
  earlierDerived: Awaited<ReturnType<typeof readAnswerCache>>;
  ctx: ResolveContext;
  /** Jobs and schools to lay out in "Add another" sections; read on first need. */
  history?: import('./repeatableSections.js').ResumeHistory | null;
}

export interface WalkState {
  plan: FieldPlanEntry[];
  allFields: FormField[];
  answers: Map<string, ResolvedAnswer>;
  resumeAttached: boolean;
  // The step the resume last went on. Workday's "Autofill with Resume" takes
  // it on step 1, and some tenants (F5) ask again on My Experience with an
  // empty, required box of their own.
  resumeStep: number | null;
  // The name of the file actually attached, which may not be the profile's
  // first resume when its file is missing from storage.
  resumeFilename: string | null;
  coverAttached: boolean;
  submitControl: AdvanceControl | null;
  step: number;
  stuckSignature: string | null;
  // Only the next pass over the page preserves values entered in the browser.
  afterHumanPause: boolean;
  navigationRetries: number;
  handledPrompts: Set<string>;
  // The screen whose "Add another" rows were held back until its files went on.
  rowsDeferredOn: string | null;
  // The screen read again for dependent picklists' choices.
  cascadeRereadOn: string | null;
  // Total iterations of the walk loop, including re-reads. Used to bound loops.
  iterationCount: number;
  // Wall-clock time when the walk started. Used to enforce a time budget.
  walkStartTime: number;
  // Real step count for logging and screenshots. Increments only on actual advances.
  realStep: number;
}

export async function walkApplication(args: WalkArgs): Promise<WalkOutcome> {
  logger.info(
    { applicationId: args.applicationId, adapter: args.adapter.id, formUrl: args.formUrl, maxIterations: config.maxWalkIterations, maxTimeMs: config.maxWalkTimeMs },
    '[wizard] Walk starting',
  );
  const context = await createWalkContext(args);
  logger.debug(
    { applicationId: args.applicationId, earlierReplies: context.earlierReplies.size, earlierDerived: context.earlierDerived.size, resumeAttached: !!context.resume },
    '[wizard] Walk context ready',
  );
  const state: WalkState = {
    plan: [], allFields: [], answers: new Map(),
    resumeAttached: false, resumeStep: null, resumeFilename: null, coverAttached: false, submitControl: null,
    step: 1, stuckSignature: null, afterHumanPause: false,
    navigationRetries: 0, handledPrompts: new Set(), rowsDeferredOn: null,
    cascadeRereadOn: null,
    iterationCount: 0,
    walkStartTime: Date.now(),
    realStep: 0,
  };

  context.edits.attach({ answers: state.answers, sessionAnswers: context.ctx.sessionAnswers, plan: state.plan });

  for (;;) {
    // Check iteration and time bounds before each step
    state.iterationCount++;
    if (state.iterationCount > config.maxWalkIterations) {
      logger.error(
        { applicationId: args.applicationId, iterations: state.iterationCount, step: state.step },
        '[wizard] Walk exceeded the iteration budget; giving up',
      );
      throw new Error(
        `Gave up after ${config.maxWalkIterations} total iterations. The walk is going in circles.`,
      );
    }
    const elapsed = Date.now() - state.walkStartTime;
    if (elapsed > config.maxWalkTimeMs) {
      logger.error(
        { applicationId: args.applicationId, elapsedMs: elapsed, step: state.step },
        '[wizard] Walk exceeded the time budget; giving up',
      );
      throw new Error(
        `Gave up after ${Math.floor(elapsed / 1000)} seconds. The walk exceeded the time budget.`,
      );
    }

    logger.debug(
      { applicationId: args.applicationId, iteration: state.iterationCount, step: state.step, realStep: state.realStep, elapsedMs: elapsed },
      '[wizard] Walk iteration',
    );
    // Redirect chains must settle before reading, outside the recovery boundary.
    await settle(args.page);
    try {
      const outcome = await walkStep(context, state);
      if (outcome === 'ABANDONED') {
        logger.info({ applicationId: args.applicationId, step: state.step }, '[wizard] Walk abandoned');
        return { kind: 'ABANDONED' };
      }
      if (outcome === 'REACHED_END') {
        logger.info(
          { applicationId: args.applicationId, steps: state.step, iterations: state.iterationCount, fields: state.allFields.length, answers: state.answers.size, hasSubmitControl: !!state.submitControl, elapsedMs: Date.now() - state.walkStartTime },
          '[wizard] Walk reached the end of the application',
        );
        return {
          kind: 'REACHED_END', plan: state.plan, answers: state.answers,
          fields: state.allFields, submitControl: state.submitControl,
          companyKey: context.ctx.companyKey, edits: context.edits,
        };
      }
      // REREAD means continue without incrementing the step counter
      if (outcome === 'REREAD') {
        logger.debug({ applicationId: args.applicationId, step: state.step, iteration: state.iterationCount }, '[wizard] Re-reading the same step');
        continue;
      }
      // Otherwise (CONTINUE), increment step counter and continue
      startStep(state);
      state.realStep++;
      logger.info({ applicationId: args.applicationId, step: state.step, elapsedMs: Date.now() - state.walkStartTime }, '[wizard] Advanced to next step');
    } catch (err) {
      logger.warn(
        { applicationId: args.applicationId, step: state.step, iteration: state.iterationCount, error: (err as Error).message, retries: state.navigationRetries },
        '[wizard] Step failed; attempting navigation recovery',
      );
      await recoverNavigation(context, state, err);
    }
  }
}

async function createWalkContext(args: WalkArgs): Promise<WalkContext> {
  const { applicationId, app, meta } = args;
  // A resume tailored for this job is the best version we have. It is a
  // TailoredResume row rather than a ResumeFile, so map it onto the few fields
  // the walk uses; its files live relative to the storage dir.
  const tailored = app.tailoredResume?.docxPath
    ? {
        id: `tailored-${app.tailoredResume.id}`,
        filename: path.basename(app.tailoredResume.docxPath),
        path: path.resolve(config.storageDir, app.tailoredResume.docxPath),
        text: app.tailoredResume.text,
      }
    : undefined;
  const resume: WalkResume | undefined =
    (tailored && (await fileExists(tailored.path)) ? tailored : undefined) ??
    app.profile.resumes.find((r) => r.id === app.resumeFileId) ??
    app.profile.resumes.find((r) => r.isDefault) ??
    app.profile.resumes[0];
  const candidateContext = renderCandidateContext(
    app.profile,
    resume?.text ?? app.profile.resumeText,
  );

  const sessionAnswers = new Map<string, ResolvedAnswer>();
  const earlierReplies = await answersFromEarlierRuns(applicationId);
  const earlierDerived = await readAnswerCache(applicationId);
  const ctx: ResolveContext = {
    jobId: app.jobId,
    profile: app.profile,
    candidateContext,
    companyName: meta.company,
    companyKey: normalizeLabel(meta.company),
    jobTitle: meta.title,
    jobDescription: meta.descriptionText,
    coverLetter: app.coverLetter ?? undefined,
    sessionAnswers,
    jobLocation: meta.location ?? null,
  };
  const edits =
    args.edits ??
    new BrowserEdits({ applicationId, page: args.page, profileId: app.profileId, companyKey: ctx.companyKey });
  return { ...args, edits, resume, earlierReplies, earlierDerived, ctx };
}

function startStep(state: WalkState): void {
  state.step++;
  // This bounds the number of actual new steps (advances), not re-reads.
  // Re-reads are bounded by maxWalkIterations in the main loop.
  if (state.step > config.maxApplicationSteps) {
    throw new Error(
      `Gave up after ${config.maxApplicationSteps} steps. Either this application is longer ` +
        'than expected (raise MAX_APPLICATION_STEPS) or the run is going in circles.',
    );
  }
}

/** One screen: clear walls and prompts before reading any form controls. */
async function walkStep(context: WalkContext, state: WalkState): Promise<StepOutcome> {
  const { applicationId, page, adapter } = context;
  try {
    await adapter.settle?.(page);
  } catch (err) {
    logger.warn({ applicationId, adapter: adapter.id, error: (err as Error).message }, '[wizard] Adapter settle failed; reading the page as-is');
    await bus.emitEvent(
      applicationId,
      'WARNING',
      `Adapter settle failed: ${(err as Error).message}. Reading the page as-is.`,
    );
  }
  const signature = await pageSignature(page);
  logger.debug({ applicationId, step: state.step, signature }, '[wizard] Page signature read');
  const wall = (await detectBlockers(page)).find(
    (b) =>
      b.kind === 'LOGIN_REQUIRED' ||
      b.kind === 'ACCOUNT_CREATION' ||
      b.kind === 'EMAIL_VERIFICATION' ||
      (b.kind === 'CAPTCHA' && /on screen/i.test(b.detail)),
  );
  if (wall) {
    logger.info({ applicationId, step: state.step, wall: wall.kind, detail: wall.detail }, '[wizard] Wall detected; pausing for a human');
    if (!(await pauseForHuman(applicationId, page, wall))) {
      logger.info({ applicationId, wall: wall.kind }, '[wizard] User abandoned at the wall');
      return 'ABANDONED';
    }
    await adapter.afterWall?.(page, context.formUrl);
    // A wall clears back onto the start page more often than not: Workday's
    // afterWall reopens `<posting>/apply`, the same "Autofill with Resume /
    // Apply Manually" screen answered before the sign-in. Still marked as
    // handled, it was read as an empty step with no button, taken for the end
    // of the form, and every Workday run went to review on the start page.
    state.handledPrompts.clear();
    logger.info({ applicationId, wall: wall.kind }, '[wizard] Wall cleared; continuing');
    return 'CONTINUE';
  }
  // The account is made by the application itself (SuccessFactors quick
  // apply): its boxes take the saved email and password - asking for the
  // password first if none is saved - and the rest of the form is read below.
  if (await inlineAccountPending(page)) {
    logger.info({ applicationId }, '[wizard] Inline account creation detected; pausing for credentials');
    const account = {
      kind: 'ACCOUNT_CREATION' as const,
      detail: 'This application creates an account on the site as part of the form; it needs a password.',
      humanCanClear: true,
      // detectBlockers does not report these boxes as a wall, so it would call
      // this cleared at once; it is cleared when the password boxes are filled.
      clearedWhen: async () => !(await inlineAccountPending(page)),
    };
    if (!(await pauseForHuman(applicationId, page, account))) {
      logger.info({ applicationId }, '[wizard] User abandoned at inline account creation');
      return 'ABANDONED';
    }
  }
  const autofillResult = await handleAutofillPrompt({ applicationId, page, resume: context.resume }, state, signature);
  if (autofillResult.shouldContinue) {
    logger.info(
      { applicationId, step: state.step, decrementStep: autofillResult.shouldDecrementStep },
      '[wizard] Autofill prompt handled',
    );
    if (autofillResult.shouldDecrementStep) return 'REREAD';
    return 'CONTINUE';
  }

  const { fields, rowsDeferred } = await readStepFields(context, state, signature);
  const fileInputs = adapter.fileInputs(fields);
  logger.info(
    { applicationId, step: state.step, fields: fields.length, resumeInput: !!fileInputs.resume, coverLetterInput: !!fileInputs.coverLetter, rowsDeferred },
    '[wizard] Read the step',
  );
  await prepareCoverLetter(context, fields, fileInputs.coverLetter);
  // Files first, then answers. Microsoft parses an uploaded resume into the
  // contact block - its State and City, and blanks Address and Postal Code -
  // so attaching after filling undid the fill, and every submission came
  // back "Address cannot be left blank". Attach, let the parse land, and read
  // the step again so the profile's answers go in over it.
  if (await attachStepFiles(context, state, fileInputs)) {
    logger.info({ applicationId, step: state.step }, '[wizard] Files attached; re-reading after the site parses them');
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    try {
      await adapter.settle?.(page);
    } catch (err) {
      logger.warn({ applicationId, adapter: adapter.id, error: (err as Error).message }, '[wizard] Adapter settle after file attach failed; continuing');
      await bus.emitEvent(
        applicationId,
        'WARNING',
        `Adapter settle after file attach failed: ${(err as Error).message}. Continuing.`,
      );
    }
    return 'REREAD';
  }
  // Nothing to attach after all; read the step again, this time adding rows.
  if (rowsDeferred) {
    logger.debug({ applicationId, step: state.step }, '[wizard] Rows were deferred for files; re-reading');
    return 'REREAD';
  }
  const fillable = fields.filter((f) => f.kind !== 'FILE');
  const gaps = await resolveStepAnswers(context, state, fillable);
  logger.info(
    { applicationId, step: state.step, fillable: fillable.length, gaps: gaps.length, gapFields: gaps.slice(0, 10).map((g) => g.fieldId) },
    '[wizard] Resolved answers for the step',
  );
  const fillContext = {
    applicationId, page, adapter, answers: state.answers, plan: state.plan,
    afterHumanPause: state.afterHumanPause,
  };
  // Fill everything we can answer before asking about the rest. Asking first
  // left the whole form blank while the run waited on you: ServiceNow's
  // SmartRecruiters form has a required "To" date in every experience
  // editor, and the current job has none to give it.
  const unanswered = new Set(gaps.map((g) => g.fieldId));
  const unfilledRequired = await fillApplicationFields(
    fillable.filter((f) => !unanswered.has(f.id)),
    fillContext,
  );
  logger.info(
    { applicationId, step: state.step, filled: fillable.length - unanswered.size, unfilledRequired: unfilledRequired.length },
    '[wizard] Filled known fields',
  );
  // SuccessFactors lists a dependent picklist's choices only once its parent
  // is picked: PayU's required "Details" under "How did you hear" had none
  // when the step was read, could not be answered, and stayed empty. Read the
  // step once more now the parents are set; boxes already filled are kept.
  if (state.cascadeRereadOn !== signature && (await awaitingParentPick(page, fillable))) {
    state.cascadeRereadOn = signature;
    logger.info({ applicationId, step: state.step }, '[wizard] Dependent dropdowns became available; re-reading the step');
    await bus.emitEvent(applicationId, 'LOG', 'Some dropdowns depend on earlier answers; reading the page again for their choices.');
    return 'REREAD';
  }
  if (gaps.length) {
    logger.info({ applicationId, step: state.step, gaps: gaps.length }, '[wizard] Asking the user about unanswered fields');
    const asked = await askAboutGaps(context, state, fillable, gaps);
    logger.info({ applicationId, step: state.step, answered: asked.length }, '[wizard] User answered gaps; filling them');
    unfilledRequired.push(...(await fillApplicationFields(asked, fillContext)));
  }
  // What the run put there; anything different later is you.
  await context.edits.baseline(fillable);
  // Only the page just worked on; later pages start fresh.
  state.afterHumanPause = false;
  if (unfilledRequired.length) {
    logger.warn(
      { applicationId, step: state.step, unfilledRequired: unfilledRequired.length },
      '[wizard] Required fields remain unfilled; pausing',
    );
    return pauseForRequiredFields(context, state, unfilledRequired);
  }

  await prisma.application.update({
    where: { id: applicationId },
    data: { fieldPlan: state.plan as unknown as Prisma.InputJsonValue },
  });
  if (adapter.beforeAdvance) {
    try {
      logger.debug({ applicationId, adapter: adapter.id }, '[wizard] Running adapter beforeAdvance hook');
      await adapter.beforeAdvance(page);
    } catch (err) {
      logger.warn({ applicationId, adapter: adapter.id, error: (err as Error).message }, '[wizard] Adapter beforeAdvance failed; continuing');
      await bus.emitEvent(
        applicationId,
        'WARNING',
        `Adapter beforeAdvance failed: ${(err as Error).message}. Continuing.`,
      );
    }
    // It changed the page itself; "did Next move us" is measured from here.
    return advanceStep(context, state, await pageSignature(page));
  }
  logger.debug({ applicationId, step: state.step }, '[wizard] Step complete; advancing');
  return advanceStep(context, state, signature);
}
