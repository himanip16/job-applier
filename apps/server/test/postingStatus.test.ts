import { describe, expect, it } from 'vitest';
import { bouncedAway, saysClosed, saysNotFound } from '../src/discovery/postingStatus.js';

/**
 * Reading the wording of a posting page. Pure text and URL matching: no
 * browser, no network, no database.
 */

describe('saysClosed', () => {
  it('recognizes the messages a dead posting shows', () => {
    for (const text of [
      'This job is no longer available',
      "Sorry, the job you're looking for is not available",
      'The job you are looking for is no longer open',
      'Job not found',
      'This position has been filled',
      "The job you're looking for doesn't exist",
      'We are no longer accepting applications for this role',
      'There are no current openings.',
    ]) {
      expect(saysClosed(text), text).toBe(true);
    }
  });

  it('does not treat a live posting as closed', () => {
    for (const text of [
      'Senior Software Engineer - Apply now',
      'We have an opening for a Backend Engineer in Pune',
      'Applications are reviewed weekly',
    ]) {
      expect(saysClosed(text), text).toBe(false);
    }
  });
});

describe('saysNotFound', () => {
  it('recognizes generic not-found pages', () => {
    for (const text of [
      'Page not found',
      "The page you are looking for doesn't exist.",
      '404 - Page not found',
      'Error 404: the page you requested could not be found',
    ]) {
      expect(saysNotFound(text), text).toBe(true);
    }
  });

  it('does not fire on ordinary page text', () => {
    expect(saysNotFound('Senior Software Engineer at Acme - Apply now')).toBe(false);
    expect(saysNotFound('We could not find your application. Check the reference number.')).toBe(false);
  });
});

describe('bouncedAway', () => {
  it('treats a redirect up to a listing as closed', () => {
    expect(bouncedAway(
      'https://job-boards.greenhouse.io/zscaler/jobs/5211275007',
      'https://job-boards.greenhouse.io/zscaler?error=true',
    )).toBe(true);
    expect(bouncedAway(
      'https://www.databricks.com/company/careers/open-positions/job?gh_jid=8632126002',
      'https://www.databricks.com/company/careers/open-positions',
    )).toBe(true);
    expect(bouncedAway(
      'https://www.okta.com/company/careers/opportunity/5781654?gh_jid=5781654',
      'https://www.okta.com/company/careers',
    )).toBe(true);
  });

  it('keeps a redirect that still points at the posting', () => {
    // Locale prefix dropped, same posting path.
    expect(bouncedAway('https://acme.com/en-US/jobs/123', 'https://acme.com/jobs/123')).toBe(false);
    // Id moved from the path into the query: the page may still render it.
    expect(bouncedAway(
      'https://www.okta.com/company/careers/opportunity/8203481?gh_jid=8203481',
      'https://www.okta.com/company/careers/job-listing/?gh_jid=8203481',
    )).toBe(false);
    // http -> https, trailing slash added.
    expect(bouncedAway('http://acme.com/jobs/123', 'https://acme.com/jobs/123/')).toBe(false);
  });
});
