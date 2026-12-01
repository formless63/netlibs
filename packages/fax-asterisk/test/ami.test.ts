import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';

import { AmiError, AmiTcpClient } from '../src/index.ts';

let server: Server | undefined;
let socket: Socket | undefined;
afterEach(async () => {
  socket?.destroy();
  socket = undefined;
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

function actionValue(frame: string, name: string): string | undefined {
  return frame.split(/\r?\n/).find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
}

async function mockServer(
  onAction: (action: string, actionId: string, frame: string, channel: Socket) => void
): Promise<number> {
  server = createServer((channel) => {
    socket = channel;
    channel.write('Asterisk Call Manager/5.0.0\r\n');
    let buffer = '';
    channel.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n\r\n')) {
        const end = buffer.indexOf('\r\n\r\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 4);
        onAction(actionValue(frame, 'Action') ?? '', actionValue(frame, 'ActionID') ?? '', frame, channel);
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('not listening');
  return addr.port;
}

describe('AMI TCP client', () => {
  it('logs in, correlates responses, handles split frames, and delivers asynchronous events', async () => {
    const actions: string[] = [];
    const port = await mockServer((name, id, _frame, channel) => {
      actions.push(name);
      if (name === 'Login') channel.write(`Response: Success\r\nActionID: ${id}\r\n\r\n`);
      else if (name === 'Ping') {
        channel.write('Event: UserEvent\r\nUserEvent: NetlibsFaxResult\r\nJobId: example\r\n');
        channel.write(`Status: SUCCESS\r\n\r\nResponse: Success\r\nActionID: ${id}\r\n\r\n`);
      }
    });
    const client = new AmiTcpClient({ username: 'fax', secret: 'not-for-logs', port });
    await client.connect();
    const seen: string[] = [];
    const unsubscribe = client.subscribe((event) => seen.push(event.UserEvent ?? ''));
    expect((await client.action('Ping')).Response).toBe('Success');
    expect(seen).toEqual(['NetlibsFaxResult']);
    expect(actions).toEqual(['Login', 'Ping']);
    unsubscribe();
    client.close();
    await expect(client.action('Ping')).rejects.toMatchObject({ code: 'not_connected' });
  });

  it('blocks remote plaintext connections and CRLF header injection', async () => {
    expect(() => new AmiTcpClient({ host: 'example.com', username: 'fax', secret: 'secret' }))
      .toThrow(AmiError);
    const port = await mockServer((name, id, _frame, channel) => {
      if (name === 'Login') channel.write(`Response: Success\r\nActionID: ${id}\r\n\r\n`);
    });
    const client = new AmiTcpClient({ port, username: 'fax', secret: 'secret' });
    await client.connect();
    await expect(client.action('Originate', [['Channel', 'Mobile/phone/123\r\nAction: Command']]))
      .rejects.toMatchObject({ code: 'protocol_error' });
    client.close();
  });

  it('rejects failed login without returning the server response or secret', async () => {
    const port = await mockServer((name, id, _frame, channel) => {
      if (name === 'Login') channel.write(`Response: Error\r\nActionID: ${id}\r\nMessage: bad password: MY_SECRET\r\n\r\n`);
    });
    const client = new AmiTcpClient({ port, username: 'fax', secret: 'MY_SECRET' });
    try {
      await client.connect();
      throw new Error('unexpected login success');
    } catch (error) {
      expect(error).toBeInstanceOf(AmiError);
      expect((error as Error).message).not.toContain('MY_SECRET');
    }
  });
});
