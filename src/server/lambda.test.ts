import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CreateInvalidationCommand, CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { fakeDynamo } from '../../tests/aws-fakes';
import { CloudFrontInvalidator } from './cdn';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  fixtureCheck,
  isScheduledEvent,
  lambdaRequestInfo,
  loadOriginSecret,
  loadStageParameters,
} from './lambda';
import { S3ExportStore } from './exports';
import { fakeS3 } from '../../tests/aws-fakes';
import { DynamoRateLimiter, MemoryRateLimiter } from './rate-limit';

describe('loadStageParameters', () => {
  it('reads the runtime parameter and the X keys in one call, with decryption', async () => {
    const ssm = mockClient(SSMClient);
    ssm.on(GetParametersCommand).resolves({
      Parameters: [
        {
          Name: '/longtweet/staging/runtime',
          Value: '{"siteUrl":"https://d1.cloudfront.net","distributionId":"E123"}',
        },
        { Name: '/longtweet/staging/x-consumer-key', Value: 'key' },
        { Name: '/longtweet/staging/x-consumer-secret', Value: 'secret' },
      ],
    });
    const params = await loadStageParameters(
      new SSMClient({ region: 'us-east-1' }),
      '/longtweet/staging',
    );
    expect(params).toEqual({
      runtime: { siteUrl: 'https://d1.cloudfront.net', distributionId: 'E123' },
      x: { consumerKey: 'key', consumerSecret: 'secret' },
    });
    expect(ssm.commandCalls(GetParametersCommand)[0]?.args[0].input).toEqual({
      Names: [
        '/longtweet/staging/runtime',
        '/longtweet/staging/x-consumer-key',
        '/longtweet/staging/x-consumer-secret',
      ],
      WithDecryption: true,
    });
    ssm.restore();
  });

  it('turns X sign-in off when the keys are missing', async () => {
    const ssm = mockClient(SSMClient);
    ssm.on(GetParametersCommand).resolves({
      Parameters: [{ Name: '/longtweet/dev/runtime', Value: '{}' }],
      InvalidParameters: ['/longtweet/dev/x-consumer-key', '/longtweet/dev/x-consumer-secret'],
    });
    const params = await loadStageParameters(
      new SSMClient({ region: 'us-east-1' }),
      '/longtweet/dev',
    );
    expect(params.x).toBeNull();
    ssm.restore();
  });
});

describe('lambdaRequestInfo', () => {
  const request = (headers: Record<string, string>, sourceIp?: string) => ({
    req: { header: (name: string) => headers[name.toLowerCase()] },
    env: {
      lambdaContext: { awsRequestId: 'aws-req-1' },
      event: { requestContext: { http: { sourceIp } } },
    },
  });

  it('uses the verified edge header without interpreting an IPv6 port', () => {
    expect(lambdaRequestInfo(request({ 'x-longtweet-viewer-ip': '2001:db8::9' })).ip).toBe(
      '2001:db8::9',
    );
  });

  it("uses CloudFront's viewer address (IPv4 and IPv6)", () => {
    expect(
      lambdaRequestInfo(request({ 'cloudfront-viewer-address': '198.51.100.10:46532' })),
    ).toEqual({
      requestId: 'aws-req-1',
      ip: '198.51.100.10',
    });
    expect(
      lambdaRequestInfo(
        request({ 'cloudfront-viewer-address': '2001:db8:85a3::8a2e:370:7334:46532' }),
      ).ip,
    ).toBe('2001:db8:85a3::8a2e:370:7334');
  });

  it('never takes the IP from anything else (X-Forwarded-For, the source IP)', () => {
    const forged = request({ 'x-forwarded-for': '203.0.113.99' }, '192.0.2.1');
    expect(lambdaRequestInfo(forged).ip).toBe('unknown');
    expect(lambdaRequestInfo(request({ 'cloudfront-viewer-address': 'garbage' })).ip).toBe(
      'unknown',
    );
  });
});

describe('CloudFrontInvalidator', () => {
  it('invalidates both the public path and the rewritten key', async () => {
    const cloudfront = mockClient(CloudFrontClient);
    cloudfront.on(CreateInvalidationCommand).resolves({});
    await new CloudFrontInvalidator({
      client: new CloudFrontClient({ region: 'us-east-1' }),
      distributionId: 'E123',
    }).invalidatePosts(['abc123XYZ', 'def456UVW']);
    const calls = cloudfront.commandCalls(CreateInvalidationCommand);
    // One invalidation for the whole batch.
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0].input;
    expect(input?.DistributionId).toBe('E123');
    expect(input?.InvalidationBatch?.Paths).toEqual({
      Quantity: 4,
      Items: ['/abc123XYZ', '/posts/abc123XYZ', '/def456UVW', '/posts/def456UVW'],
    });
    cloudfront.restore();
  });
});

