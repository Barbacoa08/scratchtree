import type { Troubleshooting } from '../diagnostics/model';

export const diagnosticPages = [
  ['Sharing preferences', 'shield'],
  ['History', 'history'],
  ['Storage history', 'storage'],
  ['Contact support', 'message'],
] as const;

export type DiagnosticPage = (typeof diagnosticPages)[number][0];
export type DiagnosticTarget = DiagnosticPage | Troubleshooting;
