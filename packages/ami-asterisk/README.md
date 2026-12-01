# @formless63/ami-asterisk

Small general-purpose Asterisk Manager Interface (AMI) TCP client for Node/Bun.
It can send AMI actions and subscribe to events, independently of fax.

**Status:** experimental and private. Protocol unit tests use a mock Asterisk server.

```ts
import { AmiTcpClient } from '@formless63/ami-asterisk';

const ami = new AmiTcpClient({
  username: process.env.ASTERISK_AMI_USER!,
  secret: process.env.ASTERISK_AMI_SECRET!
});
await ami.connect();
const unsubscribe = ami.subscribe((event) => {
  // Process only the events your application needs; avoid logging sensitive fields.
  if (event.Event === 'FullyBooted') console.info('Asterisk started');
});
const response = await ami.action('Ping');
unsubscribe();
ami.close();
```

- Plaintext AMI connections are restricted to loopback. Use an SSH tunnel for a
  remote Asterisk host; never expose AMI passwords or port 5038 on the network.
- Login, action/response correlation, duplicate `Variable` headers, event subscriptions,
  timeouts, cancellation and CRLF header-injection protection are supported.
- No auto-reconnect, automatic retries, command execution, call-control workflow,
  persistent event storage or secure remote transport is bundled.
- Apply least-privilege AMI user permissions for the actions/events you actually use.
  In particular, do not grant arbitrary `command` privileges to a web application's user.

See [Asterisk AMI documentation](https://docs.asterisk.org/Configuration/Interfaces/Asterisk-Manager-Interface-AMI/AMI-v2-Specification/).
