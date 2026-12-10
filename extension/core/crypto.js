/**
 * Phantom Proxy - Local Crypto Utility
 * Obfuscates sensitive data saved to chrome.storage.local.
 */

'use strict';

const STATIC_SALT = 'phantom-proxy-salt-7a91c4e2b8f0';
const STATIC_PASS = 'phantom-proxy-obfuscation-key-4f28d9c1';

let _cachedKeyPromise = null;

function getDerivedKey() {
  if (_cachedKeyPromise) return _cachedKeyPromise;

  const enc = new TextEncoder();
  _cachedKeyPromise = (async () => {
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      enc.encode(STATIC_PASS),
      'PBKDF2',
      false,
      ['deriveBits', 'deriveKey']
    );

    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: enc.encode(STATIC_SALT),
        iterations: 10000,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  })().catch(err => {
    _cachedKeyPromise = null;
    throw err;
  });

  return _cachedKeyPromise;
}

export async function encryptAuth(username, password) {
  if (!username && !password) return null;
  const key = await getDerivedKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify({ username, password }));
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    data
  );
  return {
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(cipherBuffer))
  };
}

export async function decryptAuth(ivArray, cipherArray) {
  const validSource = value => Array.isArray(value) || ArrayBuffer.isView(value);
  if (!validSource(ivArray) || !validSource(cipherArray)) return null;
  const iv = new Uint8Array(ivArray);
  const ciphertext = new Uint8Array(cipherArray);
  if (iv.byteLength !== 12 || ciphertext.byteLength === 0) return null;
  try {
    const key = await getDerivedKey();
    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertext
    );
    return JSON.parse(new TextDecoder().decode(plainBuffer));
  } catch {
    return null;
  }
}
