// src/socket.mjs
import { io } from 'socket.io-client';

import { setInitialPools, updatePool, resetPools } from './store/poolStore.mjs';
import { setInitialCoins, updateCoin, resetCoins } from './store/coinStore.mjs';
import { setInitialChains, updateChain, resetChains } from './store/chainStore.mjs';
import { setInitialWallets, updateWallet, resetWallets } from './store/walletStore.mjs';
import { setInitialUserShares, updateUserShare, resetUserShares } from './store/userSharesStore.mjs';
import { setInitialOrderBooks, updateOrderBook, resetOrderBooks, setUserOrders, updateUserOrder } from './store/orderbookStore.mjs';
import { setInitialMarkets, addOrUpdateMarket, resetMarkets } from './store/marketStore.mjs';
import { setExchangeConfig } from './store/exchangeConfigStore.mjs';

// ---- Shared public event handler registration ----
// Used by both setupSocket and setupPublicSocket to avoid duplicating handler code.
function _registerPublicHandlers(socket, emit) {
  socket.on('exchange_config', (cfg) => {
    setExchangeConfig(cfg);
    emit('exchange_config', cfg);
  });

  socket.on('markets_initial', (data) => {
    setInitialMarkets(data);
    emit('markets_initial', data);
  });

  socket.on('market_created', (data) => {
    addOrUpdateMarket(data);
    emit('market_created', data);
  });

  socket.on('market_updated', (data) => {
    addOrUpdateMarket(data);
    emit('market_updated', data);
  });

  socket.on('pools_updated', ({ pools, isInitial }) => {
    if (isInitial) {
      setInitialPools(pools);
    } else {
      pools.forEach(pool => updatePool(pool));
    }
    emit('pools_updated', { pools, isInitial });
  });

  socket.on('coins_updated', ({ coins, isInitial }) => {
    if (isInitial) {
      setInitialCoins(coins);
    } else {
      coins.forEach(coin => updateCoin(coin));
    }
    emit('coins_updated', { coins, isInitial });
  });

  socket.on('chains_updated', ({ chains, isInitial }) => {
    if (isInitial) {
      setInitialChains(chains);
    } else {
      chains.forEach(chain => updateChain(chain));
    }
    emit('chains_updated', { chains, isInitial });
  });

  socket.on('buckets_updated', (data) => {
    emit('buckets_updated', data);
  });

  socket.on('operations_updated', (operations) => {
    emit('operations_updated', operations);
  });

  socket.on('recent_yard_messages', (data) => {
    emit('recent_yard_messages', data);
  });

  socket.on('status_updated', (data) => {
    emit('status_updated', data);
  });

  socket.on('orderbooks_initial', ({ books, isInitial }) => {
    if (isInitial) {
      setInitialOrderBooks(books);
    }
    emit('orderbooks_initial', { books, isInitial });
  });

  socket.on('orderbook_updated', ({ pair, bids, asks }) => {
    updateOrderBook(pair, bids, asks);
    emit('orderbook_updated', { pair, bids, asks });
  });

  socket.on('user_orders_initial', (orders) => {
    setUserOrders(orders);
    emit('user_orders_initial', orders);
  });

  socket.on('order_updated', (data) => {
    updateUserOrder(data);
    emit('order_updated', data);
  });

  socket.on('clob_trade', (trade) => {
    emit('clob_trade', trade);
  });

  socket.on('volumeUpdate', (data) => {
    emit('volumeUpdate', data);
  });

  socket.on('operationUpdate', (operation) => {
    emit('operationUpdate', operation);
  });

  socket.on('candlestick_updated', (data) => {
    emit('candlestick_updated', data);
  });
}

// ---- Keeping the connection: the heartbeat, and the reconnects socket.io-client doesn't make ----
const HEARTBEAT_INTERVAL_MS = 30_000;
const RECONNECT_FIRST_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60_000;
const RECONNECT_STABLE_MS = 60_000;

