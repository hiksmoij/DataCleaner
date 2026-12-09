const DATABASE = "datacleaner-free-use";
const STORE = "allowance";
const KEY = "used";

async function openStore() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(mode, operation) {
  const database = await openStore();
  try {
    return await new Promise((resolve, reject) => {
      const tx = database.transaction(STORE, mode);
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  } finally {
    database.close();
  }
}

export async function freeUseSpent() {
  return await transaction("readonly", (store) => store.get(KEY)) === true;
}

export async function claimFreeUse() {
  try {
    await transaction("readwrite", (store) => store.add(true, KEY));
    return true;
  } catch (error) {
    if (error?.name === "ConstraintError") return false;
    throw error;
  }
}
