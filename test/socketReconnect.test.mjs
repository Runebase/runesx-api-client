// The client while RunesX goes away and comes back (CD306):
// 1. the heartbeat (the 'ping' every 30 s) starts again at every reconnection
//    (it stopped for good at the first disconnect);
// 2. the initial waits (initialize(), initializePublic(), requestStores())
//    take their listeners off the socket once they settle, so a later connect
//    error prints the client's own line once (it printed seven);
// 3. a disconnect the server makes on purpose ('io server disconnect', which
//    socket.io-client never reconnects by itself) is reconnected after a delay
//    that doubles from 1 s up to 5 minutes, reset only by a connection that
//    stayed up 60 s; the client's disconnect() cancels a pending reconnect.
//
// The client talks to a real socket.io server on an ephemeral local port. The
// timers are Jest's fake ones (the heartbeat, the backoff, socket.io's own
// reconnect delays); the I/O is real, so each test waits for it between moves
// of the fake clock (`waitFor`, on setImmediate, which isn't faked). The server
// pings once in 10 minutes, so engine.io's own ping never fires in a test. The
// sockets the client makes are recorded through a wrapper around
// socket.io-client's `io`, as in socketClose.test.mjs.
import http from 'node:http';
import net from 'node:net';
import { performance } from 'node:perf_hooks';

import * as realSocketIo from 'socket.io-client';
import { Server } from 'socket.io';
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
const { setupSocket, setupPublicSocket } = await import('../src/socket.mjs');
const { resetPools } = await import('../src/store/poolStore.mjs');
const { resetCoins } = await import('../src/store/coinStore.mjs');
const { resetChains } = await import('../src/store/chainStore.mjs');
const { resetWallets } = await import('../src/store/walletStore.mjs');
const { resetUserShares } = await import('../src/store/userSharesStore.mjs');
const { resetOrderBooks } = await import('../src/store/orderbookStore.mjs');
const { resetMarkets } = await import('../src/store/marketStore.mjs');

// socket.io-client's first reconnect delay: 1 s ± 50% (reconnectionDelay 1000).
const SOCKET_IO_FIRST_RECONNECT_MAX_MS = 1_500;

