import { expect, test } from "bun:test";
import { createInvoiceNinjaClient, InvoiceNinjaError } from "../src/index.ts";

const options = { baseUrl: "https://billing.example.test", apiToken: "synthetic-token" };

test("reads exact amounts over a single bounded request", async () => {
  let count = 0;
  const client = createInvoiceNinjaClient({
    ...options,
    async fetch(url, init) {
      count++;
      expect(url).toBe("https://billing.example.test/api/v1/invoices/invoice-001");
      expect(init.headers["X-API-TOKEN"]).toBe("synthetic-token");
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      return new Response('{"data":{"id":"invoice-001","status_id":4,"amount":123456789012345678.012300,"balance":"0.00"}}');
    },
  });
  expect(await client.getInvoice("invoice-001")).toMatchObject({
    id: "invoice-001", status: "paid", amount: "123456789012345678.0123", balance: "0",
  });
  expect(count).toBe(1);
});

test("refuses mismatched IDs, duplicate keys, and provider error bodies", async () => {
  for (const body of ['{"data":{"id":"other"}}', '{"data":{"id":"client-1","id":"client-1"}}']) {
    const client = createInvoiceNinjaClient({ ...options, fetch: async () => new Response(body) });
    await expect(client.getClient("client-1")).rejects.toMatchObject({ kind: "invalid_response" });
  }
  const client = createInvoiceNinjaClient({
    ...options, fetch: async () => new Response("synthetic-token", { status: 403 }),
  });
  try {
    await client.getClient("client-1");
    throw new Error("Expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(InvoiceNinjaError);
    expect(error).toMatchObject({ kind: "forbidden" });
    expect(JSON.stringify(error)).not.toContain("synthetic-token");
  }
  await expect(client.getClient("../")).rejects.toMatchObject({ kind: "invalid_input" });
});
