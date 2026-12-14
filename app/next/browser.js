import { previewFetch } from './transport.js';

// esbuild injects these names only into the preview bundle. The shared
// dashboard and every other document keep their own browser globals.
const browser = globalThis;
const read = previewFetch(browser.fetch.bind(browser), browser.location.origin);
const storage = {
  /** @param {string} key */
  getItem(key) {
    try {
      return browser.sessionStorage.getItem('bdui.next.' + key);
    } catch {
      return null;
    }
  },
  /**
   * @param {string} key
   * @param {string} value
   */
  setItem(key, value) {
    try {
      browser.sessionStorage.setItem('bdui.next.' + key, value);
    } catch {
      // A private tab can still keep the active view in memory.
    }
  },
  /** @param {string} key */
  removeItem(key) {
    try {
      browser.sessionStorage.removeItem('bdui.next.' + key);
    } catch {
      // Storage can be unavailable.
    }
  }
};
export {
  read as fetch,
  read as 'globalThis.fetch',
  read as 'window.fetch',
  storage as localStorage,
  storage as 'window.localStorage',
  storage as 'globalThis.localStorage'
};
