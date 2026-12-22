/**
 * A tiny keyed store on this device (IndexedDB, one connection per database).
 * Every value carries its own `id`.
 */
export interface DeviceStore<T extends { id: string }> {
  all(): Promise<T[]>;
  get(id: string): Promise<T | undefined>;
  put(value: T): Promise<void>;
  remove(id: string): Promise<void>;
}

export function deviceStore<T extends { id: string }>(database: string, name: string): DeviceStore<T> {
  let connection: Promise<IDBDatabase> | null = null;

  const open = () => {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(database, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
      };
      request.onsuccess = () => {
        request.result.onclose = () => { connection = null; };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
    return connection;
  };

  const run = async <R>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<R>, retry = true): Promise<R> => {
    try {
      const db = await open();
      return await new Promise<R>((resolve, reject) => {
        const transaction = db.transaction(name, mode);
        const request = work(transaction.objectStore(name));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
      });
    } catch (error) {
      // iOS drops the connection of an app that sat in the background.
      connection = null;
      if (retry) return run(mode, work, false);
      throw error;
    }
  };

  return {
    all: () => run('readonly', store => store.getAll() as IDBRequest<T[]>),
    get: id => run('readonly', store => store.get(id) as IDBRequest<T | undefined>),
    put: async value => { await run('readwrite', store => store.put(value)); },
    remove: async id => { await run('readwrite', store => store.delete(id)); },
  };
}
