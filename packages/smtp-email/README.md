# @formless63/smtp-email

Send bounded transactional messages through SMTP, with explicit TLS and no automatic retry.

```ts
import { createEmail } from '@formless63/smtp-email';

const email = createEmail({
  host: 'smtp.example.test', port: 587, security: 'starttls',
  from: { address: 'sender@example.test' }, maxRecipients: 10,
});
try {
  await email.sendEmail({
    to: [{ address: 'recipient@example.test' }], subject: 'Hello', text: 'A message.',
  });
} finally {
  email.close();
}
```

Use `tls` for implicit TLS or `starttls` to require an upgrade. Use `opportunistic` only when a trusted deployment permits a plaintext connection. Send results contain accepted and rejected counts and the message ID. Headers and bodies are bounded. File and URL access are disabled.

A signal can stop an operation before SMTP dispatch. Once a send has started, await the transport result to avoid reporting a cancelled send that the server actually accepted. A connection loss after dispatch can leave delivery uncertain. `EmailError` exposes a safe classification.
