/** Types for run.mjs, the Node wrapper around the k6 load tests. */
import type { RecoveryFile } from './lib/accounts.js';

export declare const RECOVERY_DIR: string;
export declare function parseArgs(argv: string[]): {
  command: 'read' | 'write' | 'cleanup';
  target: string | undefined;
  file: string | undefined;
  extra: string[];
};
export declare function accountsNeeded(command: string, env: NodeJS.ProcessEnv): number;
export declare function writeRecoveryFile(dir: string, record: RecoveryFile): string;
export declare function runCleanup(file: string): number;
