import { type ValidationCategory } from '../../lib/db.js';

export interface ValidationResult {
  passed: boolean;
  category: ValidationCategory;
  reason: string;
  context?: Record<string, unknown>;
}

export interface ValidationReport {
  allPassed: boolean;
  results: ValidationResult[];
  blockedByKillSwitch: boolean;
  isDryRun: boolean;
}
