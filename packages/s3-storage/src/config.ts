import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { StorageError } from "./errors.ts";
import { normalizeStoragePrefix } from "./keys.ts";

import type { StorageOptions } from "./types.ts";

export function presignTtl(value: number): number {
  if (!Number.isInteger(value) || value < 30 || value > 3600)
    throw new StorageError("invalid_input");
  return value;
}

export function storageConfig(options: StorageOptions) {
  try {
    const { bucket, region, endpoint, credentials } = options;
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(region)) throw new Error();
    if (endpoint) {
      const url = new URL(endpoint);
      if ((url.protocol !== "https:" && !(url.protocol === "http:" && options.allowInsecureHttp === true)) || url.username || url.password ||
          url.search || url.hash || url.pathname !== "/") throw new Error();
    }
    if (credentials && (!credentials.accessKeyId || !credentials.secretAccessKey))
      throw new Error();
    const client: S3ClientConfig = {
      region,
      ...(endpoint ? { endpoint } : {}),
      ...(credentials ? { credentials: { ...credentials } } : {}),
      forcePathStyle: options.forcePathStyle ?? Boolean(endpoint),
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 1,
      requestHandler: {
        connectionTimeout: 3_000, requestTimeout: 15_000, socketTimeout: 15_000,
        throwOnRequestTimeout: true,
      },
    };
    return {
      bucket, client,
      prefix: normalizeStoragePrefix(options.prefix),
      ttl: presignTtl(options.presignTtlSeconds ?? 600),
    };
  } catch {
    throw new StorageError("configuration");
  }
}
