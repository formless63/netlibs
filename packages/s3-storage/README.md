# @formless63/s3-storage

Private AWS S3 and S3-compatible object operations for Node and Bun.

```ts
import { createStorage } from '@formless63/s3-storage';

const storage = createStorage({ bucket: 'example-uploads', region: 'us-east-1', prefix: 'private' });
try {
  const key = storage.createKey('documents');
  await storage.putObject(key, 'Hello', { contentType: 'text/plain', contentLength: 5 });
  const download = await storage.presignDownload(key, { ttl: 60 });
  // Send download.url only to the authorized recipient.
} finally {
  storage.close();
}
```

Supply credentials explicitly or let the AWS SDK resolve credentials. Set a trusted custom endpoint for compatible services. Custom endpoints default to path-style addressing. HTTP endpoints require an explicit `allowInsecureHttp` opt-in for a trusted local or otherwise protected network. Options for presigned operations are bounded to 30–3600 seconds. Keep URLs private and match signed request headers exactly.

Downloads return a Node readable stream. Consume it or destroy it. List calls return one page and an opaque cursor. Multipart completion takes increasing part numbers and explicit ETags. A presigned PUT does not enforce the final object size. Call `verifyUploadedObject` before accepting the object. Applications own bucket provisioning, authorization and cleanup. Provider failures are reported as safe `StorageError` values with a stable `kind`. Requests are attempted once.