describe('rate limiters', () => {
  it('memory: fixed windows', async () => {
    let now = 0;
    const limiter = new MemoryRateLimiter(() => now);
    for (let i = 0; i < 3; i++) expect((await limiter.hit('a', 3, 1000)).allowed).toBe(true);
    expect(await limiter.hit('a', 3, 1000)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect((await limiter.hit('b', 3, 1000)).allowed).toBe(true);
    now = 1000;
    expect((await limiter.hit('a', 3, 1000)).allowed).toBe(true);
  });

  it('dynamodb: one atomic ADD per hit on a time-bucket item with a TTL', async () => {
    let now = 5 * 60_000 + 1;
    const dynamo = fakeDynamo();
    const limiter = new DynamoRateLimiter({
      client: dynamo.client,
      tableName: 'table',
      now: () => now,
    });
    for (let i = 0; i < 10; i++)
      expect((await limiter.hit('auth/abc', 10, 600_000)).allowed).toBe(true);
    expect((await limiter.hit('auth/abc', 10, 600_000)).allowed).toBe(false);
    const item = dynamo.items.get('ratelimit/auth/abc\u00000');
    expect(item?.count).toEqual({ N: '11' });
    expect(Number(item?.ttl?.N)).toBe(600 + 60);
    now = 600_000;
    expect((await limiter.hit('auth/abc', 10, 600_000)).allowed).toBe(true);
    const update = dynamo.calls().find((c) => c.command === 'UpdateItemCommand');
    expect(update?.input).toMatchObject({ TableName: 'table', ReturnValues: 'UPDATED_NEW' });
  });
});

describe('loadOriginSecret', () => {
  it('reads the secret string once', async () => {
    const secrets = mockClient(SecretsManagerClient);
    secrets.on(GetSecretValueCommand).resolves({ SecretString: 'shared-secret' });
    const value = await loadOriginSecret(
      new SecretsManagerClient({ region: 'us-east-1' }),
      'arn:x',
    );
    expect(value).toBe('shared-secret');
    expect(secrets.commandCalls(GetSecretValueCommand)[0]?.args[0].input).toEqual({
      SecretId: 'arn:x',
    });
    secrets.restore();
  });
});

describe('S3ExportStore', () => {
  it('uploads the zip under exports/ and returns a short-lived presigned link', async () => {
    const s3 = fakeS3('site-bucket');
    // Presigning is local; the fake credentials never leave the test.
    const client = s3.client;
    client.config.credentials = () =>
      Promise.resolve({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example-secret' });
    const store = new S3ExportStore({ client, bucket: 'site-bucket', now: () => 0 });
    const zip = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    const link = await store.save(zip, 'longtweet-rico-2026-11-29.zip');
    const [key, object] = [...s3.objects.entries()][0] ?? [];
    expect(key).toMatch(/^exports\/[A-Za-z0-9_-]{32}\.zip$/);
    expect(object?.body).toEqual(zip);
    expect(object?.contentType).toBe('application/zip');
    expect(object?.contentDisposition).toBe('attachment; filename="longtweet-rico-2026-11-29.zip"');
    const url = new URL(link.url);
    expect(url.hostname).toContain('site-bucket');
    expect(url.pathname).toBe(`/${key ?? ''}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(link.expiresAt).toBe(new Date(300_000).toISOString());
  });
});

describe('fixtureCheck', () => {
  it('heads exactly the fixture key and reports whether it is there', async () => {
    const s3 = mockClient(S3Client);
    s3.on(HeadObjectCommand).resolvesOnce({}).rejectsOnce(new Error('NotFound'));
    const check = fixtureCheck(new S3Client({ region: 'us-east-1' }), 'site-bucket');
    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
    expect(s3.commandCalls(HeadObjectCommand).map((call) => call.args[0].input)).toEqual([
      { Bucket: 'site-bucket', Key: 'posts/healthchk' },
      { Bucket: 'site-bucket', Key: 'posts/healthchk' },
    ]);
    s3.restore();
  });
});

describe('isScheduledEvent', () => {
  it('recognizes only EventBridge schedules, never an HTTP request', () => {
    expect(
      isScheduledEvent({ source: 'aws.events', 'detail-type': 'Scheduled Event', detail: {} }),
    ).toBe(true);
    expect(isScheduledEvent({ version: '2.0', rawPath: '/api/health', headers: {} })).toBe(false);
    expect(
      isScheduledEvent({
        version: '2.0',
        rawPath: '/api/health',
        headers: { source: 'aws.events', 'detail-type': 'Scheduled Event' },
      }),
    ).toBe(false);
    expect(isScheduledEvent({ source: 'aws.events', 'detail-type': 'Other' })).toBe(false);
    expect(isScheduledEvent(null)).toBe(false);
  });
});
