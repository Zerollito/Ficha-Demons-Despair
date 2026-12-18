import { SpellData } from '../data/spells';
import { auth } from '../lib/supabase';

const STORAGE_KEY = 'demons_despair_custom_spells';
const DELETED_KEY = 'demons_despair_deleted_spells';

const getTs = (sp: any): number => {
  const raw = sp?.updatedAt || sp?.updated_at || sp?.createdAt;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

export const getLocalCustomSpells = (): SpellData[] => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
};

export const setLocalCustomSpells = (spells: SpellData[]) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(spells));
  } catch (e) {
    console.error("Erro ao salvar magias personalizadas no cache:", e);
  }
};

const getLocalDeletedSpellIds = (): Set<string> => {
  try {
    const raw = localStorage.getItem(DELETED_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
};

const addDeletedSpellIds = (ids: string[]) => {
  try {
    const set = getLocalDeletedSpellIds();
    ids.forEach(id => id && set.add(id));
    localStorage.setItem(DELETED_KEY, JSON.stringify(Array.from(set)));
  } catch {}
};

export const saveSpellToLibrary = async (spell: SpellData, email?: string) => {
  try {
    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    const spellWithTs: any = {
      ...spell,
      updatedAt: (spell as any).updatedAt || new Date().toISOString()
    };

    const spells = getLocalCustomSpells();
    const idx = spells.findIndex(s => s.id === spellWithTs.id || (s.nome === spellWithTs.nome && s.escola === spellWithTs.escola));
    if (idx >= 0) {
      spells[idx] = spellWithTs;
    } else {
      spells.unshift(spellWithTs);
    }
    setLocalCustomSpells(spells);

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
    addDeletedSpellIds([spellId]);
    const spells = getLocalCustomSpells().filter(s => s.id !== spellId);
    setLocalCustomSpells(spells);

    const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
    if (cleanEmail) {
      const res = await fetch(`/api/library/spells/${encodeURIComponent(spellId)}?email=${encodeURIComponent(cleanEmail)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (Array.isArray(json?.deletedIds)) addDeletedSpellIds(json.deletedIds);
      }
    }
  } catch (err) {
    console.error("Erro ao excluir magia da biblioteca:", err);
  }
};

export const syncCustomSpellsLibrary = async (email: string, localSpells?: SpellData[]): Promise<{ spells: SpellData[]; deletedIds: string[] }> => {
  const cleanEmail = (email || auth.currentUser?.email || '').trim().toLowerCase();
  const currentLocal = localSpells ?? getLocalCustomSpells();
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
      if (deletedIds.length > 0) addDeletedSpellIds(deletedIds);
      const deletedSet = getLocalDeletedSpellIds();
      const serverSpells: SpellData[] = Array.isArray(json?.items)
        ? json.items.filter((sp: any) => sp && sp.id && !deletedSet.has(sp.id))
        : [];
      serverSpells.sort((a, b) => getTs(b) - getTs(a));
      setLocalCustomSpells(serverSpells);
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
    if (deletedIds.length > 0) addDeletedSpellIds(deletedIds);
    const deletedSet = getLocalDeletedSpellIds();
    const spells: SpellData[] = Array.isArray(json?.items)
      ? json.items.filter((sp: any) => sp && sp.id && !deletedSet.has(sp.id))
      : [];
    spells.sort((a, b) => getTs(b) - getTs(a));
    setLocalCustomSpells(spells);
    return spells;
  } catch {
    return null;
  }
};
