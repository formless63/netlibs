import { assertHeaderSafe, createHttpClient, kindFromStatus, type FetchLike, type RateBudget } from "@formless63/provider-http";
import { z } from "zod";
import { invalidResponse, InvoiceNinjaError, provider } from "./errors.ts";
import { outputDecimal, parseExactJson } from "./json.ts";

export { InvoiceNinjaError } from "./errors.ts";

export interface InvoiceNinjaOptions {
  baseUrl: string;
  apiToken: string;
  allowLoopbackHttp?: boolean;
  fetch?: FetchLike;
  rateBudget?: RateBudget;
  timeoutMs?: number;
}

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const label = z.string().max(128).refine(
  (value) => !/[\uD800-\uDFFF]/u.test(value) && !/[\u0000-\u001f\u007f-\u009f]/u.test(value),
);
const envelope = z.object({ data: z.record(z.string(), z.unknown()) });
type InvoiceStatus = "draft" | "sent" | "partial" | "paid" | "cancelled" | "reversed";
const statuses = new Map<string, InvoiceStatus>([
  ["1", "draft"], ["2", "sent"], ["3", "partial"],
  ["4", "paid"], ["5", "cancelled"], ["6", "reversed"],
] as const);

function timestamp(value: unknown): Date | null {
  if (value == null) return null;
  if (typeof value !== "string" || !/^\d{1,13}(\.\d{1,3})?$/.test(value))
    throw invalidResponse();
  const [seconds, fraction = ""] = value.split(".");
  const millis = BigInt(seconds!) * 1000n + BigInt(fraction.padEnd(3, "0"));
  if (millis > 8640000000000000n) throw invalidResponse();
  return new Date(Number(millis));
}

export function createInvoiceNinjaClient(options: InvoiceNinjaOptions) {
  const token = assertHeaderSafe(provider, "API token", options.apiToken);
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (token.length > 8192 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000)
    throw new InvoiceNinjaError({ kind: "invalid_input", message: "Invalid Invoice Ninja client options" });
  const http = createHttpClient({
    provider,
    baseUrl: options.baseUrl,
    headers: { "X-API-TOKEN": token, "X-Requested-With": "XMLHttpRequest", Accept: "application/json" },
    secrets: [token],
    timeoutMs,
    maxResponseBytes: 2 * 1024 * 1024,
    ...(options.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.rateBudget ? { rateBudget: options.rateBudget } : {}),
    createError: (error) => new InvoiceNinjaError(error),
  });
  async function read(resource: "clients" | "invoices", id: string, signal?: AbortSignal) {
    if (!idSchema.safeParse(id).success)
      throw new InvoiceNinjaError({ kind: "invalid_input", message: "Invalid Invoice Ninja resource ID" });
    const operation = `${resource}.get`;
    const response = await http.request({
      operation,
      path: `/api/v1/${resource}/${id}`,
      ...(signal ? { signal } : {}),
    });
    if (response.status !== 200)
      throw http.error({
        kind: kindFromStatus(response.status),
        status: response.status,
        operation,
        message: "Invoice Ninja refused the request",
        retryAfterMs: response.retryAfterMs,
      });
    const parsed = envelope.safeParse(parseExactJson(response.text));
    if (!parsed.success || parsed.data.data.id !== id) throw invalidResponse();
    return parsed.data.data;
  }
  return {
    async getClient(id: string, signal?: AbortSignal) {
      const data = await read("clients", id, signal);
      const name = label.nullish().safeParse(data.name);
      if (!name.success) throw invalidResponse();
      return { id, name: name.data ?? null, deleted: data.is_deleted === true, updatedAt: timestamp(data.updated_at) };
    },
    async getInvoice(id: string, signal?: AbortSignal) {
      const data = await read("invoices", id, signal);
      const number = label.nullish().safeParse(data.number);
      if (!number.success) throw invalidResponse();
      const deleted = data.is_deleted === true;
      return {
        id,
        number: number.data ?? null,
        status: deleted ? "deleted" as const : (statuses.get(typeof data.status_id === "string" ? data.status_id : "") ?? "unknown" as const),
        amount: outputDecimal(data.amount),
        balance: outputDecimal(data.balance),
        deleted,
        updatedAt: timestamp(data.updated_at),
      };
    },
  };
}
