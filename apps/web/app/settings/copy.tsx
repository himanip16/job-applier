import type { SignInCopy } from './types';

export const APPLE_COPY: SignInCopy = {
  title: 'Apple Account',
  body: <>Apple Careers sends every application through an Apple Account sign-in. The run fills in this Apple ID — the email address <em>or phone number</em> you sign in with — and password, then stops for the six-digit code Apple sends to your iPhone or Mac: type it in the open window and choose <strong>Trust</strong>, and later Apple applications skip the sign-in altogether.</>,
  idLabel: 'Apple ID',
  idPlaceholder: 'Apple ID — email or phone number (blank: profile email)',
  passwordLabel: 'Apple Account password',
  saved: 'Saved. Apple sign-ins are filled in automatically from now on.',
  removeConfirm: 'Remove the Apple Account password? Apple sign-ins will wait for you again.',
};

export const MICROSOFT_COPY: SignInCopy = {
  title: 'Microsoft account',
  body: <>Microsoft Careers asks you to sign in before every application. The run picks <strong>Sign in using Microsoft</strong>, fills in this account and password, and answers <strong>Stay signed in</strong> with Yes, so later Microsoft applications skip the sign-in. If Microsoft asks for a code or an Authenticator approval, the run waits for you in the open window.</>,
  idLabel: 'Microsoft account email',
  idPlaceholder: 'Microsoft account email (blank: profile email)',
  passwordLabel: 'Microsoft account password',
  saved: 'Saved. Microsoft Careers sign-ins are filled in automatically from now on.',
  removeConfirm: 'Remove the Microsoft account password? Microsoft Careers sign-ins will wait for you again.',
};

export const FOOTER_COPY = 'Keys are stored in plain text in the settings table of your own Postgres database. This protects against casual access but not against a database leak or backup compromise. This page only ever shows a masked preview. A key still set in .env keeps working and is labelled as coming from there.';
