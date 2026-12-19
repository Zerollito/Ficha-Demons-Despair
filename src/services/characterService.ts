import { supabase, auth, db, isFirebaseQuotaExceeded, handleFirestoreError, collection, query, where, or, onSnapshot, isNetworkError, safeLocalStorageSetItem, safeLocalStorageGetItem, recordSuccessfulSupabaseOp, isSupabaseConnected } from '../lib/supabase';
import { Character } from '../types';

const CHARACTERS_TABLE = 'characters';

const deepClean = (obj: any): any => {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(deepClean);
  
  const proto = Object.getPrototypeOf(obj);
  if (proto !== null && proto !== Object.prototype) return obj;

  return Object.fromEntries(
    Object.entries(obj)
      .filter(([_, v]) => v !== undefined)
      .map(([k, v]) => [k, deepClean(v)])
  );
};

const getCharacterTimestamp = (c: any): number => {
  if (!c || typeof c !== 'object') return 0;
  const raw = c.updatedAt || c.updated_at || c.createdAt || c.created_at;
  if (!raw) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'object') {
    const secs = raw.seconds ?? raw._seconds;
    if (typeof secs === 'number' && Number.isFinite(secs)) {
      return secs * 1000;
    }
  }
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

const purgeCharactersFromLocalCaches = (ids: string[]) => {
  if (!ids || ids.length === 0) return;
  const idSet = new Set(ids);

  try {
    const rawState = safeLocalStorageGetItem('rpg_app_state') || (typeof localStorage !== 'undefined' ? localStorage.getItem('rpg_app_state') : null);
    if (rawState) {
      const parsed = JSON.parse(rawState);
      if (parsed && Array.isArray(parsed.characters)) {
        const filtered = parsed.characters.filter((c: any) => !idSet.has(c?.id));
        if (filtered.length !== parsed.characters.length) {
          parsed.characters = filtered;
          if (idSet.has(parsed.activeCharacterId)) {
            parsed.activeCharacterId = filtered.length > 0 ? filtered[0].id : '';
          }
          safeLocalStorageSetItem('rpg_app_state', JSON.stringify(parsed));
        }
      }
    }
  } catch (e) {}

  try {
    const raw = safeLocalStorageGetItem('supabase_table_characters');
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        const filtered = list.filter((c: any) => !idSet.has(c?.id) && !idSet.has(c?.data?.id));
        if (filtered.length !== list.length) {
          safeLocalStorageSetItem('supabase_table_characters', JSON.stringify(filtered));
        }
      }
    }
  } catch (e) {}

  try {
    const raw = safeLocalStorageGetItem('rpg_chars_history_backup');
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        const filtered = list.filter((c: any) => !idSet.has(c?.id) && !idSet.has(c?.data?.id));
        if (filtered.length !== list.length) {
          safeLocalStorageSetItem('rpg_chars_history_backup', JSON.stringify(filtered));
        }
      }
    }
  } catch (e) {}

  try {
    const raw = safeLocalStorageGetItem('rpg_system_x_chars');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.characters)) {
        const filtered = parsed.characters.filter((c: any) => !idSet.has(c?.id));
        if (filtered.length !== parsed.characters.length) {
          parsed.characters = filtered;
          safeLocalStorageSetItem('rpg_system_x_chars', JSON.stringify(parsed));
        }
      }
    }
  } catch (e) {}

  if (typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('campaign_characters_') || key.startsWith('vtt_tokens_') || key.startsWith('rpg_chars_account_'))) {
          const stored = safeLocalStorageGetItem(key) || localStorage.getItem(key);
          if (stored) {
            try {
              const parsed = JSON.parse(stored);
              if (Array.isArray(parsed)) {
                const filtered = parsed.filter((c: any) => !idSet.has(c?.id) && !idSet.has(c?.characterId));
                if (filtered.length !== parsed.length) {
                  safeLocalStorageSetItem(key, JSON.stringify(filtered));
                  localStorage.setItem(key, JSON.stringify(filtered));
                }
              }
            } catch (err) {}
          }
        }
      }
    } catch (e) {}
  }
};

