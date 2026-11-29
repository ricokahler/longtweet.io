#!/usr/bin/env node
// Checks a synthesized CDK cloud assembly before a job with AWS access hands
// it to the CDK CLI.
//
// The assembly is built by a job that has no way to AWS, from repository
// code. The deploy job must not let that build output run anything once it
// holds credentials. A CDK asset manifest can say "run this command to make
// the file" (an `executable` source) or "build this Docker image", and the
// CLI would do it. So this script, run from the trusted workflow commit
// before AWS sign-in, allows only what Long Tweet's assembly really contains
// and fails on everything else:
//
// - a known manifest schema version;
// - one stack, LongTweet-<stage>, deployed through that stage's own roles;
// - one asset manifest whose entries are plain files or directories to zip,
//   at relative paths inside the assembly, uploaded to the CDK bootstrap
//   bucket through the file publishing role;
// - no Docker images, no executable sources, no nested assemblies, no
//   missing context, no symlinks, no unknown keys.
//
//   node validate-cloud-assembly.mjs <assembly dir> --stage <staging|production>
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Cloud assembly schema versions this script understands. A CDK upgrade that
 * changes the schema fails here (and in the unit test) until someone has
 * read what changed and added the new version. Keep older ones that commits
 * still on master were built with, so a rollback can deploy.
 */
export const EXPECTED_SCHEMA_VERSIONS = ['55.0.0'];

const STAGES = ['staging', 'production'];
const ARTIFACT_TYPES = [
  'aws:cloudformation:stack',
  'cdk:asset-manifest',
  'cdk:tree',
  'cdk:feature-flag-report',
];
const MANIFEST_KEYS = ['version', 'artifacts', 'minimumCliVersion'];
const STACK_PROPERTY_KEYS = [
  'templateFile',
  'terminationProtection',
  'tags',
  'validateOnSynth',
  'assumeRoleArn',
  'cloudFormationExecutionRoleArn',
  'stackTemplateAssetObjectUrl',
  'requiresBootstrapStackVersion',
  'bootstrapStackVersionSsmParameter',
  'additionalDependencies',
  'lookupRole',
  'stackName',
];
const ASSET_ARTIFACT_PROPERTY_KEYS = [
  'file',
  'requiresBootstrapStackVersion',
  'bootstrapStackVersionSsmParameter',
];
const ASSET_MANIFEST_KEYS = ['version', 'files', 'dockerImages'];
const FILE_ENTRY_KEYS = ['displayName', 'source', 'destinations'];
const FILE_SOURCE_KEYS = ['path', 'packaging'];
const DESTINATION_KEYS = ['bucketName', 'objectKey', 'region', 'assumeRoleArn'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const unknownKeys = (object, allowed) =>
  Object.keys(object).filter((key) => !allowed.includes(key));

/**
 * Returns the absolute path of a relative path inside the assembly, or null
 * when it is absolute, climbs out with "..", or is not a plain relative path.
 */
export function insideAssembly(root, relative) {
  if (typeof relative !== 'string' || relative === '' || relative.includes('\0')) return null;
  if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative.includes('\\')) {
    return null;
  }
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    return null;
  }
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

/** Every entry under a directory must be a plain file or directory. */
function findSpecialFiles(root) {
  const problems = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        problems.push(`symlink in the assembly: ${path.relative(root, full)}`);
      } else if (stat.isDirectory()) {
        walk(full);
      } else if (!stat.isFile()) {
        problems.push(`not a plain file: ${path.relative(root, full)}`);
      }
    }
  };
  walk(root);
  return problems;
}

/**
 * Validates the assembly in `dir` for one stage. Returns a list of problems;
 * an empty list means the assembly is safe to hand to `cdk deploy --app`.
 *
 * `account` is only for tests that synthesize with a fixed account id; CI
 * builds have no account, so role and bucket names keep CloudFormation's
 * ${AWS::AccountId} placeholder.
 */
