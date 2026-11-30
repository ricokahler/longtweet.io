import { DescribeBackupCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DescribeDBClusterSnapshotsCommand, RDSClient } from '@aws-sdk/client-rds';
import type { BackupProof } from './ledger';
import type { TargetSpec } from './target';

export async function verifyBackups(
  spec: TargetSpec,
  proof: BackupProof,
  clients?: { dynamo: DynamoDBClient; rds: RDSClient },
) {
  const cluster =
    spec.kind === 'aws' ? (spec.ledger?.cluster ?? process.env.MIGRATION_CLUSTER_ARN) : null;
  const match = cluster?.match(/^arn:([^:]+):rds:([^:]+):(\d+):cluster:([^:]+)$/);
  if (spec.kind !== 'aws' || !match || match[2] !== spec.region)
    throw new Error('Backup verification needs an AWS target and its owner cluster ARN');
  const [, partition, region, account, clusterId] = match;
  const tableArn = `arn:${partition}:dynamodb:${region}:${account}:table/${spec.table}`;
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
  if (
    !aurora.DBClusterSnapshots?.some(
      (snapshot) =>
        snapshot.Status === 'available' &&
        snapshot.SnapshotType === 'manual' &&
        snapshot.DBClusterIdentifier === clusterId &&
        (snapshot.DBClusterSnapshotIdentifier === proof.aurora ||
          snapshot.DBClusterSnapshotArn === proof.aurora) &&
        snapshot.DBClusterSnapshotArn?.startsWith(
          `arn:${partition}:rds:${region}:${account}:cluster-snapshot:`,
        ),
    )
  ) {
    throw new Error('A manual Aurora snapshot of the target cluster must be available');
  }
}
