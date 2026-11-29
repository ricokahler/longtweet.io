import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { CreateInvalidationCommand, CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { fakeDynamo } from '../../tests/aws-fakes';
import { CloudFrontInvalidator } from './cdn';
import { lambdaRequestInfo, loadStageParameters } from './lambda';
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

  it('falls back to the source IP', () => {
    expect(lambdaRequestInfo(request({}, '192.0.2.1')).ip).toBe('192.0.2.1');
  });
});

describe('CloudFrontInvalidator', () => {
  it('invalidates both the public path and the rewritten key', async () => {
    const cloudfront = mockClient(CloudFrontClient);
    cloudfront.on(CreateInvalidationCommand).resolves({});
    await new CloudFrontInvalidator({
      client: new CloudFrontClient({ region: 'us-east-1' }),
      distributionId: 'E123',
    }).invalidatePost('abc123XYZ');
    const input = cloudfront.commandCalls(CreateInvalidationCommand)[0]?.args[0].input;
    expect(input?.DistributionId).toBe('E123');
    expect(input?.InvalidationBatch?.Paths).toEqual({
      Quantity: 2,
      Items: ['/abc123XYZ', '/posts/abc123XYZ'],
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
