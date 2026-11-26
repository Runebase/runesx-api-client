import { poolStore, getPools } from './store/poolStore.mjs';
import { coinStore, getCoins } from './store/coinStore.mjs';
import { chainStore, getChains } from './store/chainStore.mjs';
import { walletStore, getWallets } from './store/walletStore.mjs';
import { userSharesStore, getUserShares } from './store/userSharesStore.mjs';
import { orderbookStore, getAllOrderBooks } from './store/orderbookStore.mjs';
import { getMarkets } from './store/marketStore.mjs';

const INITIAL_DATA_TIMEOUT_MS = 30_000;

// One initial wait: it resolves with each store's data once the store's first
// full update ('isInitial') came, and rejects at the socket's first connect
// error or disconnect, at onClose (the client closed the socket for good:
// disconnect(), or a second initialize(); a socket that never connected emits
// no 'disconnect'), or after 30 seconds. However it settles, it takes off every
// listener it put on the socket, its close listener and its timer, so the
// connect errors and disconnects after it print only the socket handler's own
// lines (each wait used to leave three listeners per store for good).
//
// stores: [{ key, event, isReady, getData, label }]; messages: functions of the
// first store still pending (the one each store's own wait named before).
function waitForInitialData(socket, stores, onClose, messages) {
  return new Promise((resolve, reject) => {
    const data = {};
    const pending = [];
    for (const store of stores) {
      if (store.isReady()) {
        data[store.key] = store.getData();
      } else {
        pending.push(store);
      }
    }
    const result = () => Object.fromEntries(stores.map((store) => [store.key, data[store.key]]));
    if (pending.length === 0) {
      resolve(result());
      return;
    }

    const listeners = [];
    let removeCloseListener = () => {};
    let settled = false;

    function settle() {
      settled = true;
      clearTimeout(timeout);
      for (const [event, handler] of listeners) {
        socket.off(event, handler);
      }
      listeners.length = 0;
      removeCloseListener();
    }

    function fail(message) {
      if (settled) { return; }
      settle();
      reject(new Error(message));
    }

    function listen(event, handler) {
      socket.on(event, handler);
      listeners.push([event, handler]);
    }

    const timeout = setTimeout(() => fail(messages.timeout(pending[0])), INITIAL_DATA_TIMEOUT_MS);

    for (const store of pending) {
      listen(store.event, (update) => {
        const index = pending.indexOf(store);
        if (settled || index === -1 || !(update && update.isInitial)) { return; }
        pending.splice(index, 1);
        data[store.key] = store.getData();
        if (pending.length === 0) {
          settle();
          resolve(result());
        }
      });
    }

    listen('connect_error', (err) => {
      console.error('Socket connect error:', err.message);
      fail(messages.connectError(pending[0]));
    });

    listen('disconnect', (reason) => {
      console.error('Socket disconnected:', reason);
      fail(messages.disconnect(pending[0]));
    });

    const remove = onClose(() => fail(messages.close(pending[0])));
    if (typeof remove === 'function') {
      if (settled) {
        remove();
      } else {
        removeCloseListener = remove;
      }
    }
  });
}

// ---- The full initial wait (initialize()) ----

const _fullStores = [
  { key: 'pools', event: 'pools_updated', isReady: () => poolStore.isInitialReceived, getData: getPools, label: 'pool' },
  { key: 'coins', event: 'coins_updated', isReady: () => coinStore.isInitialReceived, getData: getCoins, label: 'coin' },
  { key: 'chains', event: 'chains_updated', isReady: () => chainStore.isInitialReceived, getData: getChains, label: 'chain' },
  { key: 'wallets', event: 'wallets_updated', isReady: () => walletStore.isInitialReceived, getData: getWallets, label: 'wallet' },
  { key: 'userShares', event: 'user_shares_updated', isReady: () => userSharesStore.isInitialReceived, getData: getUserShares, label: 'user shares' },
  { key: 'orderbooks', event: 'orderbooks_initial', isReady: () => orderbookStore.isInitialReceived, getData: getAllOrderBooks, label: 'orderbook' },
];

const _fullMessages = {
  timeout: (store) => `Timeout waiting for initial ${store.label} data`,
  connectError: () => 'Socket connection failed',
  disconnect: (store) => `Socket disconnected before receiving initial ${store.label} data`,
  close: (store) => `Socket closed before receiving initial ${store.label} data`,
};

// onClose(listener): the socket handler's (socket.mjs); see waitForInitialData.
export function waitForStores(socket, onClose = () => {}) {
  return waitForInitialData(socket, _fullStores, onClose, _fullMessages);
}

// ---- Selective store waiting (for public-only initialization) ----

const _storeDefinitions = {
  pools: {
    waitEvent: 'pools_updated',
    checkReady: () => poolStore.isInitialReceived,
    getData: getPools,
  },
  coins: {
    waitEvent: 'coins_updated',
    checkReady: () => coinStore.isInitialReceived,
    getData: getCoins,
  },
  chains: {
    waitEvent: 'chains_updated',
    checkReady: () => chainStore.isInitialReceived,
    getData: getChains,
  },
  orderbooks: {
    waitEvent: 'orderbooks_initial',
    checkReady: () => orderbookStore.isInitialReceived,
    getData: getAllOrderBooks,
  },
  markets: {
    waitEvent: 'markets_initial',
    checkReady: () => true, // fire-and-forget, resolve immediately
    getData: getMarkets,
  },
};

const _selectiveMessages = {
  timeout: (store) => `Timeout waiting for initial ${store.label} data`,
  connectError: (store) => `Socket connection failed while waiting for ${store.label}`,
  disconnect: (store) => `Socket disconnected before receiving initial ${store.label} data`,
  close: (store) => `Socket closed before receiving initial ${store.label} data`,
};

export function waitForSelectiveStores(socket, requestedStores, onClose = () => {}) {
  // Stores not in the map (buckets, operations, messages, status) are silently skipped.
  const stores = [...new Set(requestedStores)]
    .filter((storeName) => _storeDefinitions[storeName])
    .map((storeName) => {
      const def = _storeDefinitions[storeName];
      return { key: storeName, event: def.waitEvent, isReady: def.checkReady, getData: def.getData, label: storeName };
    });
  return waitForInitialData(socket, stores, onClose, _selectiveMessages);
}
