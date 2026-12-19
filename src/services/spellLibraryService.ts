import { SpellData } from '../data/spells';
import { auth } from '../lib/supabase';

const LEGACY_STORAGE_KEY = 'demons_despair_custom_spells';
const LEGACY_DELETED_KEY = 'demons_despair_deleted_spells';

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

const getTs = (sp: any): number => {
  const raw = sp?.updatedAt || sp?.updated_at || sp?.createdAt;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

export const getLocalCustomSpells = (email?: string): SpellData[] => {
  try {
    discardLegacyGlobalCache();
    const saved = localStorage.getItem(getStorageKey(email));
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
};

export const setLocalCustomSpells = (spells: SpellData[], email?: string) => {
  try {
    discardLegacyGlobalCache();
    localStorage.setItem(getStorageKey(email), JSON.stringify(spells));
  } catch (e) {
    console.error("Erro ao salvar magias personalizadas no cache:", e);
  }
};

const getLocalDeletedSpellIds = (email?: string): Set<string> => {
  try {
    const raw = localStorage.getItem(getDeletedKey(email));
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
};

const addDeletedSpellIds = (ids: string[], email?: string) => {
  try {
    const set = getLocalDeletedSpellIds(email);
    ids.forEach(id => id && set.add(id));
    localStorage.setItem(getDeletedKey(email), JSON.stringify(Array.from(set)));
  } catch {}
};

export const saveSpellToLibrary = async (spell: SpellData, email?: string) => {
  try {
    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    const spellWithTs: any = {
      ...spell,
      updatedAt: (spell as any).updatedAt || new Date().toISOString()
    };

    const spells = getLocalCustomSpells(cleanEmail);
    const idx = spells.findIndex(s => s.id === spellWithTs.id || (s.nome === spellWithTs.nome && s.escola === spellWithTs.escola));
    if (idx >= 0) {
      spells[idx] = spellWithTs;
    } else {
      spells.unshift(spellWithTs);
    }
    setLocalCustomSpells(spells, cleanEmail);

    if (cleanEmail) {
      await fetch('/api/library/spells', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, item: spellWithTs })
      }).catch(() => {});
    }

    return { success: true };
  } catch (err) {
    console.error("Erro ao salvar magia na biblioteca:", err);
    return { success: false, error: err };
  }
};

export const deleteSpellFromLibrary = async (spellId: string, email?: string) => {
  try {
    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    addDeletedSpellIds([spellId], cleanEmail);
    const spells = getLocalCustomSpells(cleanEmail).filter(s => s.id !== spellId);
    setLocalCustomSpells(spells, cleanEmail);

    if (cleanEmail) {
      const res = await fetch(`/api/library/spells/${encodeURIComponent(spellId)}?email=${encodeURIComponent(cleanEmail)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (Array.isArray(json?.deletedIds)) addDeletedSpellIds(json.deletedIds, cleanEmail);
      }
    }
  } catch (err) {
    console.error("Erro ao excluir magia da biblioteca:", err);
  }
};

export const syncCustomSpellsLibrary = async (email: string, localSpells?: SpellData[]): Promise<{ spells: SpellData[]; deletedIds: string[] }> => {
  const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
  const currentLocal = localSpells ?? getLocalCustomSpells(cleanEmail);
  if (!cleanEmail) {
    return { spells: currentLocal, deletedIds: [] };
  }

  try {
    const res = await fetch('/api/library/spells/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, items: currentLocal })
    });
    if (res.ok) {
      const json = await res.json();
      const deletedIds: string[] = Array.isArray(json?.deletedIds) ? json.deletedIds : [];
      if (deletedIds.length > 0) addDeletedSpellIds(deletedIds, cleanEmail);
      const deletedSet = getLocalDeletedSpellIds(cleanEmail);
      const serverSpells: SpellData[] = Array.isArray(json?.items)
        ? json.items.filter((sp: any) => sp && sp.id && !deletedSet.has(sp.id))
        : [];
      serverSpells.sort((a, b) => getTs(b) - getTs(a));
      setLocalCustomSpells(serverSpells, cleanEmail);
      return { spells: serverSpells, deletedIds };
    }
  } catch {}
  return { spells: currentLocal, deletedIds: [] };
};

export const fetchCustomSpellsLibrary = async (email: string): Promise<SpellData[] | null> => {
  const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  try {
    const res = await fetch(`/api/library/spells?email=${encodeURIComponent(cleanEmail)}`);
    if (!res.ok) return null;
    const json = await res.json();
    const deletedIds: string[] = Array.isArray(json?.deletedIds) ? json.deletedIds : [];
    if (deletedIds.length > 0) addDeletedSpellIds(deletedIds, cleanEmail);
    const deletedSet = getLocalDeletedSpellIds(cleanEmail);
    const spells: SpellData[] = Array.isArray(json?.items)
      ? json.items.filter((sp: any) => sp && sp.id && !deletedSet.has(sp.id))
      : [];
    spells.sort((a, b) => getTs(b) - getTs(a));
    setLocalCustomSpells(spells, cleanEmail);
    return spells;
  } catch {
    return null;
  }
};
