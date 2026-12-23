# @formless63/ntfy-sender

Publish notifications to an [ntfy](https://ntfy.sh) server. Experimental: tested against stubs, not yet run
against a real server.

```ts
import { createNtfySender } from '@formless63/ntfy-sender';

const publish = createNtfySender({ baseUrl: 'https://ntfy.example.com', token });
const sent = await publish('backups', 'The nightly backup finished.', {
  title: 'Backup',
  priority: 'high',
  tags: ['white_check_mark'],
  click: 'https://example.com/backups'
});
console.log(sent); // { id: '…', time: 1800000000, topic: 'backups' }
```

## API

`createNtfySender(options)` returns `publish(topic, message, options?)`.

| Sender option | Meaning |
| --- | --- |
| `baseUrl` | The server's root URL. Required. |
| `token` | Access token. Leave it out for an open topic. |
| `timeoutMs` | Default 15 000. |
| `maxResponseBytes`, `rateBudget`, `fetch` | As in `provider-http`. There is no local rate limit unless you give one. |
| `allowLoopbackHttp`, `allowHttpHost` | Opt in to plain http for chosen hosts. |

`publish` sends one JSON `POST` to the server root, with the topic in the body
([publish as JSON](https://docs.ntfy.sh/publish/#publish-as-json)). Its options are `title`, `priority`
(1 to 5, or `min`, `low`, `default`, `high`, `max`, `urgent`), `tags`, `click`, `markdown`, `delay`, `icon`,
`attach`, `filename`, `actions` (at most three: `view`, `broadcast`, `http`, `copy`) and `signal`.

The result is `{ id, time, topic }`. `time` is in Unix seconds. A field the server did not state is `null`.

## What it refuses

Before any request:

- a topic that is not 1 to 64 letters, digits, `_` or `-`;
- neither a message nor a title (with only a title, ntfy shows `triggered` as the message);
- a priority outside the list, a tag with a comma, a line break in a one-line field, an `icon` or `attach` that
  is not http or https, a fourth action, and any unknown option.

## Errors

Every failure is an `NtfyError` (a `ProviderError`) with `kind`, `status` and `retryAfterMs`. `providerCode` is
ntfy's numeric error code when the server sent one. The server's error text is left out, because it can quote
what was published.

Nothing is retried. After `timeout`, `unavailable` or `invalid_response` the message may already have been
delivered, so sending it again can notify twice; `retryable` does not mean that repeating is safe.

## Credential safety

The token is sent only as `Authorization: Bearer`, never in a URL or body. https is required unless you opt in,
and with plain http the token and message cross the network unencrypted. Redirects are refused. Errors hold no
token, topic, title, message, header or URL.

A topic name on an open server works like a password, and ntfy stores published messages for a while. An
`http` action's headers and body reach every subscriber of the topic: do not put a secret there that they
should not have.

## Limitations

- Publishing only: no subscribing, updating or deleting notifications, file upload, e-mail or phone calls.
- Size limits are the server's and are not checked here. ntfy's defaults are 4096 bytes for a message (a
  longer one becomes an attachment or is refused), 1 KB for a title and 512 bytes for all tags. The whole JSON
  body is limited too, so large `actions` count against it.
- There is no `timezone` option: a natural-language `delay` is read in the server's time zone.
- Behaviour was taken from the ntfy publishing documentation and server source.
