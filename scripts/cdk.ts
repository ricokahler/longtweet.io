import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { DEPLOY_REGION, isValidStageName, PRODUCTION_STAGE, stackName } from '../infra/config';

// One-command deploys of a Long Tweet stage to your own AWS account.
//
//   npm run deploy                         personal dev stage (dev-<your user name>)
//   npm run deploy -- --stage staging      a named stage
//   npm run deploy -- --stage dev-x --destroy-on-removal --yes
//   npm run synth -- --stage production    synthesize only, no AWS calls
//   npm run destroy -- --stage dev-x       delete a stage's stack
//
// Production is only deployed by the manual promote workflow, which runs
// with the promote role (added in the ops PR) and sets
// LONGTWEET_ALLOW_PRODUCTION_DEPLOY=yes. Production is never destroyed here,
// and its stack has CloudFormation termination protection. Only the flags
// below are accepted; nothing is passed through to the CDK CLI, so no extra
// argument can select another stack or context.

type Command = 'synth' | 'deploy' | 'destroy';

interface Options {
  command: Command;
  stage: string;
  destroyOnRemoval: boolean;
  yes: boolean;
}

export const PRODUCTION_MARKER = 'LONGTWEET_ALLOW_PRODUCTION_DEPLOY';

export function defaultStage(): string {
  let name: string;
  try {
    name = userInfo().username;
  } catch {
    name = process.env.USER ?? '';
  }
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 19);
  const stage = slug ? `dev-${slug}` : 'dev';
  return isValidStageName(stage) ? stage : 'dev';
}

export function parseArgs(argv: string[]): Options {
  const [command, ...rest] = argv;
  if (command !== 'synth' && command !== 'deploy' && command !== 'destroy') {
    throw new Error(
      'Usage: tsx scripts/cdk.ts <synth|deploy|destroy> [--stage <name>] [--destroy-on-removal] [--yes]',
    );
  }
  const options: Options = {
    command,
    stage: process.env.STAGE ?? defaultStage(),
    destroyOnRemoval: false,
    yes: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (arg === '--stage') options.stage = rest[++i] ?? '';
    else if (arg.startsWith('--stage=')) options.stage = arg.slice('--stage='.length);
    else if (arg === '--destroy-on-removal') options.destroyOnRemoval = true;
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else
      throw new Error(
        `Unknown argument "${arg}". Allowed: --stage <name>, --destroy-on-removal, --yes.`,
      );
  }
  if (!isValidStageName(options.stage)) {
    throw new Error(
      `Invalid stage "${options.stage}": 2 to 24 lowercase letters, digits or dashes.`,
    );
  }
  return options;
}

/** Throws when the requested action is not allowed for this stage. */
export function checkSafety(options: Options, env: NodeJS.ProcessEnv = process.env): void {
  if (options.stage !== PRODUCTION_STAGE) return;
  if (options.command === 'destroy') {
    throw new Error('Refusing to destroy production. Its data is always retained.');
  }
  if (options.destroyOnRemoval) {
    throw new Error('Refusing --destroy-on-removal for production.');
  }
  if (options.command === 'deploy' && env[PRODUCTION_MARKER] !== 'yes') {
    throw new Error(
      'Production is only deployed by the manual promote workflow ' +
        '(it sets LONGTWEET_ALLOW_PRODUCTION_DEPLOY=yes). Use --stage staging or a dev stage. ' +
        'In AWS, the production account trusts only the promote role; see ' +
        'docs/runbook.md#one-time-setup and #promote.',
    );
  }
}

function run(command: string, args: string[], extraEnv: Record<string, string> = {}): void {
  console.log(`\n$ ${[command, ...args].join(' ')}`);
  const result = spawnSync(command, args, {
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args[0] ?? ''} failed with exit code ${result.status ?? 'unknown'}`,
    );
  }
}

async function isBootstrapped(): Promise<boolean> {
  const client = new CloudFormationClient({ region: DEPLOY_REGION });
  try {
    const result = await client.send(new DescribeStacksCommand({ StackName: 'CDKToolkit' }));
    const status = result.Stacks?.[0]?.StackStatus ?? '';
    return status.endsWith('_COMPLETE') && !status.startsWith('DELETE');
  } catch (error) {
    if (error instanceof Error && /does not exist/.test(error.message)) return false;
    throw error;
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  checkSafety(options);
  const name = stackName(options.stage);
  const context = ['-c', `stage=${options.stage}`];
  if (options.destroyOnRemoval) context.push('-c', 'destroyOnRemoval=true');

  if (options.command === 'destroy') {
    run('npx', ['cdk', 'destroy', name, ...context, ...(options.yes ? ['--force'] : [])]);
    console.log(
      `\n${name} deleted. Unless it was deployed with --destroy-on-removal, its bucket and table were retained; delete them in the AWS console if you no longer need the data.`,
    );
    return;
  }

  run('npm', ['run', 'build']);

  if (options.command === 'synth') {
    // Synthesizing is read-only, so it may render production (the CDK app
    // otherwise refuses to without the promote marker).
    run('npx', ['cdk', 'synth', name, ...context, '--quiet'], { [PRODUCTION_MARKER]: 'yes' });
    console.log(`\nSynthesized ${name} into cdk.out/`);
    return;
  }

  if (!(await isBootstrapped())) {
    console.log(
      `\nCDK is not bootstrapped in ${DEPLOY_REGION} for this account yet. Bootstrapping…`,
    );
    run('npx', ['cdk', 'bootstrap', ...context]);
  }

  const outputsFile = `cdk.out/outputs-${options.stage}.json`;
  run('npx', [
    'cdk',
    'deploy',
    name,
    ...context,
    '--outputs-file',
    outputsFile,
    '--require-approval',
    options.yes ? 'never' : 'broadening',
  ]);

  if (existsSync(outputsFile)) {
    const outputs = JSON.parse(readFileSync(outputsFile, 'utf8')) as Record<
      string,
      Record<string, string>
    >;
    const siteUrl = outputs[name]?.SiteUrl;
    if (siteUrl) console.log(`\nLong Tweet (${options.stage}) is live at ${siteUrl}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
