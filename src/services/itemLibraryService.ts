import { Item } from '../data/items';
import { auth } from '../lib/supabase';

const LEGACY_STORAGE_KEY = 'demons_despair_custom_items';
const LEGACY_DELETED_KEY = 'demons_despair_deleted_items';

const getScope = (email?: string) => {
  const clean = (email || auth.currentUser?.email || '').trim().toLowerCase();
  return clean || 'guest';
};

const getStorageKey = (email?: string) => `${LEGACY_STORAGE_KEY}_${getScope(email)}`;
const getDeletedKey = (email?: string) => `${LEGACY_DELETED_KEY}_${getScope(email)}`;

const discardLegacyGlobalCache = () => {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    localStorage.removeItem(LEGACY_DELETED_KEY);
  } catch {}
};

const getTs = (it: any): number => {
  const raw = it?.updatedAt || it?.updated_at || it?.createdAt;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

export const getLocalCustomItems = (email?: string): Item[] => {
  try {
    discardLegacyGlobalCache();
    const saved = localStorage.getItem(getStorageKey(email));
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
};

export const setLocalCustomItems = (items: Item[], email?: string) => {
  try {
    discardLegacyGlobalCache();
    localStorage.setItem(getStorageKey(email), JSON.stringify(items));
  } catch (e) {
    console.error("Erro ao salvar itens personalizados no cache:", e);
  }
};

const getLocalDeletedItemIds = (email?: string): Set<string> => {
  try {
    const raw = localStorage.getItem(getDeletedKey(email));
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
};

const addDeletedItemIds = (ids: string[], email?: string) => {
  try {
    const set = getLocalDeletedItemIds(email);
    ids.forEach(id => id && set.add(id));
    localStorage.setItem(getDeletedKey(email), JSON.stringify(Array.from(set)));
  } catch {}
};

export const saveItemToLibrary = async (item: Item, email?: string) => {
  try {
    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    const itemWithTs: any = {
      ...item,
      updatedAt: (item as any).updatedAt || new Date().toISOString()
    };

    const items = getLocalCustomItems(cleanEmail);
    const idx = items.findIndex(i => i.id === itemWithTs.id || (i.nome === itemWithTs.nome && i.descricao === itemWithTs.descricao));
    if (idx >= 0) {
      items[idx] = itemWithTs;
    } else {
      items.unshift(itemWithTs);
    }
    setLocalCustomItems(items, cleanEmail);

    if (cleanEmail) {
      await fetch('/api/library/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, item: itemWithTs })
      }).catch(() => {});
    }

    return { success: true };
  } catch (err) {
    console.error("Erro ao salvar item na biblioteca:", err);
    return { success: false, error: err };
  }
};

export const deleteItemFromLibrary = async (itemId: string, email?: string) => {
  try {
    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    addDeletedItemIds([itemId], cleanEmail);
    const items = getLocalCustomItems(cleanEmail).filter(i => i.id !== itemId);
    setLocalCustomItems(items, cleanEmail);

    if (cleanEmail) {
      const res = await fetch(`/api/library/items/${encodeURIComponent(itemId)}?email=${encodeURIComponent(cleanEmail)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (Array.isArray(json?.deletedIds)) addDeletedItemIds(json.deletedIds, cleanEmail);
      }
    }
  } catch (err) {
    console.error("Erro ao excluir item da biblioteca:", err);
  }
};

export const syncCustomItemsLibrary = async (email: string, localItems?: Item[]): Promise<{ items: Item[]; deletedIds: string[] }> => {
  const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
  const currentLocal = localItems ?? getLocalCustomItems(cleanEmail);
  if (!cleanEmail) {
    return { items: currentLocal, deletedIds: [] };
  }

  try {
    const res = await fetch('/api/library/items/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, items: currentLocal })
    });
    if (res.ok) {
      const json = await res.json();
      const deletedIds: string[] = Array.isArray(json?.deletedIds) ? json.deletedIds : [];
      if (deletedIds.length > 0) addDeletedItemIds(deletedIds, cleanEmail);
      const deletedSet = getLocalDeletedItemIds(cleanEmail);
      const serverItems: Item[] = Array.isArray(json?.items)
        ? json.items.filter((it: any) => it && it.id && !deletedSet.has(it.id))
        : [];
      serverItems.sort((a, b) => getTs(b) - getTs(a));
      setLocalCustomItems(serverItems, cleanEmail);
      return { items: serverItems, deletedIds };
    }
  } catch {}
  return { items: currentLocal, deletedIds: [] };
};

export const fetchCustomItemsLibrary = async (email: string): Promise<Item[] | null> => {
  const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  try {
    const res = await fetch(`/api/library/items?email=${encodeURIComponent(cleanEmail)}`);
    if (!res.ok) return null;
    const json = await res.json();
    const deletedIds: string[] = Array.isArray(json?.deletedIds) ? json.deletedIds : [];
    if (deletedIds.length > 0) addDeletedItemIds(deletedIds, cleanEmail);
    const deletedSet = getLocalDeletedItemIds(cleanEmail);
    const items: Item[] = Array.isArray(json?.items)
      ? json.items.filter((it: any) => it && it.id && !deletedSet.has(it.id))
      : [];
    items.sort((a, b) => getTs(b) - getTs(a));
    setLocalCustomItems(items, cleanEmail);
    return items;
  } catch {
    return null;
  }
};