// The heartbeat: a 'ping' every 30 s while the socket is connected. It starts
// at every 'connect' (the one running cleared first, so never two) and stops at
// every 'disconnect' and at close(); a socket that never connected has none.
//
// The reconnects: socket.io-client reconnects by itself after a lost connection
// (transport close, ping timeout: its own delays, 1 to 5 s), but never after a
// disconnect the server made on purpose (reason 'io server disconnect') nor
// after a connection the server refused (a 'connect_error' that leaves the
// socket inactive: its middleware said no, e.g. a connection limit or an
// internal error). For those two, once the socket has connected at least once,
// the client calls socket.connect() itself after a delay:
//   - the first delay is 1 s, and each such event in a row doubles it, up to
//     5 minutes: 1, 2, 4, 8 ... 256, 300, 300 s;
//   - the delay goes back to 1 s only once a connection has stayed up for 60 s.
//     A connect alone doesn't reset it, so a server that disconnects the client
//     right after every connect sees the delays grow. 60 s is twelve times
//     socket.io-client's own longest delay and longer than anything that
//     happens at a connection's start (the middleware, the joins, the initial
//     data); a server that drops every connection after a minute or more sees
//     at most one reconnect a minute.
//   - close() (the client's disconnect(), a second initialize()) cancels a
//     pending reconnect and none is made after it; a disconnect the client asked
//     for ('io client disconnect') is never reconnected.
// Every other disconnect reason is left to socket.io-client's own reconnection
// (never two reconnects for one disconnect). Before the first connect a refusal
// is the caller's to handle: initialize() rejects at the first connect error.
function _keepConnection(socket) {
  let heartbeat = null;
  let reconnectTimer = null;
  let stableTimer = null;
  let delay = RECONNECT_FIRST_DELAY_MS;
  let hasConnected = false;
  let stopped = false;

  function stopHeartbeat() {
    clearInterval(heartbeat);
    heartbeat = null;
  }

  function stopStableTimer() {
    clearTimeout(stableTimer);
    stableTimer = null;
  }

  function cancelReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function scheduleReconnect(why) {
    if (stopped || reconnectTimer) { return; }
    const wait = delay;
    delay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
    console.log(`${why}: reconnecting in ${wait / 1000}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped && !socket.connected) {
        socket.connect();
      }
    }, wait);
  }

  socket.on('connect', () => {
    hasConnected = true;
    cancelReconnect();
    stopHeartbeat();
    heartbeat = setInterval(() => {
      if (socket.connected) {
        socket.emit('ping');
      }
    }, HEARTBEAT_INTERVAL_MS);
    stopStableTimer();
    stableTimer = setTimeout(() => {
      stableTimer = null;
      delay = RECONNECT_FIRST_DELAY_MS;
    }, RECONNECT_STABLE_MS);
  });

  socket.on('disconnect', (reason) => {
    stopHeartbeat();
    stopStableTimer();
    if (reason === 'io server disconnect') {
      scheduleReconnect('The server closed the connection');
    }
  });

  socket.on('connect_error', (err) => {
    if (hasConnected && !socket.active) {
      scheduleReconnect(`The server refused the connection (${err.message})`);
    }
  });

  function stop() {
    stopped = true;
    stopHeartbeat();
    stopStableTimer();
    cancelReconnect();
  }

  return { stop };
}

// ---- Closing a socket for good ----
// socket.io emits 'disconnect' only for a socket that was connected: close()
// stops the heartbeat and any pending reconnect whether it connected or not.
// It disconnects the socket (which stops socket.io-client's reconnecting; a
// connected one emits 'disconnect' first, resetting the stores and rejecting
// the initial waits as before), takes off every listener this module and
// waitForStores put on the socket and its manager, settles the initial waits
// still pending (their timers cleared) and drops the callbacks registered
// through on().
function _createClose({ socket, keeper, managerHandlers, callbacks }) {
  const closeListeners = [];
  let closed = false;

  // Returns a function that takes the listener off again (a wait that settled
  // before the close no longer needs it).
  function onClose(listener) {
    if (closed) {
      listener();
      return () => {};
    }
    closeListeners.push(listener);
    return () => {
      const index = closeListeners.indexOf(listener);
      if (index !== -1) {
        closeListeners.splice(index, 1);
      }
    };
  }

  function close() {
    if (closed) { return; }
    closed = true;
    keeper.stop();
    socket.disconnect();
    for (const [event, handler] of managerHandlers) {
      socket.io.off(event, handler);
    }
    socket.off();
    for (const listener of closeListeners.splice(0)) {
      try { listener(); } catch (e) { console.error('Error in a close listener:', e.message); }
    }
    for (const event of Object.keys(callbacks)) {
      delete callbacks[event];
    }
  }

  return { close, onClose };
}

export function setupSocket(config) {
  const socket = io(config.socketUrl, {
    auth: { authorization: `Bearer ${config.apiKey}` },
    extraHeaders: { authorization: `Bearer ${config.apiKey}` },
    transports: ['websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  const errorCount = { count: 0 };

  // User-registered event callbacks
  const callbacks = {};

  function emit(event, data) {
    if (callbacks[event]) {
      callbacks[event].forEach((cb) => {
        try { cb(data); } catch (e) { console.error(`Error in ${event} callback:`, e.message); }
      });
    }
  }

  socket.on('connect', () => {
    socket.emit('join_public');
    socket.emit('join_private');
    errorCount.count = 0;
    emit('connect', null);
  });

  socket.on('connect_error', (err) => {
    console.log('Socket connect error:', err.message);
    errorCount.count += 1;
    if (errorCount.count >= 3) {
      resetPools();
      resetCoins();
      resetChains();
      resetWallets();
      resetUserShares();
      resetOrderBooks();
      resetMarkets();
    }
    emit('connect_error', err);
  });

  socket.on('disconnect', (reason) => {
    console.log('Disconnected from Socket.IO server:', reason);
    resetPools();
    resetCoins();
    resetChains();
    resetWallets();
    resetUserShares();
    resetMarkets();
    emit('disconnect', reason);
  });

  // The manager's handlers, kept so close() can take them off (socket.io-client
  // keeps the first manager of an address for the life of the process).
  const managerHandlers = [
    ['reconnect_attempt', (attempt) => {
      console.log(`Reconnect attempt #${attempt}`);
      emit('reconnect_attempt', attempt);
    }],
    ['reconnect', () => {
      emit('reconnect', null);
    }],
    ['reconnect_error', (err) => {
      console.log('Reconnect error:', err.message);
      errorCount.count += 1;
      if (errorCount.count >= 3) {
        resetPools();
        resetCoins();
        resetChains();
        resetWallets();
        resetUserShares();
        resetOrderBooks();
      }
      emit('reconnect_error', err);
    }],
  ];
  for (const [event, handler] of managerHandlers) {
    socket.io.on(event, handler);
  }

  socket.on('error', (err) => {
    console.log('Socket error:', err.message);
    emit('error', err);
  });

  // ---- Public room events (shared handler) ----
  _registerPublicHandlers(socket, emit);

  // ---- Private room events ----

  socket.on('wallets_updated', ({ wallets, isInitial }) => {
    if (isInitial) {
      setInitialWallets(wallets);
    } else {
      wallets.forEach(wallet => updateWallet(wallet));
    }
    emit('wallets_updated', { wallets, isInitial });
  });

  socket.on('user_shares_updated', ({ userShares, isInitial }) => {
    if (isInitial) {
      setInitialUserShares(userShares);
    } else {
      userShares.forEach(share => updateUserShare(share));
    }
    emit('user_shares_updated', { userShares, isInitial });
  });

  socket.on('deposit_address_generated', (data) => {
    emit('deposit_address_generated', data);
  });

  socket.on('deposit_processed', (data) => {
    emit('deposit_processed', data);
  });

  socket.on('withdrawal_processed', (data) => {
    emit('withdrawal_processed', data);
  });

  socket.on('withdrawal_initiated', (data) => {
    emit('withdrawal_initiated', data);
  });

  socket.on('withdrawal_pin_generated', (data) => {
    emit('withdrawal_pin_generated', data);
  });

  socket.on('withdrawal_queued', (data) => {
    emit('withdrawal_queued', data);
  });

  socket.on('withdrawal_canceled', (data) => {
    emit('withdrawal_canceled', data);
  });

  socket.on('withdrawal_updated', (data) => {
    emit('withdrawal_updated', data);
  });

  socket.on('withdrawal_expired', (data) => {
    emit('withdrawal_expired', data);
  });

  socket.on('yard_message', (message) => {
    emit('yard_message', message);
  });

  socket.on('message_deleted', (data) => {
    emit('message_deleted', data);
  });

  socket.on('banned', (data) => {
    emit('banned', data);
  });

  socket.on('yard_read_marked', (data) => {
    emit('yard_read_marked', data);
  });

  socket.on('session_expired', (data) => {
    emit('session_expired', data);
  });

  socket.on('pong', () => {
    emit('pong', null);
  });

  // ---- Convenience methods ----

  function on(event, callback) {
    if (!callbacks[event]) {
      callbacks[event] = [];
    }
    callbacks[event].push(callback);
  }

  function off(event, callback) {
    if (!callbacks[event]) { return; }
    if (callback) {
      callbacks[event] = callbacks[event].filter((cb) => cb !== callback);
    } else {
      delete callbacks[event];
    }
  }

  function joinCandlesticks(pair, timeframe) {
    socket.emit('join_candlesticks', { pair, timeframe });
  }

  function leaveCandlesticks(pair, timeframe) {
    socket.emit('leave_candlesticks', { pair, timeframe });
  }

  function sendYardMessage(text) {
    socket.emit('yard_message', { text });
  }

  function deleteMessage(messageId) {
    socket.emit('delete_message', { messageId });
  }

  function markYardRead() {
    socket.emit('mark_yard_read');
  }

  function leavePublic() {
    socket.leave('public');
  }

  function leavePrivate() {
    socket.leave('private');
  }

  // The heartbeat and the reconnects socket.io-client doesn't make
  // (_keepConnection), its listeners after the handler's own.
  const keeper = _keepConnection(socket);
  const { close, onClose } = _createClose({ socket, keeper, managerHandlers, callbacks });

  return {
    socket,
    close,
    onClose,
    on,
    off,
    joinCandlesticks,
    leaveCandlesticks,
    sendYardMessage,
    deleteMessage,
    markYardRead,
    leavePublic,
    leavePrivate,
  };
}

