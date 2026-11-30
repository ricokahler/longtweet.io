import { CreateInvalidationCommand, type CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { randomUUID } from 'node:crypto';

/** Removes deleted posts from the CDN cache. */
export interface CdnInvalidator {
  /** One request for all the ids (CloudFront: one invalidation, up to 1,500 posts). */
  invalidatePosts(postIds: readonly string[]): Promise<void>;
}

export const noopInvalidator: CdnInvalidator = {
  invalidatePosts: () => Promise.resolve(),
};

export interface CloudFrontInvalidatorOptions {
  client: CloudFrontClient;
  distributionId: string;
}

/** CloudFront takes at most 3,000 paths per invalidation; each post has two. */
export const MAX_POSTS_PER_INVALIDATION = 1500;

export class CloudFrontInvalidator implements CdnInvalidator {
  readonly #client: CloudFrontClient;
  readonly #distributionId: string;

  constructor(options: CloudFrontInvalidatorOptions) {
    this.#client = options.client;
    this.#distributionId = options.distributionId;
  }

  async invalidatePosts(postIds: readonly string[]): Promise<void> {
    for (let start = 0; start < postIds.length; start += MAX_POSTS_PER_INVALIDATION) {
      // Readers request /{id}; the router rewrites it to /posts/{id}. Invalidate
      // both forms so the cached page is gone whichever one CloudFront keyed it by.
      const paths = postIds
        .slice(start, start + MAX_POSTS_PER_INVALIDATION)
        .flatMap((postId) => [`/${postId}`, `/posts/${postId}`]);
      await this.#client.send(
        new CreateInvalidationCommand({
          DistributionId: this.#distributionId,
          InvalidationBatch: {
            CallerReference: randomUUID(),
            Paths: { Quantity: paths.length, Items: paths },
          },
        }),
      );
    }
  }
}
