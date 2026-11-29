import { CreateInvalidationCommand, type CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { randomUUID } from 'node:crypto';

/** Removes a deleted post from the CDN cache. */
export interface CdnInvalidator {
  invalidatePost(postId: string): Promise<void>;
}

export const noopInvalidator: CdnInvalidator = {
  invalidatePost: () => Promise.resolve(),
};

export interface CloudFrontInvalidatorOptions {
  client: CloudFrontClient;
  distributionId: string;
}

export class CloudFrontInvalidator implements CdnInvalidator {
  readonly #client: CloudFrontClient;
  readonly #distributionId: string;

  constructor(options: CloudFrontInvalidatorOptions) {
    this.#client = options.client;
    this.#distributionId = options.distributionId;
  }

  async invalidatePost(postId: string): Promise<void> {
    // Readers request /{id}; the router rewrites it to /posts/{id}. Invalidate
    // both forms so the cached page is gone whichever one CloudFront keyed it by.
    const paths = [`/${postId}`, `/posts/${postId}`];
    await this.#client.send(
      new CreateInvalidationCommand({
        DistributionId: this.#distributionId,
        InvalidationBatch: {
          CallerReference: `${postId}-${randomUUID()}`,
          Paths: { Quantity: paths.length, Items: paths },
        },
      }),
    );
  }
}
