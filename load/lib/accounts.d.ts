/** Types for accounts.js, which stays plain JavaScript so k6 can run it. */
export interface LoadAccount {
  handle: string;
  password: string;
}
export interface RecoveryFile {
  test: string;
  target: string;
  expectStage?: string;
  createdAt: string;
  accounts: LoadAccount[];
}
export declare const HANDLE_PREFIX: string;
export declare const HANDLE_PATTERN: RegExp;
export declare const POSTS_PER_ACCOUNT_PER_HOUR: number;
export declare const MAX_ACCOUNTS: number;
export declare function accountsForWrite(perMinute: number, durationMinutes: number): number;
export declare function newAccount(): LoadAccount;
export declare function parseRecoveryFile(text: string): RecoveryFile;
export declare function counterTotal(summary: unknown, name: string): number;
export declare function cleanupMarker(
  summary: unknown,
  accountsFile: string,
  expected: number,
): string | null;
