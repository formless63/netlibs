import { ProviderError, type ProviderErrorOptions } from "@formless63/provider-http";

export const provider = "Invoice Ninja";

export class InvoiceNinjaError extends ProviderError {
  constructor(options: Omit<ProviderErrorOptions, "provider">) {
    super({ ...options, provider });
    this.name = "InvoiceNinjaError";
  }
}

export function invalidResponse(): InvoiceNinjaError {
  return new InvoiceNinjaError({ kind: "invalid_response", message: "Invoice Ninja returned an unsupported response" });
}
