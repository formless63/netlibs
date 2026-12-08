# @formless63/invoice-ninja-client

Read individual Invoice Ninja v5 clients and invoices. Responses are normalized and monetary amounts stay decimal strings.

```ts
import { createInvoiceNinjaClient } from '@formless63/invoice-ninja-client';

const client = createInvoiceNinjaClient({
  baseUrl: 'https://billing.example.test', apiToken: 'synthetic-token',
});
const invoice = await client.getInvoice('invoice-001', AbortSignal.timeout(3000));
```

The client sends the token in a header, refuses redirects, caps response sizes, and supports caller cancellation and a shared rate budget. It rejects mismatched IDs, duplicate JSON keys, and unsupported monetary values. Invoice currency is supplied by the caller's trusted application context. The client never creates drafts, sends invoices, or processes payments.

Experimental. The package tests exercise the wire contract using a stubbed transport. Check compatibility with your Invoice Ninja release before adopting it.
