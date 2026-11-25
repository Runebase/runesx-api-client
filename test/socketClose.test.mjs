// disconnect() and a second initialize() close the client's socket for good,
// also a socket that never connected: socket.io emits 'disconnect' only for a
// socket that was connected, so the heartbeat timer setupSocket starts with
// every socket stayed for the life of the process, and each retry of a failed
// initialize() left one more reconnecting socket.
//
// The client is pointed at an address nothing listens on: every connect fails
// at once (ECONNREFUSED). The timers are Jest's fake ones (the heartbeat,
// socket.io's reconnect and connect timeouts, the initial waits' timeouts), so
// `jest.getTimerCount()` counts what the client left; the sockets the client
// makes are recorded through a wrapper around socket.io-client's `io`.
import net from 'node:net';

import * as realSocketIo from 'socket.io-client';
import {
  jest, describe, test, expect, beforeAll, beforeEach, afterEach,
} from '@jest/globals';

const sockets = [];
jest.unstable_mockModule('socket.io-client', () => ({
  ...realSocketIo,
  io: (...args) => {
    const socket = realSocketIo.io(...args);
    sockets.push(socket);
    return socket;
  },
}));

const { createRunesXClient } = await import('../src/index.mjs');

// A local port nothing listens on: one the system just handed out and closed.
const closedPort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

let socketUrl;
let clients;

const newClient = () => {
  const client = createRunesXClient({ apiKey: 'test-key', apiUrl: socketUrl, socketUrl });
  clients.push(client);
  return client;
};

// The socket was closed for good: not reconnecting, its manager and its
// connection closed, no listener of the client's left on it.
const expectClosed = (socket) => {
  expect(socket.active).toBe(false);
  expect(socket.connected).toBe(false);
  expect(socket.io._readyState).toBe('closed');
  expect(socket.io.engine?.readyState ?? 'closed').toBe('closed');
  expect(socket.hasListeners('connect_error')).toBe(false);
  expect(socket.io.hasListeners('reconnect_attempt')).toBe(false);
};

// Counts the reconnect attempts each socket's manager makes from now on.
const watchReconnects = (socket) => {
  const seen = { attempts: 0 };
  socket.io.on('reconnect_attempt', () => { seen.attempts += 1; });
  return seen;
};

beforeAll(async () => {
  socketUrl = `http://127.0.0.1:${await closedPort()}`;
});

beforeEach(() => {
  sockets.length = 0;
  clients = [];
  // Only the timers: socket.io and ws need the real nextTick and setImmediate.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'Date', 'hrtime', 'performance'] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const client of clients) {
    client.disconnect();
  }
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('disconnect()', () => {
  test('after initialize() against an address nothing listens on: no timer and no socket left', async () => {
    const client = newClient();
    await expect(client.initialize()).rejects.toThrow('Socket connection failed');
    expect(sockets).toHaveLength(1);
    const [socket] = sockets;
    // Left as it is, the socket reconnects for ever, its heartbeat beside it.
    expect(socket.active).toBe(true);
    expect(jest.getTimerCount()).toBeGreaterThan(0);

    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
    expectClosed(socket);

    const reconnects = watchReconnects(socket);
    jest.advanceTimersByTime(10 * 60_000);
    expect(reconnects.attempts).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    expect(() => client.getSocket()).toThrow('Client not initialized');
  });

  test('after initializePublic() against an address nothing listens on: no timer and no socket left', async () => {
    const client = newClient();
    await expect(client.initializePublic({ stores: ['pools', 'coins'] })).rejects.toThrow('Socket connection failed');
    expect(sockets).toHaveLength(1);

    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
    expectClosed(sockets[0]);
  });

  test('while initialize() still waits for the first answer: it rejects at once, no timer left', async () => {
    const client = newClient();
    const initializing = client.initialize();
    client.disconnect();
    await expect(initializing).rejects.toThrow(/Socket closed before receiving initial .* data/);
    expect(jest.getTimerCount()).toBe(0);
    expectClosed(sockets[0]);
  });

  test('twice, or before any initialize(): nothing happens', () => {
    const client = newClient();
    expect(() => client.disconnect()).not.toThrow();
    expect(() => client.disconnect()).not.toThrow();
    expect(sockets).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('a second initialize()', () => {
  test('closes the first socket: one socket left, reconnecting, with its own timers only', async () => {
    const client = newClient();
    await expect(client.initialize()).rejects.toThrow('Socket connection failed');
    const timersOfOneSocket = jest.getTimerCount();

    await expect(client.initialize()).rejects.toThrow('Socket connection failed');
    expect(sockets).toHaveLength(2);
    const [first, second] = sockets;
    expectClosed(first);
    expect(second.active).toBe(true);
    expect(jest.getTimerCount()).toBe(timersOfOneSocket);

    const firstReconnects = watchReconnects(first);
    jest.advanceTimersByTime(10_000);
    expect(firstReconnects.attempts).toBe(0);

    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
    expectClosed(second);
  });

  test('initializePublic() after initialize() closes the first socket too', async () => {
    const client = newClient();
    await expect(client.initialize()).rejects.toThrow('Socket connection failed');
    await expect(client.initializePublic()).rejects.toThrow('Socket connection failed');
    expect(sockets).toHaveLength(2);
    expectClosed(sockets[0]);
    expect(sockets[1].active).toBe(true);

    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
  });
});