// Lets the real I/O run until the condition holds (5 s of real time at most).
const waitFor = async (condition, what) => {
  const giveUpAt = performance.now() + 5_000;
  while (!condition()) {
    if (performance.now() > giveUpAt) {
      throw new Error(`Gave up waiting for ${what}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
};

// A local port nothing listens on: one the system just handed out and closed.
const closedPort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const initialData = {
  pools: ['pools_updated', { pools: [], isInitial: true }],
  coins: ['coins_updated', { coins: [], isInitial: true }],
  chains: ['chains_updated', { chains: [], isInitial: true }],
  orderbooks: ['orderbooks_initial', { books: {}, isInitial: true }],
  markets: ['markets_initial', []],
  wallets: ['wallets_updated', { wallets: [], isInitial: true }],
  userShares: ['user_shares_updated', { userShares: [], isInitial: true }],
};

// A stand-in for RunesX's socket server: it answers the client's joins with
// empty initial data, and can stay silent, refuse new connections in its
// middleware, or disconnect every new connection on purpose at once.
const startServer = async () => {
  const httpServer = http.createServer();
  const io = new Server(httpServer, {
    transports: ['websocket'],
    pingInterval: 10 * 60_000,
    pingTimeout: 10 * 60_000,
  });
  const server = {
    io,
    connections: 0, // connections the middleware let through
    sockets: [], // their server-side sockets, the latest last
    joins: [], // the join events the clients sent
    tcp: new Set(), // TCP connections still open
    answer: true, // send the initial data when a client joins
    kick: false, // disconnect every new connection on purpose ('io server disconnect')
    refuse: false, // refuse new connections in the middleware (a connect_error)
    closed: false,
  };
  httpServer.on('connection', (tcpSocket) => {
    server.tcp.add(tcpSocket);
    tcpSocket.on('close', () => server.tcp.delete(tcpSocket));
  });
  const send = (socket, stores) => {
    if (!server.answer) { return; }
    for (const store of stores) {
      if (initialData[store]) {
        socket.emit(...initialData[store]);
      }
    }
  };
  io.use((socket, next) => (server.refuse ? next(new Error('Refused by the test server')) : next()));
  io.on('connection', (socket) => {
    server.connections += 1;
    server.sockets.push(socket);
    if (server.kick) {
      socket.disconnect(true);
      return;
    }
    socket.on('join_public', () => {
      server.joins.push('join_public');
      send(socket, ['pools', 'coins', 'chains', 'orderbooks']);
    });
    socket.on('join_private', () => {
      server.joins.push('join_private');
      send(socket, ['wallets', 'userShares']);
    });
    socket.on('join_public_selective', ({ stores }) => {
      server.joins.push('join_public_selective');
      send(socket, stores);
    });
    socket.on('request_stores', ({ stores }) => send(socket, stores));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  server.url = `http://127.0.0.1:${httpServer.address().port}`;
  server.latest = () => server.sockets[server.sockets.length - 1];
  server.close = async () => {
    if (server.closed) { return; }
    server.closed = true;
    await new Promise((resolve) => io.close(() => resolve()));
  };
  return server;
};

// The listeners on a socket, by event: the socket handler's own, and the
// initial waits' while they wait.
const listenerEvents = [
  'connect', 'connect_error', 'disconnect',
  'pools_updated', 'coins_updated', 'chains_updated', 'orderbooks_initial', 'markets_initial',
  'wallets_updated', 'user_shares_updated',
];
const listenerCounts = (socket) => Object.fromEntries(listenerEvents.map((event) => [event, socket.listeners(event).length]));

// The lines printed (console.log and console.error) whose first part is `text`.
const lines = (text) => [...console.log.mock.calls, ...console.error.mock.calls]
  .filter(([first]) => first === text).length;

let closedUrl;
let ownListeners;
let server;
let clients;

const newClient = (url = server.url) => {
  const client = createRunesXClient({ apiKey: 'test-key', apiUrl: url, socketUrl: url });
  clients.push(client);
  return client;
};

// The server disconnects the client's socket on purpose; resolves once the
// client saw it and the connection is closed on both sides.
const serverDisconnects = async (reasons, count) => {
  server.latest().disconnect(true);
  await waitFor(() => reasons.length === count, 'the client to see the server disconnect');
  await waitFor(() => server.tcp.size === 0, 'the connection to close');
};

// The client calls socket.connect() exactly `delayMs` after now, not before.
const expectReconnectAfter = (connect, delayMs) => {
  const before = connect.mock.calls.length;
  jest.advanceTimersByTime(delayMs - 1);
  expect(connect).toHaveBeenCalledTimes(before);
  jest.advanceTimersByTime(1);
  expect(connect).toHaveBeenCalledTimes(before + 1);
};

beforeAll(async () => {
  closedUrl = `http://127.0.0.1:${await closedPort()}`;
  // The socket handlers' own listeners, before any wait adds its own.
  const own = (handler) => {
    const counts = listenerCounts(handler.socket);
    handler.close();
    return counts;
  };
  ownListeners = {
    private: own(setupSocket({ socketUrl: closedUrl, apiKey: 'test-key' })),
    public: own(setupPublicSocket({ socketUrl: closedUrl }, ['pools', 'coins'])),
  };
});

beforeEach(async () => {
  sockets.length = 0;
  clients = [];
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  // The stores are the module's own: each test starts with none received.
  for (const reset of [resetPools, resetCoins, resetChains, resetWallets, resetUserShares, resetOrderBooks, resetMarkets]) {
    reset();
  }
  // Only the timers: socket.io and ws need the real nextTick and setImmediate.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'Date', 'hrtime', 'performance'] });
  server = await startServer();
});

afterEach(async () => {
  for (const client of clients) {
    client.disconnect();
  }
  await server.close();
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the heartbeat', () => {
  test('after RunesX drops the connection and socket.io-client reconnects, it pings every 30 s again, one heartbeat at a time', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const emit = jest.spyOn(socket, 'emit');
    const connect = jest.spyOn(socket, 'connect');
    const pings = () => emit.mock.calls.filter(([event]) => event === 'ping').length;

    jest.advanceTimersByTime(30_000);
    expect(pings()).toBe(1);

    for (let outage = 1; outage <= 3; outage += 1) {
      // The connection is lost (an outage, a restart): socket.io-client
      // reconnects by itself, the client doesn't add a reconnect of its own.
      server.latest().conn.close();
      await waitFor(() => !socket.connected, 'the client to see the connection lost');
      const before = pings();
      jest.advanceTimersByTime(SOCKET_IO_FIRST_RECONNECT_MAX_MS);
      await waitFor(() => socket.connected, 'socket.io-client to reconnect');
      expect(server.connections).toBe(outage + 1);

      jest.advanceTimersByTime(29_999);
      expect(pings()).toBe(before);
      jest.advanceTimersByTime(1);
      expect(pings()).toBe(before + 1);
      // One heartbeat: one ping each 30 s, not two.
      jest.advanceTimersByTime(60_000);
      expect(pings()).toBe(before + 3);
    }
    expect(connect).not.toHaveBeenCalled();

    // close() stops it.
    client.disconnect();
    await waitFor(() => server.tcp.size === 0, 'the connection to close');
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('the initial waits', () => {
  test('initialize() resolved: none of its listeners stay on the socket, and a later connect error prints the client\'s own line once', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    expect(listenerCounts(socket)).toEqual(ownListeners.private);

    // RunesX goes away: one disconnect line, then one line per connect error.
    await server.close();
    await waitFor(() => !socket.connected, 'the client to see the connection lost');
    expect(lines('Disconnected from Socket.IO server:')).toBe(1);
    expect(lines('Socket disconnected:')).toBe(0);
    jest.advanceTimersByTime(SOCKET_IO_FIRST_RECONNECT_MAX_MS);
    await waitFor(() => lines('Socket connect error:') > 0, 'the reconnect to fail');
    expect(lines('Socket connect error:')).toBe(1);
  });

  test('initializePublic() and requestStores() resolved: none of their listeners stay on the socket', async () => {
    const client = newClient();
    await client.initializePublic({ stores: ['pools', 'coins'] });
    const [socket] = sockets;
    expect(listenerCounts(socket)).toEqual(ownListeners.public);

    await client.requestStores(['chains', 'orderbooks']);
    expect(listenerCounts(socket)).toEqual(ownListeners.public);

    await server.close();
    await waitFor(() => !socket.connected, 'the client to see the connection lost');
    expect(lines('Socket disconnected:')).toBe(0);
    jest.advanceTimersByTime(SOCKET_IO_FIRST_RECONNECT_MAX_MS);
    await waitFor(() => lines('Socket connect error:') > 0, 'the reconnect to fail');
    expect(lines('Socket connect error:')).toBe(1);
  });

  test('a wait that times out takes its listeners off too', async () => {
    server.answer = false;
    const client = newClient();
    const initializing = client.initialize();
    const [socket] = sockets;
    await waitFor(() => socket.connected, 'the client to connect');
    jest.advanceTimersByTime(30_000);
    await expect(initializing).rejects.toThrow('Timeout waiting for initial pool data');
    expect(listenerCounts(socket)).toEqual(ownListeners.private);

    await server.close();
    await waitFor(() => !socket.connected, 'the client to see the connection lost');
    expect(lines('Socket disconnected:')).toBe(0);
    jest.advanceTimersByTime(SOCKET_IO_FIRST_RECONNECT_MAX_MS);
    await waitFor(() => lines('Socket connect error:') > 0, 'the reconnect to fail');
    expect(lines('Socket connect error:')).toBe(1);
  });

  test('a wait a connect error rejects takes its listeners off too', async () => {
    const client = newClient(closedUrl);
    await expect(client.initialize()).rejects.toThrow('Socket connection failed');
    const [socket] = sockets;
    expect(listenerCounts(socket)).toEqual(ownListeners.private);

    // socket.io-client tries again: that error prints the client's line only.
    const before = lines('Socket connect error:');
    jest.advanceTimersByTime(SOCKET_IO_FIRST_RECONNECT_MAX_MS);
    await waitFor(() => lines('Socket connect error:') > before, 'the reconnect to fail');
    expect(lines('Socket connect error:') - before).toBe(1);
  });

  test('a wait a disconnect rejects takes its listeners off too', async () => {
    server.answer = false;
    const client = newClient();
    const initializing = client.initialize();
    const [socket] = sockets;
    await waitFor(() => socket.connected, 'the client to connect');
    server.latest().conn.close();
    await expect(initializing).rejects.toThrow('Socket disconnected before receiving initial pool data');
    expect(listenerCounts(socket)).toEqual(ownListeners.private);
  });
});

describe('a disconnect the server makes on purpose', () => {
  test('is reconnected after 1 s, and the client joins its rooms again', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const reasons = [];
    client.on('disconnect', (reason) => reasons.push(reason));
    const connect = jest.spyOn(socket, 'connect');

    await serverDisconnects(reasons, 1);
    expect(reasons).toEqual(['io server disconnect']);
    // socket.io-client gave up on the socket: only the client reconnects it.
    expect(socket.active).toBe(false);

    expectReconnectAfter(connect, 1_000);
    await waitFor(() => socket.connected, 'the client to reconnect');
    expect(server.connections).toBe(2);
    await waitFor(() => server.joins.length === 4, 'the client to join again');
    expect(server.joins).toEqual(['join_public', 'join_private', 'join_public', 'join_private']);
  });

  test('a server that disconnects the client right after every connect sees the delays double, up to 5 minutes', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const reasons = [];
    let connects = 0;
    client.on('disconnect', (reason) => reasons.push(reason));
    client.on('connect', () => { connects += 1; });
    const connect = jest.spyOn(socket, 'connect');

    server.kick = true;
    await serverDisconnects(reasons, 1);
    const delays = [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((seconds) => seconds * 1_000);
    for (const [index, delay] of delays.entries()) {
      expectReconnectAfter(connect, delay);
      await waitFor(() => reasons.length === index + 2, 'the server to disconnect the client again');
      await waitFor(() => server.tcp.size === 0, 'the connection to close');
    }
    // Every reconnect connected (a connect alone doesn't reset the delay), and
    // every disconnect was the server's.
    expect(connects).toBe(delays.length);
    expect(reasons.every((reason) => reason === 'io server disconnect')).toBe(true);
    expect(connect).toHaveBeenCalledTimes(delays.length);
  });

  test('the delay goes back to 1 s only after a connection stayed up 60 s', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const reasons = [];
    client.on('disconnect', (reason) => reasons.push(reason));
    const connect = jest.spyOn(socket, 'connect');

    await serverDisconnects(reasons, 1);
    expectReconnectAfter(connect, 1_000);
    await waitFor(() => socket.connected, 'the client to reconnect');

    // Up 59 s: the next delay is still doubled.
    jest.advanceTimersByTime(59_000);
    await serverDisconnects(reasons, 2);
    expectReconnectAfter(connect, 2_000);
    await waitFor(() => socket.connected, 'the client to reconnect');

    // Up 60 s: back to 1 s.
    jest.advanceTimersByTime(60_000);
    await serverDisconnects(reasons, 3);
    expectReconnectAfter(connect, 1_000);
    await waitFor(() => socket.connected, 'the client to reconnect');
  });

  test('a reconnect the server refuses is tried again on the same backoff', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const reasons = [];
    let refusals = 0;
    client.on('disconnect', (reason) => reasons.push(reason));
    client.on('connect_error', () => { refusals += 1; });
    const connect = jest.spyOn(socket, 'connect');

    server.refuse = true;
    await serverDisconnects(reasons, 1);
    for (const [index, delay] of [1_000, 2_000].entries()) {
      expectReconnectAfter(connect, delay);
      await waitFor(() => refusals === index + 1, 'the server to refuse the reconnect');
      // socket.io-client gives up on a refused socket too.
      expect(socket.active).toBe(false);
      await waitFor(() => server.tcp.size === 0, 'the connection to close');
    }

    server.refuse = false;
    expectReconnectAfter(connect, 4_000);
    await waitFor(() => socket.connected, 'the client to reconnect');
  });

  test('disconnect() during the backoff cancels the reconnect', async () => {
    const client = newClient();
    await client.initialize();
    const [socket] = sockets;
    const reasons = [];
    client.on('disconnect', (reason) => reasons.push(reason));
    const connect = jest.spyOn(socket, 'connect');

    await serverDisconnects(reasons, 1);
    expectReconnectAfter(connect, 1_000);
    await waitFor(() => socket.connected, 'the client to reconnect');

    // The second delay is 2 s: the client disconnects 1 s into it.
    await serverDisconnects(reasons, 2);
    jest.advanceTimersByTime(1_000);
    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10 * 60_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(server.connections).toBe(2);
    expect(socket.active).toBe(false);
  });

  test('the public socket (initializePublic) is reconnected too, its heartbeat with it', async () => {
    const client = newClient();
    await client.initializePublic({ stores: ['pools'] });
    const [socket] = sockets;
    const reasons = [];
    client.on('disconnect', (reason) => reasons.push(reason));
    const connect = jest.spyOn(socket, 'connect');
    const emit = jest.spyOn(socket, 'emit');
    const pings = () => emit.mock.calls.filter(([event]) => event === 'ping').length;

    await serverDisconnects(reasons, 1);
    expect(reasons).toEqual(['io server disconnect']);
    expectReconnectAfter(connect, 1_000);
    await waitFor(() => socket.connected, 'the client to reconnect');
    await waitFor(() => server.joins.length === 2, 'the client to join again');
    expect(server.joins).toEqual(['join_public_selective', 'join_public_selective']);

    jest.advanceTimersByTime(30_000);
    expect(pings()).toBe(1);
  });
});
