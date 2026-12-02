// Tiny IndexedDB wrapper. Everything stays on the device.
//  docs:  { id, name, createdAt, updatedAt, pageIds: [] }
//  pages: { id, docId, src: Blob, quad, rotation, filter, out: Blob, outW, outH, thumb: Blob, ver }

let dbp;
function open() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('scanner', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('docs', { keyPath: 'id' });
      r.result.createObjectStore('pages', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

async function run(store, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error);
  });
}

export const allDocs = () => run('docs', 'readonly', (s) => s.getAll());
export const getDoc = (id) => run('docs', 'readonly', (s) => s.get(id));
export const putDoc = (d) => run('docs', 'readwrite', (s) => s.put(d));
export const getPage = (id) => run('pages', 'readonly', (s) => s.get(id));
export const putPage = (p) => run('pages', 'readwrite', (s) => s.put(p));
export const deletePage = (id) => run('pages', 'readwrite', (s) => s.delete(id));

export async function deleteDoc(doc) {
  for (const id of doc.pageIds) await deletePage(id);
  await run('docs', 'readwrite', (s) => s.delete(doc.id));
}
