/**
 * core/credential-vault · Contraseña cifrada en el celular para reconectar solo.
 *
 * Al volver la señal, la app necesita una sesión del servidor para enviar y recibir cambios. Si
 * se entró sin señal (o la sesión del servidor venció), antes había que volver a escribir la
 * contraseña. Ahora se guarda cifrada (AES-GCM) con una llave que se crea en este navegador y
 * NO se puede extraer (WebCrypto, `extractable: false`); la llave y el dato cifrado viven en la
 * copia local (IndexedDB). Se borra al cerrar sesión y cuando el admin desactiva el acceso.
 */

import { offlineDelete, offlineGet, offlinePut, offlineSaved } from './offline-store.js';

const VAULT_KEY_ID = 'vault:key';
const vaultEntry = userId => `vault:cred:${userId}`;

async function vaultKey() {
  const existing = await offlineGet(VAULT_KEY_ID);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  offlinePut(VAULT_KEY_ID, key);
  await offlineSaved();
  return key;
}

/** Guarda (cifrados) el correo y la contraseña con que se entró. */
export async function rememberCredentials(userId, email, password) {
  if (!userId || !email || !password || !globalThis.crypto?.subtle) return;
  try {
    const key = await vaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify({ email, password })));
    offlinePut(vaultEntry(userId), { iv, data, savedAt: Date.now() });
  } catch { /* navegador sin WebCrypto o sin IndexedDB: se pedirá la contraseña como antes */ }
}

/** { email, password } guardados para esta persona, o null. */
export async function recallCredentials(userId) {
  if (!userId || !globalThis.crypto?.subtle) return null;
  try {
    const [key, entry] = await Promise.all([offlineGet(VAULT_KEY_ID), offlineGet(vaultEntry(userId))]);
    if (!key || !entry) return null;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: entry.iv }, key, entry.data);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch { return null; }
}

export function forgetCredentials(userId) {
  return userId ? offlineDelete(vaultEntry(userId)) : Promise.resolve();
}
