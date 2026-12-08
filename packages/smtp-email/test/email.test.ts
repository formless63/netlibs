import { expect, test } from "bun:test";
import { createEmail, emailError, validateMessage, type EmailConfig } from "../src/index.ts";

const config: EmailConfig = {
  host: "smtp.example.test", port: 587, security: "starttls",
  from: { address: "sender@example.test" }, maxRecipients: 2,
};
const message = {
  to: [{ address: "recipient@example.test" }], subject: "Hello", text: "Test message",
};

test("requires configured TLS and rejects malformed or excessive messages before connecting", async () => {
  const email = createEmail(config);
  expect(validateMessage(message, config).to).toEqual(message.to);
  await expect(email.sendEmail({ ...message, subject: "bad\r\nheader" })).rejects.toMatchObject({ code: "message" });
  await expect(email.sendEmail({ ...message, text: "a".repeat(1024 * 1024 + 1) })).rejects.toMatchObject({ code: "message" });
  await expect(email.sendEmail(message, AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled", retryable: false });
  email.close();
});

test("safe errors omit details from a provider response", () => {
  const error = emailError({ responseCode: 450, response: "synthetic-secret" });
  expect(error).toMatchObject({ kind: "temporary-rejection", retryable: true });
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain("synthetic-secret");
});

test("sends one SMTP message and reports acceptance", async () => {
  const { createServer } = await import("node:net");
  let sends = 0;
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 smtp.example.test fixture\r\n");
    let buffer = "";
    let data = false;
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end === -1) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") {
            sends++;
            data = false;
            socket.write("250 Accepted\r\n");
          }
        } else if (line === "DATA") {
          data = true;
          socket.write("354 Continue\r\n");
        } else if (line === "QUIT") {
          socket.end("221 Bye\r\n");
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  const email = createEmail({ ...config, host: "127.0.0.1", port, security: "opportunistic" });
  try {
    expect(await email.sendEmail(message)).toMatchObject({ outcome: "accepted", accepted: 1, rejected: 0 });
    expect(sends).toBe(1);
  } finally {
    email.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