export const applyServerDeletedBlacklist = (deletedIds: string[]) => {
  if (!Array.isArray(deletedIds) || deletedIds.length === 0) return;
  let addedAny = false;
  try {
    const existingSet = getDeletedCharactersBlacklist();
    for (const id of deletedIds) {
      if (id && !existingSet.has(id)) {
        existingSet.add(id);
        addedAny = true;
      }
    }
    if (addedAny) {
      const jsonStr = JSON.stringify(Array.from(existingSet));
      safeLocalStorageSetItem('deleted_characters_blacklist', jsonStr);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('deleted_characters_blacklist', jsonStr);
        localStorage.setItem('demons_despair_deleted_chars', jsonStr);
      }
      purgeCharactersFromLocalCaches(deletedIds);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('characters_server_deleted', { detail: { deletedIds } }));
      }
    }
  } catch (e) {}
};

export const saveCharacterToSupabase = async (character: Character, options?: { allowRestore?: boolean }) => {
  // Always update campaign cache locally first so updates are propagated instantly in VTT/Campaign
  if (character.campaignId) {
    try {
      const { getLocalCampaignCharacters, saveLocalCampaignCharacters, notifyCampaignCharListeners } = await import('./campaignService');
      const locals = getLocalCampaignCharacters(character.campaignId);
      const updatedLocals = locals.map(c => c.id === character.id ? { ...c, ...character } : c);
      if (!locals.some(c => c.id === character.id)) {
        updatedLocals.push(character);
      }
      saveLocalCampaignCharacters(character.campaignId, updatedLocals);
      notifyCampaignCharListeners(character.campaignId, updatedLocals);

      fetch(`/api/campaigns/${encodeURIComponent(character.campaignId)}/characters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ character })
      }).catch(() => {});
    } catch (e) {
      console.error("Error updating campaign character local cache:", e);
    }
  }

  const explicitCharEmail = (character.userEmail || (character as any).user_email || "").trim().toLowerCase();
  const userEmail = explicitCharEmail || (!character.campaignId ? (auth.currentUser?.email || "").trim().toLowerCase() : "");
  if (!userEmail) {
    console.warn(`⚠️ [Supabase] Ficha ${character.nome || character.id} sem email de proprietário definido (campanha: ${character.campaignId || "nenhuma"}). Salvamento ignorado para não sobrescrever dono.`);
    return;
  }

  console.log(`💾 [Supabase] Salvando ficha para ${userEmail}: ${character.nome} (${character.id})`);

  let serverSavedOk = false;
  try {
    const cleanCharacter = deepClean(character);
    const nowIso = cleanCharacter.updatedAt || cleanCharacter.updated_at || new Date().toISOString();
    cleanCharacter.userEmail = userEmail;
    cleanCharacter.updatedAt = nowIso;
    cleanCharacter.updated_at = nowIso;

    // Await Express server store sync (source of truth for cross-device PC <-> Mobile)
    try {
      const apiRes = await fetch('/api/characters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          character: cleanCharacter,
          allowRestore: Boolean(options?.allowRestore)
        })
      });
      if (apiRes.ok) {
        const apiJson = await apiRes.json().catch(() => null);
        serverSavedOk = true;
        if (apiJson?.deletedIds && Array.isArray(apiJson.deletedIds)) {
          applyServerDeletedBlacklist(apiJson.deletedIds);
          if (!options?.allowRestore && apiJson.deletedIds.includes(character.id)) {
            console.log(`🛑 [Character API] Ficha ${character.nome} ignorada por constar como excluída no servidor.`);
            return;
          }
        }
      }
    } catch (err) {
      console.warn("⚠️ [Character API] Server save warning:", err);
    }

    const { error } = await supabase
      .from(CHARACTERS_TABLE)
      .upsert({
        id: character.id,
        user_id: userEmail,
        user_email: userEmail,
        campaign_id: character.campaignId || null,
        data: cleanCharacter,
        updated_at: nowIso
      });

    if (error) {
      if (serverSavedOk && isNetworkError(error)) {
        console.warn(`⚠️ [Supabase] Salvo no servidor em nuvem; Supabase local inacessível para ${character.nome}.`);
        return;
      }
      if (isNetworkError(error)) {
        console.warn(`⚠️ [Supabase] Problema de conexão ao salvar ${character.nome} (salvo localmente):`, error.message || error);
      } else {
        console.error(`❌ [Supabase] Erro ao salvar ${character.nome}:`, error);
      }
      throw error;
    }
    console.log(`✅ [Supabase] Ficha ${character.nome} CONFIRMADA pelo servidor.`);
    recordSuccessfulSupabaseOp();
  } catch (error: any) {
    if (serverSavedOk && isNetworkError(error)) {
      console.warn(`⚠️ [Supabase] Salvo no servidor em nuvem; Supabase local offline para ${character.nome}.`);
      return;
    }
    if (isNetworkError(error)) {
      console.warn(`⚠️ [Supabase] Problema de rede ao salvar ${character.nome} (mantendo em modo offline):`, error.message || error);
    } else {
      console.error(`❌ [Supabase] Exception ao salvar ${character.nome}:`, error);
    }
    throw error;
  }
};

export const saveCharacter = saveCharacterToSupabase;
export const saveCharacterToFirestore = saveCharacterToSupabase;

export const getDeletedCharactersBlacklist = (): Set<string> => {
  try {
    const raw = typeof localStorage !== 'undefined' ? (localStorage.getItem('deleted_characters_blacklist') || localStorage.getItem('demons_despair_deleted_chars')) : null;
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch (e) {
    return new Set();
  }
};

export const addCharacterToDeletedBlacklist = (characterId: string) => {
  try {
    if (!characterId) return;
    const raw = safeLocalStorageGetItem('deleted_characters_blacklist') || (typeof localStorage !== 'undefined' ? localStorage.getItem('deleted_characters_blacklist') : null);
    const list: string[] = raw ? JSON.parse(raw) : [];
    if (!list.includes(characterId)) {
      list.push(characterId);
      const jsonStr = JSON.stringify(list);
      safeLocalStorageSetItem('deleted_characters_blacklist', jsonStr);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('deleted_characters_blacklist', jsonStr);
        localStorage.setItem('demons_despair_deleted_chars', jsonStr);
      }
    }
  } catch (e) {}
};

export const removeCharacterFromDeletedBlacklist = (characterId: string) => {
  try {
    if (!characterId) return;
    const set = getDeletedCharactersBlacklist();
    if (set.has(characterId)) {
      set.delete(characterId);
      const jsonStr = JSON.stringify(Array.from(set));
      safeLocalStorageSetItem('deleted_characters_blacklist', jsonStr);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('deleted_characters_blacklist', jsonStr);
        localStorage.setItem('demons_despair_deleted_chars', jsonStr);
      }
    }
  } catch (e) {}
};

export const deleteCharacterFromSupabase = async (characterId: string) => {
  if (!characterId) return;

  // 1. Mark in persistent blacklist so it is never rescued or resurrected by offline caches
  addCharacterToDeletedBlacklist(characterId);

  // 2. Purge from main app state & caches immediately
  purgeCharactersFromLocalCaches([characterId]);

  // 3. Dispatch local event to remove immediately from all views
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('supabase_local_change_characters'));
    window.dispatchEvent(new CustomEvent('supabase_local_change_characters'));
  }

  // 4. Delete from persistent Express characters store (creates tombstone for PC <-> Mobile sync)
  try {
    const delRes = await fetch(`/api/characters/${encodeURIComponent(characterId)}`, {
      method: 'DELETE'
    });
    if (delRes.ok) {
      const delJson = await delRes.json().catch(() => null);
      if (delJson?.deletedIds && Array.isArray(delJson.deletedIds)) {
        applyServerDeletedBlacklist(delJson.deletedIds);
      }
    }
  } catch (e) {}

  // 5. Also delete from local/remote Supabase table
  try {
    const { error } = await supabase
      .from(CHARACTERS_TABLE)
      .delete()
      .eq('id', characterId);

    if (error) {
      console.warn("[Supabase deleteCharacter] Info:", error.message || error);
    } else {
      console.log(`🗑️ [Supabase] Ficha ${characterId} excluída com sucesso do banco local e remoto.`);
    }
  } catch (error) {
    console.warn("[Supabase deleteCharacter] Exception:", error);
  }
};

export const deleteCharacter = deleteCharacterFromSupabase;
export const deleteCharacterFromFirestore = deleteCharacterFromSupabase;

export const subscribeToUserCharacters = (
  userIdOrEmail: string,
  userEmail: string,
  onUpdate: (characters: Character[], metadata: { hasPendingWrites: boolean, fromCache: boolean }) => void
) => {
  const cleanEmail = (userEmail || userIdOrEmail || auth.currentUser?.email || "").trim().toLowerCase();
  if (!cleanEmail) {
    onUpdate([], { hasPendingWrites: false, fromCache: false });
    return () => {};
  }

  if (isFirebaseQuotaExceeded()) {
    console.warn("⚠️ [Character] Firestore quota exceeded. Skipping snapshot listener.");
    return () => {};
  }

  let active = true;
  let lastServerSerialized = '';
  let lastPushedSupabaseSig = '';
  let snapshotChars: Character[] = [];
  let serverChars: Character[] = [];
  let hasLoadedServer = false;
  let lastSnapshotFromCache = true;
  let lastSnapshotPendingWrites = false;

  const emitUnified = (fromCacheOverride?: boolean, pendingWritesOverride?: boolean) => {
    if (!active) return;
    const blacklist = getDeletedCharactersBlacklist();
    const mergedMap = new Map<string, Character>();

    const upsertByTimestamp = (candidate: Character) => {
      if (!candidate || !candidate.id || blacklist.has(candidate.id)) return;
      const existing = mergedMap.get(candidate.id);
      if (!existing) {
        mergedMap.set(candidate.id, candidate);
        return;
      }
      const existingTs = getCharacterTimestamp(existing);
      const candidateTs = getCharacterTimestamp(candidate);
      if (candidateTs > existingTs) {
        mergedMap.set(candidate.id, { ...existing, ...candidate });
      }
    };

    serverChars.forEach(upsertByTimestamp);
    snapshotChars.forEach(upsertByTimestamp);

    const unified = Array.from(mergedMap.values());
    // Avoid overwriting valid server characters with an empty initial cache snapshot
    if (unified.length === 0 && hasLoadedServer && serverChars.length > 0) {
      return;
    }

    const effectiveFromCache = hasLoadedServer
      ? false
      : (fromCacheOverride !== undefined ? fromCacheOverride : lastSnapshotFromCache);
    const effectivePending = pendingWritesOverride !== undefined ? pendingWritesOverride : lastSnapshotPendingWrites;

    onUpdate(unified, { hasPendingWrites: effectivePending, fromCache: effectiveFromCache });
  };

  const q = query(
    collection(db, CHARACTERS_TABLE),
    where('user_email', '==', cleanEmail)
  );

  const unsubscribe = onSnapshot(q, (snapshot) => {
    if (!active) return;
    try {
      const characters: Character[] = [];
      const blacklist = getDeletedCharactersBlacklist();
      
      snapshot.forEach((doc) => {
        const docData = doc.data();
        if (!docData) return;
        
        const { data: _rawData, ...docRest } = docData;
        let nestedData: any = _rawData;
        if (typeof nestedData === 'string') {
          try { nestedData = JSON.parse(nestedData); } catch (e) { nestedData = null; }
        }
        const layers: Record<string, any>[] = [docRest];
        let curNested: any = nestedData && typeof nestedData === 'object' && !Array.isArray(nestedData) ? nestedData : null;
        let depth = 0;
        while (curNested && typeof curNested === 'object' && !Array.isArray(curNested) && depth < 12) {
          const { data: nextNested, ...rest } = curNested;
          layers.push(rest);
          if (typeof nextNested === 'string') {
            try {
              const parsed = JSON.parse(nextNested);
              curNested = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
            } catch { curNested = null; }
          } else if (nextNested && typeof nextNested === 'object' && !Array.isArray(nextNested)) {
            curNested = nextNested;
          } else {
            curNested = null;
          }
          depth++;
        }
        const flatChar: Record<string, any> = {};
        for (let i = layers.length - 1; i >= 0; i--) {
          Object.assign(flatChar, layers[i]);
        }

        const mergedTs = flatChar.updatedAt || docData.updated_at || flatChar.updated_at;
        const char = {
          ...flatChar,
          ...(mergedTs ? { updatedAt: mergedTs, updated_at: mergedTs } : {})
        } as Character;
        const docEmail = (docData.user_email || char.userEmail || "").trim().toLowerCase();
        // Estrito: nunca atribuir fichas de outro jogador ao email logado
        if (docEmail && docEmail !== cleanEmail) return;
        char.userEmail = docEmail || cleanEmail;

        if (char.id && !blacklist.has(char.id) && (char.nome !== undefined || (char as any).atributos !== undefined)) {
          characters.push(char);
        }
      });

      const isFromCache = (snapshot as any)?.metadata?.fromCache !== undefined 
        ? Boolean((snapshot as any).metadata.fromCache) 
        : !isSupabaseConnected;
      const hasPendingWrites = Boolean((snapshot as any)?.metadata?.hasPendingWrites);

      snapshotChars = characters;
      lastSnapshotFromCache = isFromCache;
      lastSnapshotPendingWrites = hasPendingWrites;

      // If snapshot came from real PC Supabase (fromCache === false) and contains chars newer or missing from Express,
      // push them up to Express /api/characters/sync so Mobile gets them immediately!
      if (!isFromCache && hasLoadedServer && characters.length > 0) {
        const toPush = characters.filter(sc => {
          if (blacklist.has(sc.id)) return false;
          if ((sc.userEmail || '').trim().toLowerCase() !== cleanEmail) return false;
          if (sc.nome === "Novo Personagem" && (!sc.armas || sc.armas.length === 0)) return false;
          const srv = serverChars.find(s => s.id === sc.id);
          if (!srv) return true;
          return getCharacterTimestamp(sc) > getCharacterTimestamp(srv);
        });
        if (toPush.length > 0) {
          const sig = toPush.map(c => `${c.id}:${getCharacterTimestamp(c)}`).join('|');
          if (sig !== lastPushedSupabaseSig) {
            lastPushedSupabaseSig = sig;
            fetch('/api/characters/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email: cleanEmail, characters: toPush })
            }).then(r => r.ok ? r.json() : null).then(json => {
              if (json?.deletedIds) applyServerDeletedBlacklist(json.deletedIds);
              if (Array.isArray(json?.characters)) {
                serverChars = json.characters.filter((c: any) => c && c.id && !getDeletedCharactersBlacklist().has(c.id));
              }
            }).catch(() => {});
          }
        }
      }

      if (characters.length === 0 && lastServerSerialized && lastServerSerialized !== '[]') {
        return;
      }

      emitUnified(isFromCache, hasPendingWrites);
    } catch (e) {
      console.error("[subscribeToUserCharacters onSnapshot] Error:", e);
    }
  }, (error) => {
    console.error("[subscribeToUserCharacters onSnapshot] Listener error:", error);
    try {
      handleFirestoreError(error, 'get', CHARACTERS_TABLE);
    } catch (err) {}
  });

  // Direct Express server store polling (guarantees cross-device sync even without external Supabase)
  const fetchFromServer = async (forceEmit = false) => {
    if (!active) return;
    try {
      const res = await fetch(`/api/characters?email=${encodeURIComponent(cleanEmail)}`);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.deletedIds)) {
          applyServerDeletedBlacklist(json.deletedIds);
        }
        if (json.characters && Array.isArray(json.characters)) {
          const blacklist = getDeletedCharactersBlacklist();
          const valid = json.characters.filter((c: any) => c && c.id && !blacklist.has(c.id));
          const serialized = JSON.stringify(valid);
          const changed = serialized !== lastServerSerialized;
          serverChars = valid;
          hasLoadedServer = true;
          if (changed || forceEmit) {
            lastServerSerialized = serialized;
            console.log(`📡 [subscribeToUserCharacters API] ${valid.length} fichas recebidas do servidor para ${cleanEmail}`);
            emitUnified(false, false);
          }
        }
      }
    } catch (e) {}
  };

  fetchFromServer(true);
  const serverPollInterval = setInterval(() => fetchFromServer(false), 3000);
  const onForcePoll = () => fetchFromServer(true);
  if (typeof window !== 'undefined') {
    window.addEventListener('characters_force_poll', onForcePoll);
  }

  return () => {
    active = false;
    clearInterval(serverPollInterval);
    if (typeof window !== 'undefined') {
      window.removeEventListener('characters_force_poll', onForcePoll);
    }
    unsubscribe();
  };
};

export const isFirearmItem = (item: any): boolean => {
  if (!item) return false;
  const cat = (item.categoria || "").toLowerCase().trim();
  const type = (item.tipo || "").toLowerCase().trim();
  const name = (item.nome || item.name || "").toLowerCase();
  if (
    type === 'munição' ||
    type === 'municao' ||
    type === 'armadura' ||
    type === 'acessório' ||
    type === 'acessorio' ||
    cat === 'munição' ||
    cat === 'municao'
  ) {
    return false;
  }
  return cat === 'arma de fogo' || 
         type === 'arma de fogo' || 
         name.includes('pistola') || 
         name.includes('revol') || 
         name.includes('rifle') || 
         name.includes('fuzil') || 
         name.includes('escopeta') || 
         name.includes('espingarda') || 
         name.includes('trabuco');
};

export const isBowItem = (item: any): boolean => {
  if (!item) return false;
  const cat = (item.categoria || "").toLowerCase();
  const type = (item.tipo || "").toLowerCase();
  const name = (item.nome || item.name || "").toLowerCase();
  return cat === 'arco' || cat === 'besta' || type === 'arco' || type === 'besta' || name.includes('arco') || name.includes('besta');
};

export const getMaxCapacity = (weapon: any): number => {
  if (!weapon) return 6;
  const isBow = isBowItem(weapon);
  const total = weapon.municaoTotal !== undefined && weapon.municaoTotal !== null && weapon.municaoTotal !== 0 ? Number(weapon.municaoTotal) : null;
  const pente = weapon.capacidadePente !== undefined && weapon.capacidadePente !== null && weapon.capacidadePente !== 0 ? Number(weapon.capacidadePente) : null;
  
  if (total !== null && !isNaN(total)) return total;
  if (pente !== null && !isNaN(pente)) return pente;
  return isBow ? 20 : 6;
};

export const handleReload = async (
  char: Character,
  weaponId: string,
  ammoId: string,
  updateCharacterState: (charId: string, updates: any) => Promise<void>,
  addCombatLog: (campaignId: string, log: any) => Promise<void>,
  campaignId: string
) => {
  let weapon = char.armas.find(w => w.id === weaponId);
  const inventoryItems = char.compartimentos?.flatMap(c => c.itens || []) || [];
  if (!weapon) {
    weapon = inventoryItems.find(i => i.id === weaponId) as any;
  }
  if (!weapon) return;

  const isBow = isBowItem(weapon);
  let ammo = inventoryItems.find(i => i.id === ammoId);
  if (!ammo || (ammo.quantidade || 0) <= 0) {
    ammo = inventoryItems.find(i => {
      const lowerTipo = (i.tipo || "").toLowerCase();
      const lowerNome = (i.nome || "").toLowerCase();
      const isAmmoType = lowerTipo === 'munição' || lowerTipo === 'municao';
      if (!isAmmoType) return false;
      if (isBow) {
        if (lowerNome.includes('bala') || lowerNome.includes('cartucho')) return false;
      } else {
        if (lowerNome.includes('flecha') || lowerNome.includes('virote')) return false;
      }
      return (i.quantidade || 0) > 0;
    });
  }
  if (!ammo || (ammo.quantidade || 0) <= 0) {
    await addCombatLog(campaignId, { msg: isBow ? "Você não possui flechas!" : "Você não possui munição!", type: 'error' });
    return;
  }
  const actualAmmoId = ammo.id;

  let currentMagazine = Array.isArray((weapon as any).magazineAmmo) ? [...(weapon as any).magazineAmmo] : [];
  if (typeof weapon.municaoCarregada === 'number' && weapon.municaoCarregada < currentMagazine.length) {
    currentMagazine = currentMagazine.slice(0, weapon.municaoCarregada);
  }
  const legacyLoaded = typeof weapon.municaoCarregada === 'number' && weapon.municaoCarregada > 0 ? weapon.municaoCarregada : 0;
  const effectiveLoaded = Math.max(currentMagazine.length, legacyLoaded);
  const maxCapacity = getMaxCapacity(weapon);
  
  if (effectiveLoaded >= maxCapacity) {
    await addCombatLog(campaignId, { msg: isBow ? "A aljava/arco já está com capacidade máxima!" : "O pente já está cheio!", type: 'error' });
    return;
  }

  const amountToLoad = 1;
  const charUpdates: any = {};
  const { generateId } = await import('../lib/random');
  const ammoToAdd = Array.from({ length: amountToLoad }, () => ({ ...ammo as any, id: generateId(), quantidade: 1 }));
  const newMagazine = [...currentMagazine, ...ammoToAdd];

  const updatedWeaponProps = {
    ...weapon,
    municaoCarregada: effectiveLoaded + amountToLoad,
    magazineAmmo: newMagazine,
    bulletId: !isBow ? actualAmmoId : undefined,
    arrowId: isBow ? actualAmmoId : undefined,
    corte: Number(ammo.corte) || 0,
    perfuracao: Number(ammo.perfuracao) || 0,
    impacto: Number(ammo.impacto) || 0,
    resistencia: Number(ammo.resistencia) || 0
  };

  charUpdates.armas = char.armas.map(w => w.id === weaponId ? updatedWeaponProps : w);
  charUpdates.compartimentos = char.compartimentos.map(comp => ({
    ...comp,
    itens: comp.itens.map(it => {
      if (it.id === actualAmmoId) {
        return { ...it, quantidade: Math.max(0, (it.quantidade || 0) - amountToLoad) };
      }
      if (it.id === weaponId) {
        return updatedWeaponProps;
      }
      return it;
    })
  }));

  await updateCharacterState(char.id, charUpdates);
  await addCombatLog(campaignId, { msg: `${char.nome} recarregou 1 ${isBow ? 'flecha' : 'munição'} (${ammo.nome}) em ${weapon.nome}.`, type: 'info' });
};

export const handleReloadAll = async (
  char: Character,
  weaponId: string,
  ammoId: string,
  updateCharacterState: (charId: string, updates: any) => Promise<void>,
  addCombatLog: (campaignId: string, log: any) => Promise<void>,
  campaignId: string
) => {
  let weapon = char.armas.find(w => w.id === weaponId);
  const inventoryItems = char.compartimentos?.flatMap(c => c.itens || []) || [];
  if (!weapon) {
    weapon = inventoryItems.find(i => i.id === weaponId) as any;
  }
  if (!weapon) return;

  const isBow = isBowItem(weapon);
  let ammo = inventoryItems.find(i => i.id === ammoId);
  if (!ammo || (ammo.quantidade || 0) <= 0) {
    ammo = inventoryItems.find(i => {
      const lowerTipo = (i.tipo || "").toLowerCase();
      const lowerNome = (i.nome || "").toLowerCase();
      const isAmmoType = lowerTipo === 'munição' || lowerTipo === 'municao';
      if (!isAmmoType) return false;
      if (isBow) {
        if (lowerNome.includes('bala') || lowerNome.includes('cartucho')) return false;
      } else {
        if (lowerNome.includes('flecha') || lowerNome.includes('virote')) return false;
      }
      return (i.quantidade || 0) > 0;
    });
  }
  if (!ammo || (ammo.quantidade || 0) <= 0) {
    await addCombatLog(campaignId, { msg: isBow ? "Você não possui flechas!" : "Você não possui munição!", type: 'error' });
    return;
  }
  const actualAmmoId = ammo.id;

  let currentMagazine = Array.isArray((weapon as any).magazineAmmo) ? [...(weapon as any).magazineAmmo] : [];
  if (typeof weapon.municaoCarregada === 'number' && weapon.municaoCarregada < currentMagazine.length) {
    currentMagazine = currentMagazine.slice(0, weapon.municaoCarregada);
  }
  const legacyLoaded = typeof weapon.municaoCarregada === 'number' && weapon.municaoCarregada > 0 ? weapon.municaoCarregada : 0;
  const effectiveLoaded = Math.max(currentMagazine.length, legacyLoaded);
  const maxCapacity = getMaxCapacity(weapon);
  
  if (effectiveLoaded >= maxCapacity) {
    await addCombatLog(campaignId, { msg: isBow ? "A aljava/arco já está com capacidade máxima!" : "O pente já está cheio!", type: 'error' });
    return;
  }

  const needed = maxCapacity - effectiveLoaded;
  const amountToLoad = Math.min(ammo.quantidade || 0, needed);
  
  const charUpdates: any = {};
  const { generateId } = await import('../lib/random');
  const ammoToAdd = Array.from({ length: amountToLoad }, () => ({ ...ammo as any, id: generateId(), quantidade: 1 }));
  const newMagazine = [...currentMagazine, ...ammoToAdd];

  const updatedWeaponProps = {
    ...weapon,
    municaoCarregada: effectiveLoaded + amountToLoad,
    magazineAmmo: newMagazine,
    bulletId: !isBow ? actualAmmoId : undefined,
    arrowId: isBow ? actualAmmoId : undefined,
    corte: Number(ammo.corte) || 0,
    perfuracao: Number(ammo.perfuracao) || 0,
    impacto: Number(ammo.impacto) || 0,
    resistencia: Number(ammo.resistencia) || 0
  };

  charUpdates.armas = char.armas.map(w => w.id === weaponId ? updatedWeaponProps : w);
  charUpdates.compartimentos = char.compartimentos.map(comp => ({
    ...comp,
    itens: comp.itens.map(it => {
      if (it.id === actualAmmoId) {
        return { ...it, quantidade: Math.max(0, (it.quantidade || 0) - amountToLoad) };
      }
      if (it.id === weaponId) {
        return updatedWeaponProps;
      }
      return it;
    })
  }));

  await updateCharacterState(char.id, charUpdates);
  await addCombatLog(campaignId, { msg: `${char.nome} recarregou ${amountToLoad} ${isBow ? 'flechas' : 'munições'} (${ammo.nome}) em ${weapon.nome}.`, type: 'info' });
};

export const handleMaintenance = async (
  char: Character,
  weaponId: string,
  updateCharacterState: (charId: string, updates: any) => Promise<void>,
  addCombatLog: (campaignId: string, log: any) => Promise<void>,
  campaignId: string
) => {
  let weapon = char.armas.find(w => w.id === weaponId);
  const inventoryItems = char.compartimentos?.flatMap(c => c.itens || []) || [];
  if (!weapon) {
    weapon = inventoryItems.find(i => i.id === weaponId) as any;
  }
  if (!weapon) return;

  const charUpdates: any = {};
  const maxDur = (weapon as any).durabilidadeMaxUtil || weapon.maxDurabilidade || 10;

  charUpdates.armas = char.armas.map(w => w.id === weaponId ? { ...w, durabilidade: maxDur } : w);
  charUpdates.compartimentos = char.compartimentos.map(comp => ({
    ...comp,
    itens: comp.itens.map((it: any) => it.id === weaponId ? { ...it, durabilidade: maxDur } : it)
  }));

  await updateCharacterState(char.id, charUpdates);
  await addCombatLog(campaignId, { msg: `${char.nome} realizou a manutenção de "${weapon.nome}". Durabilidade útil restaurada para ${maxDur}!`, type: 'success' });
};
