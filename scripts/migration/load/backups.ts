import { DescribeBackupCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DescribeDBClusterSnapshotsCommand, RDSClient } from '@aws-sdk/client-rds';
import type { BackupProof } from './ledger';
import type { TargetSpec } from './target';

const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ApplyWindow {
  exportedAt: string;
  /** Apply start on the ledger database clock. */
  startedAt: string;
}

export async function verifyBackups(
  spec: TargetSpec,
  proof: BackupProof,
  window: ApplyWindow,
  clients?: { dynamo: DynamoDBClient; rds: RDSClient },
) {
  const cluster = spec.kind === 'aws' ? spec.ledger.cluster : null;
  const match = cluster?.match(/^arn:([^:]+):rds:([^:]+):(\d+):cluster:([^:]+)$/);
  if (spec.kind !== 'aws' || !match || match[2] !== spec.region)
    throw new Error('Backup verification needs an AWS target and its owner cluster ARN');
  const [, partition, region, account, clusterId] = match;
  const { tableArn } = spec;
  const exportedAt = Date.parse(window.exportedAt);
  const startedAt = Date.parse(window.startedAt);
  if (!Number.isFinite(exportedAt) || !Number.isFinite(startedAt) || exportedAt >= startedAt)
    throw new Error('The verified export must have finished before apply started');
  const inWindow = (date: Date | undefined) => {
    const at = date?.getTime() ?? NaN;
    return at > exportedAt && at <= startedAt && at >= startedAt - BACKUP_MAX_AGE_MS;
  };
  if (!proof.dynamodb.startsWith(`${tableArn}/backup/`))
    throw new Error('The DynamoDB backup ARN must belong to the target table');

  const dynamo = clients?.dynamo ?? new DynamoDBClient({ region });
  const rds = clients?.rds ?? new RDSClient({ region });
  const [ddb, aurora] = await Promise.all([
    dynamo.send(new DescribeBackupCommand({ BackupArn: proof.dynamodb })),
    rds.send(new DescribeDBClusterSnapshotsCommand({ DBClusterSnapshotIdentifier: proof.aurora })),
  ]);
  if (
    ddb.BackupDescription?.BackupDetails?.BackupStatus !== 'AVAILABLE' ||
    ddb.BackupDescription.BackupDetails.BackupType !== 'USER' ||
    ddb.BackupDescription.BackupDetails.BackupArn !== proof.dynamodb ||
    ddb.BackupDescription.SourceTableDetails?.TableArn !== tableArn
  ) {
    throw new Error('The target DynamoDB on-demand backup must be available');
  }
  if (!inWindow(ddb.BackupDescription.BackupDetails.BackupCreationDateTime))
    throw new Error(
      'The DynamoDB backup must be after the export and within 24 hours before apply',
    );
  const snapshot = aurora.DBClusterSnapshots?.find(
    (snapshot) =>
      snapshot.Status === 'available' &&
      snapshot.SnapshotType === 'manual' &&
      snapshot.DBClusterIdentifier === clusterId &&
      (snapshot.DBClusterSnapshotIdentifier === proof.aurora ||
        snapshot.DBClusterSnapshotArn === proof.aurora) &&
      snapshot.DBClusterSnapshotArn?.startsWith(
        `arn:${partition}:rds:${region}:${account}:cluster-snapshot:`,
      ),
  );
  if (!snapshot)
    throw new Error('A manual Aurora snapshot of the target cluster must be available');
  if (!inWindow(snapshot.SnapshotCreateTime))
    throw new Error(
      'The Aurora snapshot must be after the export and within 24 hours before apply',
    );
}