// ---- Public-only socket (no auth) ----

const _storeResetMap = {
  pools: resetPools,
  coins: resetCoins,
  chains: resetChains,
  orderbooks: resetOrderBooks,
  markets: resetMarkets,
};

export function setupPublicSocket(config, requestedStores) {
  const _requestedStores = new Set(requestedStores);

  const socket = io(config.socketUrl, {
    transports: ['websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  const errorCount = { count: 0 };

  // User-registered event callbacks
  const callbacks = {};

  function emit(event, data) {
    if (callbacks[event]) {
      callbacks[event].forEach((cb) => {
        try { cb(data); } catch (e) { console.error(`Error in ${event} callback:`, e.message); }
      });
    }
  }

  socket.on('connect', () => {
    socket.emit('join_public_selective', { stores: [..._requestedStores] });
    errorCount.count = 0;
    emit('connect', null);
  });

  socket.on('connect_error', (err) => {
    console.log('Socket connect error:', err.message);
    errorCount.count += 1;
    if (errorCount.count >= 3) {
      for (const store of _requestedStores) {
        if (_storeResetMap[store]) { _storeResetMap[store](); }
      }
    }
    emit('connect_error', err);
  });

  socket.on('disconnect', (reason) => {
    console.log('Disconnected from Socket.IO server:', reason);
    for (const store of _requestedStores) {
      if (_storeResetMap[store]) { _storeResetMap[store](); }
    }
    emit('disconnect', reason);
  });

  // The manager's handlers, kept so close() can take them off.
  const managerHandlers = [
    ['reconnect_attempt', (attempt) => {
      console.log(`Reconnect attempt #${attempt}`);
      emit('reconnect_attempt', attempt);
    }],
    ['reconnect', () => {
      emit('reconnect', null);
    }],
    ['reconnect_error', (err) => {
      console.log('Reconnect error:', err.message);
      errorCount.count += 1;
      if (errorCount.count >= 3) {
        for (const store of _requestedStores) {
          if (_storeResetMap[store]) { _storeResetMap[store](); }
        }
      }
      emit('reconnect_error', err);
    }],
  ];
  for (const [event, handler] of managerHandlers) {
    socket.io.on(event, handler);
  }

  socket.on('error', (err) => {
    console.log('Socket error:', err.message);
    emit('error', err);
  });

  // ---- Public room events (shared handler) ----
  _registerPublicHandlers(socket, emit);

  socket.on('pong', () => {
    emit('pong', null);
  });

  // ---- Convenience methods ----

  function on(event, callback) {
    if (!callbacks[event]) {
      callbacks[event] = [];
    }
    callbacks[event].push(callback);
  }

  function off(event, callback) {
    if (!callbacks[event]) { return; }
    if (callback) {
      callbacks[event] = callbacks[event].filter((cb) => cb !== callback);
    } else {
      delete callbacks[event];
    }
  }

  function requestStores(additionalStores) {
    for (const store of additionalStores) {
      _requestedStores.add(store);
    }
    socket.emit('request_stores', { stores: additionalStores });
  }

  function joinCandlesticks(pair, timeframe) {
    socket.emit('join_candlesticks', { pair, timeframe });
  }

  function leaveCandlesticks(pair, timeframe) {
    socket.emit('leave_candlesticks', { pair, timeframe });
  }

  // The heartbeat and the reconnects socket.io-client doesn't make
  // (_keepConnection), its listeners after the handler's own.
  const keeper = _keepConnection(socket);
  const { close, onClose } = _createClose({ socket, keeper, managerHandlers, callbacks });

  return {
    socket,
    close,
    onClose,
    on,
    off,
    requestStores,
    joinCandlesticks,
    leaveCandlesticks,
  };
}
