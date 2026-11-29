/** Types for run.mjs, the Node wrapper around the k6 load tests. */
import type { RecoveryFile } from './lib/accounts.js';

export declare const RECOVERY_DIR: string;
export declare function parseArgs(argv: string[]): {
  command: 'read' | 'write' | 'cleanup';
  target: string | undefined;
  file: string | undefined;
  expectStage: string;
  extra: string[];
};
export declare function checkPassthrough(args: string[]): string[];
export declare function markerPath(file: string): string;
export declare function cleanupConfirmed(file: string, status: number): boolean;
export declare function accountsNeeded(command: string, env: NodeJS.ProcessEnv): number;
export declare function writeRecoveryFile(dir: string, record: RecoveryFile): string;
export declare function runCleanup(file: string): number;
