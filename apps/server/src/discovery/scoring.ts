// Re-export from modularized scoring components
export type {
  ScorableJob,
} from './featureExtraction.js';

export {
  countable,
  jobTermWeights,
  jobTerms,
  profileVocabulary,
  buildVocabulary,
} from './featureExtraction.js';

export type {
  LexicalScore,
  ScoringContext,
} from './lexicalScoring.js';

export {
  scoreLexically,
} from './lexicalScoring.js';

export {
  loadSignals,
  learnFromDecision,
} from './signalLearning.js';

export type {
  FitAssessment,
} from './modelScoring.js';

export {
  assessFit,
  assessFitBatch,
} from './modelScoring.js';

export {
  loadScoringContext,
} from './scoringContext.js';

export {
  blendScores,
} from './scoreBlending.js';

export {
  buildRejectionHistory,
  buildPreferences,
  serialiseReasons,
} from './dataBuilders.js';
