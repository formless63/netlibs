export interface StorageOptions {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  allowInsecureHttp?: boolean;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  prefix?: string;
  presignTtlSeconds?: number;
}