export function validateCloudAssembly(dir, options) {
  const { stage, qualifier = 'hnb659fds', region = 'us-east-1', account } = options;
  const problems = [];
  const fail = (message) => {
    problems.push(message);
    return problems;
  };
  if (!STAGES.includes(stage)) return fail(`unknown stage: ${String(stage)}`);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory())
    return fail('assembly directory not found');
  const root = realpathSync(dir);
  const stack = `LongTweet-${stage}`;
  const accountId = account ?? '${AWS::AccountId}';
  const role = (name) => `arn:\${AWS::Partition}:iam::${accountId}:role/${name}`;
  const bucket = `cdk-${qualifier}-assets-${accountId}-${region}`;
  const bootstrapVersion = `/cdk-bootstrap/${qualifier}/version`;

  problems.push(...findSpecialFiles(root));

  const readJson = (relative) => {
    const file = insideAssembly(root, relative);
    if (!file || !existsSync(file) || !lstatSync(file).isFile()) {
      fail(`missing or unsafe file: ${String(relative)}`);
      return null;
    }
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      fail(`not JSON: ${relative}`);
      return null;
    }
  };

  const manifest = readJson('manifest.json');
  if (!isObject(manifest)) return problems;
  if (!EXPECTED_SCHEMA_VERSIONS.includes(manifest.version)) {
    fail(`unexpected manifest schema version: ${String(manifest.version)}`);
  }
  for (const key of unknownKeys(manifest, MANIFEST_KEYS)) fail(`unexpected manifest key: ${key}`);
  if (!isObject(manifest.artifacts)) return fail('manifest has no artifacts');

  let stacks = 0;
  let assetManifests = 0;
  let assetManifestFile = null;
  for (const [id, artifact] of Object.entries(manifest.artifacts)) {
    if (!isObject(artifact) || !ARTIFACT_TYPES.includes(artifact.type)) {
      fail(`unexpected artifact type for ${id}: ${String(artifact?.type)}`);
      continue;
    }
    const properties = isObject(artifact.properties) ? artifact.properties : {};
    if (artifact.type === 'aws:cloudformation:stack') {
      stacks += 1;
      if (id !== stack) fail(`unexpected stack: ${id}`);
      if (!new RegExp(`^aws://(unknown-account|\\d{12})/${region}$`).test(artifact.environment)) {
        fail(`unexpected stack environment: ${String(artifact.environment)}`);
      }
      for (const key of unknownKeys(properties, STACK_PROPERTY_KEYS)) {
        fail(`unexpected stack property: ${key}`);
      }
      if (properties.stackName !== undefined && properties.stackName !== stack) {
        fail(`unexpected stack name: ${String(properties.stackName)}`);
      }
      if (properties.assumeRoleArn !== role(`longtweet-cdk-deploy-${stage}`)) {
        fail('the stack is not deployed through the stage deploy role');
      }
      if (properties.cloudFormationExecutionRoleArn !== role(`longtweet-cfn-exec-${stage}`)) {
        fail('the stack does not use the stage execution role');
      }
      if (properties.bootstrapStackVersionSsmParameter !== bootstrapVersion) {
        fail('unexpected bootstrap version parameter');
      }
      if (
        typeof properties.stackTemplateAssetObjectUrl !== 'string' ||
        !properties.stackTemplateAssetObjectUrl.startsWith(`s3://${bucket}/`)
      ) {
        fail('the stack template is not uploaded to the bootstrap bucket');
      }
      if (
        properties.lookupRole !== undefined &&
        properties.lookupRole?.arn !== role(`cdk-${qualifier}-lookup-role-${accountId}-${region}`)
      ) {
        fail('unexpected lookup role');
      }
      const template = readJson(properties.templateFile);
      if (template !== null && !isObject(template?.Resources))
        fail('the template has no Resources');
    } else if (artifact.type === 'cdk:asset-manifest') {
      assetManifests += 1;
      if (id !== `${stack}.assets`) fail(`unexpected asset manifest: ${id}`);
      for (const key of unknownKeys(properties, ASSET_ARTIFACT_PROPERTY_KEYS)) {
        fail(`unexpected asset manifest property: ${key}`);
      }
      if (properties.bootstrapStackVersionSsmParameter !== bootstrapVersion) {
        fail('unexpected bootstrap version parameter');
      }
      assetManifestFile = properties.file;
    } else if (artifact.type === 'cdk:tree') {
      if (!insideAssembly(root, properties.file)) fail('unsafe tree file path');
    }
  }
  if (stacks !== 1) fail(`expected exactly one stack, found ${stacks}`);
  if (assetManifests !== 1) fail(`expected exactly one asset manifest, found ${assetManifests}`);
  if (assetManifestFile === null) return problems;

  const assets = readJson(assetManifestFile);
  if (!isObject(assets)) return problems;
  if (!EXPECTED_SCHEMA_VERSIONS.includes(assets.version)) {
    fail(`unexpected asset manifest schema version: ${String(assets.version)}`);
  }
  for (const key of unknownKeys(assets, ASSET_MANIFEST_KEYS)) {
    fail(`unexpected asset manifest key: ${key}`);
  }
  if (assets.dockerImages !== undefined) {
    if (!isObject(assets.dockerImages) || Object.keys(assets.dockerImages).length > 0) {
      fail('Docker image assets are not allowed');
    }
  }
  if (!isObject(assets.files) || Object.keys(assets.files).length === 0) {
    return fail('the asset manifest has no files');
  }
  for (const [id, entry] of Object.entries(assets.files)) {
    const label = `asset ${id.slice(0, 12)}`;
    if (!isObject(entry) || !isObject(entry.source) || !isObject(entry.destinations)) {
      fail(`${label}: malformed entry`);
      continue;
    }
    for (const key of unknownKeys(entry, FILE_ENTRY_KEYS)) fail(`${label}: unexpected key ${key}`);
    const { source } = entry;
    if ('executable' in source) fail(`${label}: executable sources are not allowed`);
    for (const key of unknownKeys(source, FILE_SOURCE_KEYS)) {
      if (key !== 'executable') fail(`${label}: unexpected source key ${key}`);
    }
    if (source.packaging !== 'file' && source.packaging !== 'zip') {
      fail(`${label}: unexpected packaging ${String(source.packaging)}`);
    }
    const file = insideAssembly(root, source.path);
    if (!file) {
      fail(`${label}: path leaves the assembly: ${String(source.path)}`);
    } else if (!existsSync(file)) {
      fail(`${label}: missing file ${source.path}`);
    } else {
      const stat = lstatSync(file);
      const wanted = source.packaging === 'zip' ? stat.isDirectory() : stat.isFile();
      if (!wanted)
        fail(
          `${label}: ${source.path} is not a plain ${source.packaging === 'zip' ? 'directory' : 'file'}`,
        );
      // The path's real location must still be inside the assembly.
      const real = realpathSync(file);
      if (real !== root && !real.startsWith(root + path.sep)) {
        fail(`${label}: path resolves outside the assembly`);
      }
    }
    const destinations = Object.values(entry.destinations);
    if (destinations.length === 0) fail(`${label}: no destination`);
    for (const destination of destinations) {
      if (!isObject(destination)) {
        fail(`${label}: malformed destination`);
        continue;
      }
      for (const key of unknownKeys(destination, DESTINATION_KEYS)) {
        fail(`${label}: unexpected destination key ${key}`);
      }
      if (destination.bucketName !== bucket) fail(`${label}: unexpected bucket`);
      if (destination.region !== undefined && destination.region !== region) {
        fail(`${label}: unexpected region`);
      }
      if (
        destination.assumeRoleArn !==
        role(`cdk-${qualifier}-file-publishing-role-${accountId}-${region}`)
      ) {
        fail(`${label}: not published through the file publishing role`);
      }
      if (!/^[a-f0-9]{64}\.(zip|json)$/.test(String(destination.objectKey))) {
        fail(`${label}: unexpected object key`);
      }
    }
  }
  return problems;
}

function main(argv) {
  const [dir, flag, stage] = argv;
  if (!dir || flag !== '--stage' || !stage || argv.length !== 3) {
    console.error('Usage: validate-cloud-assembly.mjs <assembly dir> --stage <staging|production>');
    return 2;
  }
  const problems = validateCloudAssembly(dir, { stage });
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::Cloud assembly: ${problem}`);
    console.error(
      `The assembly was refused (${problems.length} problem(s)). Nothing was deployed.`,
    );
    return 1;
  }
  console.log(`Cloud assembly for LongTweet-${stage} is plain files and one stack. OK to deploy.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
