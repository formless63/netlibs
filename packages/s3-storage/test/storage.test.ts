import { expect, test } from "bun:test";
import { createStorage, StorageError, validateStorageKey } from "../src/index.ts";

test("signs bounded private requests and rejects keys outside the configured prefix", async () => {
  const storage = createStorage({
    bucket: "example-uploads", region: "us-east-1", endpoint: "https://s3.example.test",
    prefix: "private", credentials: { accessKeyId: "synthetic-key", secretAccessKey: "synthetic-secret" },
  });
  try {
    const upload = await storage.presignUpload("private/example.txt", { contentType: "text/plain" });
    const url = new URL(upload.url);
    expect(url.pathname).toBe("/example-uploads/private/example.txt");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(upload.headers).toEqual({ "Content-Type": "text/plain" });
    await expect(storage.presignDownload("outside/example.txt")).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(storage.presignDownload("private/example.txt", { ttl: 9999 })).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(storage.checkStorage(AbortSignal.abort())).rejects.toMatchObject({ kind: "cancelled" });
  } finally {
    storage.close();
  }
});

test("configuration and keys fail without exposing credentials", () => {
  expect(() => validateStorageKey("private/../other")).toThrow(StorageError);
  expect(() => createStorage({
    bucket: "example-uploads", region: "us-east-1", endpoint: "https://synthetic-secret@s3.example.test",
  })).toThrow("Storage configuration is incomplete or invalid");
});

test("writes and streams an object against a synthetic HTTP endpoint", async () => {
  const { createServer } = await import("node:http");
  let uploaded = "";
  const server = createServer(async (request, response) => {
    expect(request.url?.split("?")[0]).toBe("/example-uploads/private/example.txt");
    if (request.method === "PUT") {
      for await (const chunk of request) uploaded += chunk.toString();
    }
    response.setHeader("Content-Type", "text/plain");
    response.setHeader("ETag", '"fixture"');
    if (request.method === "GET") response.end(uploaded);
    else response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  const storage = createStorage({
    bucket: "example-uploads", region: "us-east-1", endpoint: `http://127.0.0.1:${port}`,
    allowInsecureHttp: true,
    credentials: { accessKeyId: "synthetic-key", secretAccessKey: "synthetic-secret" },
  });
  try {
    expect(await storage.putObject("private/example.txt", "hello")).toEqual({ etag: '"fixture"' });
    const result = await storage.getObject("private/example.txt");
    expect(result.contentType).toBe("text/plain");
    if (!result.body) throw new Error("Missing response stream");
    let text = "";
    for await (const chunk of result.body) text += Buffer.from(chunk).toString();
    expect(text).toBe("hello");
  } finally {
    storage.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
