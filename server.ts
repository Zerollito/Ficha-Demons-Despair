import express from "express";
import http from "http";
import https from "https";
import { URL } from "url";
import { createServer as createViteServer } from "vite";
import path from "path";
import dotenv from "dotenv";
import cors from "cors";
import fs from "fs";
import crypto from "crypto";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI } from "@google/genai";
import { MATERIALS } from "./src/data/materials";

dotenv.config();

// Dynamically query key on every call to support live-updates to environment secrets without server restart
function getGeminiClient(): GoogleGenAI {
  let apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey || apiKey === "undefined" || apiKey.trim() === "") {
    throw new Error("Chave GEMINI_API_KEY não configurada ou vazia. Por favor, adicione-a em Settings (⚙️ no canto superior direito do Google AI Studio > Secrets).");
  }
  
  // Sanitize key (strip quotes, trim spaces and newlines/carriage returns)
  let cleanKey = apiKey.trim();
  if (cleanKey.startsWith('"') && cleanKey.endsWith('"')) {
    cleanKey = cleanKey.slice(1, -1).trim();
  }
  if (cleanKey.startsWith("'") && cleanKey.endsWith("'")) {
    cleanKey = cleanKey.slice(1, -1).trim();
  }
  
  // Safe diagnostic log for model creators (no leaks on exact key values)
  console.log(`[Gemini Auth Check] Key Length: ${cleanKey.length}. Format valid: ${cleanKey.startsWith("AIzaSy") ? "YES (AIzaSy)" : "CHECK_PREFIX (" + cleanKey.substring(0, Math.min(6, cleanKey.length)) + ")"}`);

  return new GoogleGenAI({
    apiKey: cleanKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

// Helper to dynamically read rules and instructions from files
function getSystemRules(): string {
  try {
    const rulesPath = path.join(process.cwd(), "SYSTEM_RULES.md");
    if (fs.existsSync(rulesPath)) {
      return fs.readFileSync(rulesPath, "utf-8");
    }
  } catch (err) {
    console.error("Error reading SYSTEM_RULES.md:", err);
  }
  return "Nenhuma regra extra encontrada.";
}

// Helper to format materials list from src/data/materials.ts
function getFormattedMaterials(): string {
  try {
    return MATERIALS.map(mat => {
      const corte = `${mat.corte.fisico}${mat.corte.magico ? " (mágico: " + mat.corte.magico + ")" : ""}`;
      const perf = `${mat.perfuracao.fisico}${mat.perfuracao.magico ? " (mágico: " + mat.perfuracao.magico + ")" : ""}`;
      const imp = `${mat.impacto.fisico}${mat.impacto.magico ? " (mágico: " + mat.impacto.magico + ")" : ""}`;
      const res = `${mat.resistencia.fisico}${mat.resistencia.magico ? " (mágico: " + mat.resistencia.magico + ")" : ""}`;
      const ligaInfo = mat.liga ? `, Liga: "${mat.liga}"` : "";
      const efeitosInfo = mat.efeitos.length > 0 ? `, Efeitos: ${JSON.stringify(mat.efeitos)}` : "";
      const ignorarInfo = mat.ignorarNoGerador ? " [Ignorar no Gerador]" : "";
      return `- ${mat.nome} [Corte: ${corte}, Perfuração: ${perf}, Impacto: ${imp}, Resistência: ${res}, Durabilidade: ${mat.durabilidade}${ligaInfo}${efeitosInfo}]${ignorarInfo}`;
    }).join("\n");
  } catch (err) {
    console.error("Error formatting materials:", err);
    return "Erro ao carregar materiais.";
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors({ origin: true, credentials: true }));
  app.options('*', cors({ origin: true, credentials: true }));

  const observedSelfHosts = new Set<string>(['localhost:3000', '127.0.0.1:3000', '0.0.0.0:3000', 'demonsdespair.app.br', 'www.demonsdespair.app.br']);
  app.use((req, _res, next) => {
    const reqHost = (req.headers.host || '').trim().toLowerCase();
    const xHost = ((req.headers['x-forwarded-host'] as string) || '').trim().toLowerCase();
    if (reqHost) observedSelfHosts.add(reqHost);
    if (xHost) observedSelfHosts.add(xHost);
    next();
  });

  // Standard local Supabase JWT anon key
  const STANDARD_LOCAL_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNRebZhBc_4bXn6U";
  const SUPABASE_CONFIG_PATH = path.join(process.cwd(), "data", "supabase_config.json");

  interface SupabaseConfigData {
    targetUrl: string;
    anonKey: string;
    updatedAt?: string;
  }

  function getStoredSupabaseConfig(): SupabaseConfigData | null {
    try {
      if (fs.existsSync(SUPABASE_CONFIG_PATH)) {
        const raw = fs.readFileSync(SUPABASE_CONFIG_PATH, "utf-8");
        return JSON.parse(raw);
      }
    } catch (err) {
      console.error("Error reading supabase_config.json:", err);
    }
    return null;
  }

  function saveSupabaseConfig(config: SupabaseConfigData): void {
    try {
      const dir = path.dirname(SUPABASE_CONFIG_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(SUPABASE_CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
    } catch (err) {
      console.error("Error saving supabase_config.json:", err);
    }
  }

  // Cross-device user characters persistence store (PC <-> Mobile sync)
  const CHARACTERS_STORE_PATH = path.join(process.cwd(), "data", "characters_store.json");

  function getCharactersStore(): Record<string, any> {
    try {
      if (fs.existsSync(CHARACTERS_STORE_PATH)) {
        const raw = fs.readFileSync(CHARACTERS_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[CharactersStore] Read error:", e);
    }
    return {};
  }

  function saveCharactersStore(data: Record<string, any>) {
    try {
      const dir = path.dirname(CHARACTERS_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CHARACTERS_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[CharactersStore] Save error:", e);
    }
  }

  // Tombstone store for deleted characters so deletions propagate across devices and never resurrect
  const DELETED_CHARACTERS_STORE_PATH = path.join(process.cwd(), "data", "deleted_characters_store.json");

  function getDeletedCharactersStore(): Record<string, { id: string; deletedAt: string; email?: string }> {
    try {
      if (fs.existsSync(DELETED_CHARACTERS_STORE_PATH)) {
        const raw = fs.readFileSync(DELETED_CHARACTERS_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[DeletedCharactersStore] Read error:", e);
    }
    return {};
  }

  function saveDeletedCharactersStore(data: Record<string, { id: string; deletedAt: string; email?: string }>) {
    try {
      const dir = path.dirname(DELETED_CHARACTERS_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(DELETED_CHARACTERS_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[DeletedCharactersStore] Save error:", e);
    }
  }

  function getEntityTimestampMs(entity: any): number {
    if (!entity || typeof entity !== "object") return 0;
    const raw = entity.updatedAt || entity.updated_at || entity.createdAt || entity.created_at;
    if (!raw) return 0;
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
    if (typeof raw === "object") {
      const secs = raw.seconds ?? raw._seconds;
      if (typeof secs === "number" && Number.isFinite(secs)) {
        return secs * 1000;
      }
    }
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }

  // Cross-device libraries store (items, spells, materials, bestiary)
  const LIBRARIES_STORE_PATH = path.join(process.cwd(), "data", "libraries_store.json");
  const VALID_LIBRARY_TYPES = new Set(["items", "spells", "materials", "bestiary"]);

  interface LibraryUserBucket {
    entries: Record<string, any>;
    deletedIds: Record<string, string>;
  }

  function getLibrariesStore(): Record<string, Record<string, LibraryUserBucket>> {
    try {
      if (fs.existsSync(LIBRARIES_STORE_PATH)) {
        const raw = fs.readFileSync(LIBRARIES_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[LibrariesStore] Read error:", e);
    }
    return {};
  }

  function saveLibrariesStore(data: Record<string, Record<string, LibraryUserBucket>>) {
    try {
      const dir = path.dirname(LIBRARIES_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(LIBRARIES_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[LibrariesStore] Save error:", e);
    }
  }

  function getLibraryBucket(store: Record<string, Record<string, LibraryUserBucket>>, libType: string, emailKey: string): LibraryUserBucket {
    if (!store[libType]) store[libType] = {};
    if (!store[libType][emailKey]) {
      store[libType][emailKey] = { entries: {}, deletedIds: {} };
    } else {
      if (!store[libType][emailKey].entries) store[libType][emailKey].entries = {};
      if (!store[libType][emailKey].deletedIds) store[libType][emailKey].deletedIds = {};
    }
    return store[libType][emailKey];
  }

  // Cross-device user accounts persistence store (PC <-> Mobile auth sync)
  const USERS_STORE_PATH = path.join(process.cwd(), "data", "users_store.json");

  interface StoredUser {
    id: string;
    email: string;
    passwordHash: string;
    displayName?: string;
    createdAt: string;
    updatedAt?: string;
  }

  function getUsersStore(): Record<string, StoredUser> {
    try {
      if (fs.existsSync(USERS_STORE_PATH)) {
        const raw = fs.readFileSync(USERS_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[UsersStore] Read error:", e);
    }
    return {};
  }

  function saveUsersStore(data: Record<string, StoredUser>) {
    try {
      const dir = path.dirname(USERS_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(USERS_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[UsersStore] Save error:", e);
    }
  }

  function getDeterministicUuid(input: string): string {
    let hash = 0;
    const cleanInput = (input || "").trim().toLowerCase();
    for (let i = 0; i < cleanInput.length; i++) {
      const char = cleanInput.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0;
    }
    const seedRandom = (s: number) => {
      return () => {
        s = Math.sin(s) * 10000;
        return s - Math.floor(s);
      };
    };
    const rand = seedRandom(Math.abs(hash) || 987654321);
    const hex = (val: number) => Math.floor(val).toString(16).padStart(2, '0');
    const parts = [
      Array.from({ length: 4 }, () => hex(rand() * 256)).join(''),
      Array.from({ length: 2 }, () => hex(rand() * 256)).join(''),
      hex(64 + (rand() * 16)) + hex(rand() * 256),
      hex(128 + (rand() * 64)) + hex(rand() * 256),
      Array.from({ length: 6 }, () => hex(rand() * 256)).join('')
    ];
    return `${parts[0]}-${parts[1]}-${parts[2]}-${parts[3]}-${parts[4]}`;
  }

  function findUserIdForEmail(email: string): string {
    const cleanEmail = email.trim().toLowerCase();
    try {
      const charStore = getCharactersStore();
      for (const c of Object.values(charStore)) {
        const cEmail = (c.userEmail || c.user_email || '').trim().toLowerCase();
        if (cEmail === cleanEmail && c.userId) {
          return c.userId;
        }
      }
      const campStore = getCampaignsStore();
      for (const camp of Object.values(campStore)) {
        const mEmail = (camp.masterEmail || camp.master_email || '').trim().toLowerCase();
        if (mEmail === cleanEmail && camp.masterId) {
          return camp.masterId;
        }
      }
    } catch (e) {}
    return getDeterministicUuid(cleanEmail);
  }

  function hashPassword(password: string): string {
    const clean = (password || "").trim();
    return crypto.createHash("sha256").update(clean).digest("hex");
  }

  function verifyPassword(password: string, hashOrBase64: string): boolean {
    const clean = (password || "").trim();
    if (!clean || !hashOrBase64) return false;
    const sha = crypto.createHash("sha256").update(clean).digest("hex");
    if (sha === hashOrBase64) return true;
    try {
      if (Buffer.from(clean).toString('base64') === hashOrBase64) return true;
      if (Buffer.from(hashOrBase64, 'base64').toString('utf-8') === clean) return true;
    } catch (e) {}
    return false;
  }

  let verifiedWorkingSupabaseUrl: string | null = null;

  function isAppSelfOrigin(targetUrl: string, req?: express.Request): boolean {
    try {
      const u = new URL(targetUrl);
      const uHostLower = u.host.toLowerCase();
      if (observedSelfHosts.has(uHostLower)) {
        return true;
      }
      if (req) {
        const reqHost = (req.headers.host || '').toLowerCase();
        if (reqHost && uHostLower === reqHost) return true;
        const xHost = ((req.headers['x-forwarded-host'] as string) || '').toLowerCase();
        if (xHost && uHostLower === xHost) return true;
      }
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0') {
        if (String(u.port) === '3000' || !u.port) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function getActiveSupabaseTarget(): { url: string; anonKey: string; source: string; updatedAt?: string } {
    if (verifiedWorkingSupabaseUrl && !isAppSelfOrigin(verifiedWorkingSupabaseUrl)) {
      return {
        url: verifiedWorkingSupabaseUrl,
        anonKey: (process.env.VITE_SUPABASE_ANON_KEY || "").trim() || STANDARD_LOCAL_JWT,
        source: "verified_working_url"
      };
    }

    const stored = getStoredSupabaseConfig();
    if (stored && stored.targetUrl && stored.targetUrl.trim() && !isAppSelfOrigin(stored.targetUrl.trim())) {
      return {
        url: stored.targetUrl.trim(),
        anonKey: (stored.anonKey || "").trim() || (process.env.VITE_SUPABASE_ANON_KEY || "").trim() || STANDARD_LOCAL_JWT,
        source: "data/supabase_config.json",
        updatedAt: stored.updatedAt
      };
    }

    if (process.env.SUPABASE_INTERNAL_URL && process.env.SUPABASE_INTERNAL_URL.trim()) {
      const internalUrl = process.env.SUPABASE_INTERNAL_URL.trim();
      if (!isAppSelfOrigin(internalUrl)) {
        return {
          url: internalUrl,
          anonKey: (process.env.VITE_SUPABASE_ANON_KEY || "").trim() || STANDARD_LOCAL_JWT,
          source: "env:SUPABASE_INTERNAL_URL"
        };
      }
    }

    const envUrl = (process.env.VITE_SUPABASE_URL || "").trim();
    if (envUrl && envUrl !== "placeholder_url" && !isAppSelfOrigin(envUrl)) {
      const envKey = (process.env.VITE_SUPABASE_ANON_KEY || "").trim() || STANDARD_LOCAL_JWT;
      return {
        url: envUrl,
        anonKey: envKey,
        source: "env:VITE_SUPABASE_URL"
      };
    }

    return {
      url: "http://127.0.0.1:54321",
      anonKey: (process.env.VITE_SUPABASE_ANON_KEY || "").trim() || STANDARD_LOCAL_JWT,
      source: "default_localhost"
    };
  }

  const getTargetSupabase = () => getActiveSupabaseTarget().url;

  // Supabase reverse proxy using native Node.js HTTP/HTTPS: allows mobile clients via Cloudflare Tunnel,
  // LAN, or remote domains to transparently communicate with the host PC's local Supabase without CORS,
  // Mixed Content, or extra tunnel ports, with zero external dependencies.
  const createNativeSupabaseProxy = (pathPrefixStrip?: string) => {
    return (req: express.Request, res: express.Response) => {
      try {
        const activeTarget = getActiveSupabaseTarget();
        const parsedTarget = new URL(activeTarget.url);

        // Never proxy to self
        if (isAppSelfOrigin(activeTarget.url, req)) {
          return res.status(502).json({
            error: 'Alvo do Supabase inválido (não é possível apontar para a própria aplicação).',
            targetUrl: activeTarget.url,
            code: 'PGRST_SELF_TARGET_LOOP'
          });
        }

        const isHttps = parsedTarget.protocol === 'https:';
        const clientLib = isHttps ? https : http;

        let targetPath = req.originalUrl || req.url;
        if (pathPrefixStrip && targetPath.startsWith(pathPrefixStrip)) {
          targetPath = targetPath.slice(pathPrefixStrip.length) || '/';
        }

        const headers: Record<string, string | string[] | undefined> = {
          ...req.headers,
          host: parsedTarget.host,
        };

        // Remove hop-by-hop headers that break proxy pooling or cause hangs
        delete headers['connection'];
        delete headers['transfer-encoding'];
        if (req.method === 'GET' || req.method === 'HEAD') {
          delete headers['content-length'];
        }

        // Enforce active origin so Kong/GoTrue will not reject cross-origin mobile/tunnel requests
        headers['origin'] = activeTarget.url;

        // Repassa a anon key padrão caso o cliente não tenha enviado nenhuma chave
        const activeKey = activeTarget.anonKey || STANDARD_LOCAL_JWT;
        const clientApiKey = (headers['apikey'] as string) || '';
        if (!clientApiKey) {
          headers['apikey'] = activeKey;
        }
        const authHeader = (headers['authorization'] as string) || '';
        if (!authHeader) {
          headers['authorization'] = `Bearer ${headers['apikey'] || activeKey}`;
        }

        const triedHosts = new Set<string>();

        const sendProxyRequest = (hostname: string) => {
          triedHosts.add(hostname);

          const proxyReq = clientLib.request({
            hostname: hostname,
            port: parsedTarget.port || (isHttps ? 443 : 80),
            path: targetPath,
            method: req.method,
            headers: headers,
            timeout: 8000,
          }, (proxyRes) => {
            const contentType = proxyRes.headers['content-type'] || '';
            // Only verify URL if it returned valid JSON or expected Supabase response
            if (proxyRes.statusCode && proxyRes.statusCode < 400 && contentType.includes('json')) {
              verifiedWorkingSupabaseUrl = `${parsedTarget.protocol}//${hostname}:${parsedTarget.port || (isHttps ? 443 : 80)}`;
            }

            const proxyResHeaders = { ...proxyRes.headers };
            // Strip duplicated CORS headers to prevent browser rejection from multiple values
            delete proxyResHeaders['access-control-allow-origin'];
            delete proxyResHeaders['access-control-allow-credentials'];
            delete proxyResHeaders['access-control-allow-methods'];
            delete proxyResHeaders['access-control-allow-headers'];

            res.writeHead(proxyRes.statusCode || 200, proxyResHeaders);
            proxyRes.pipe(res);
          });

          proxyReq.on('error', (err: any) => {
            // Auto fallback between 127.0.0.1 and localhost if loopback refused, once each
            if (err.code === 'ECONNREFUSED') {
              const fallbackHost = hostname === '127.0.0.1' ? 'localhost' : (hostname === 'localhost' ? '127.0.0.1' : null);
              if (fallbackHost && !triedHosts.has(fallbackHost)) {
                sendProxyRequest(fallbackHost);
                return;
              }
            }

            if (!res.headersSent) {
              // Resilient internal store fallback when target Supabase port is not running
              if (targetPath.startsWith('/auth/v1/health')) {
                return res.status(503).json({ status: "offline", name: "GoTrue", version: "DemonsDespair-v1.15.16", error: "Local Supabase unavailable" });
              }

              if (targetPath.startsWith('/rest/v1/characters')) {
                const store = getCharactersStore();
                const allChars = Object.values(store);
                if (req.method === 'GET' || req.method === 'HEAD') {
                  const urlObj = new URL(targetPath, 'http://localhost');
                  const userEmailEq = urlObj.searchParams.get('user_email');
                  const idEq = urlObj.searchParams.get('id');
                  let filtered = allChars;
                  if (userEmailEq && userEmailEq.startsWith('eq.')) {
                    const targetEmail = userEmailEq.slice(3).trim().toLowerCase();
                    filtered = filtered.filter((c: any) => (c.userEmail || c.user_email || '').trim().toLowerCase() === targetEmail);
                  }
                  if (idEq && idEq.startsWith('eq.')) {
                    const targetId = idEq.slice(3).trim();
                    filtered = filtered.filter((c: any) => c.id === targetId);
                  }
                  return res.status(200).json(filtered);
                }
              }

              if (targetPath.startsWith('/rest/v1/campaigns')) {
                const campStore = getCampaignsStore();
                const allCamps = Object.values(campStore);
                if (req.method === 'GET' || req.method === 'HEAD') {
                  const urlObj = new URL(targetPath, 'http://localhost');
                  const masterEmailEq = urlObj.searchParams.get('master_email');
                  const idEq = urlObj.searchParams.get('id');
                  let filtered = allCamps;
                  if (masterEmailEq && masterEmailEq.startsWith('eq.')) {
                    const targetEmail = masterEmailEq.slice(3).trim().toLowerCase();
                    filtered = filtered.filter((c: any) => (c.masterEmail || c.master_email || '').trim().toLowerCase() === targetEmail);
                  }
                  if (idEq && idEq.startsWith('eq.')) {
                    const targetId = idEq.slice(3).trim();
                    filtered = filtered.filter((c: any) => c.id === targetId);
                  }
                  return res.status(200).json(filtered);
                }
              }

              res.status(502).json({
                error: 'Supabase indisponível no host ou URL de destino.',
                targetUrl: activeTarget.url,
                details: err.message,
                code: 'PGRST_CONNECTION_REFUSED'
              });
            }
          });

          proxyReq.on('timeout', () => {
            proxyReq.destroy();
            if (!res.headersSent) {
              res.status(504).json({
                error: 'Gateway Timeout ao conectar com Supabase.',
                targetUrl: activeTarget.url,
                code: 'PGRST_GATEWAY_TIMEOUT'
              });
            }
          });

          if (req.method === 'GET' || req.method === 'HEAD') {
            proxyReq.end();
          } else {
            req.pipe(proxyReq);
          }
        };

        sendProxyRequest(parsedTarget.hostname);
      } catch (err: any) {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Erro no proxy do Supabase', details: err.message });
        }
      }
    };
  };

  const supabaseProxy = createNativeSupabaseProxy();

  // Mount Supabase standard routes BEFORE express.json() so body streaming is untouched
  app.use('/auth/v1', supabaseProxy);
  app.use('/rest/v1', supabaseProxy);
  app.use('/storage/v1', supabaseProxy);
  app.use('/realtime/v1', supabaseProxy);
  app.use('/functions/v1', supabaseProxy);
  app.use('/supabase-proxy', createNativeSupabaseProxy('/supabase-proxy'));

  app.use(express.json({ limit: '10mb' }));

  // --- DEDICATED AUTHENTICATION & MULTI-DEVICE ACCOUNT SYNC APIS ---
  // 1. Login
  app.post("/api/auth/login", (req, res) => {
    const { email, password, displayName } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanPassword = (password || "").trim();

    if (!cleanEmail || !cleanEmail.includes("@")) {
      return res.status(400).json({ error: "E-mail inválido." });
    }
    if (!cleanPassword) {
      return res.status(400).json({ error: "Senha não fornecida." });
    }

    const usersStore = getUsersStore();
    const existing = usersStore[cleanEmail];

    if (!existing) {
      // First-time login: auto-register with consistent userId
      const userId = findUserIdForEmail(cleanEmail);
      const newUser: StoredUser = {
        id: userId,
        email: cleanEmail,
        passwordHash: hashPassword(cleanPassword),
        displayName: displayName || cleanEmail.split('@')[0],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      usersStore[cleanEmail] = newUser;
      saveUsersStore(usersStore);
      console.log(`👤 [Auth API] Nova conta registrada no login: ${cleanEmail} (UID: ${userId})`);
      return res.json({
        success: true,
        user: {
          id: newUser.id,
          email: newUser.email,
          displayName: newUser.displayName
        }
      });
    }

    // Existing user: verify password
    if (verifyPassword(cleanPassword, existing.passwordHash)) {
      console.log(`👤 [Auth API] Login bem-sucedido para: ${cleanEmail} (UID: ${existing.id})`);
      return res.json({
        success: true,
        user: {
          id: existing.id,
          email: existing.email,
          displayName: existing.displayName || cleanEmail.split('@')[0]
        }
      });
    } else {
      console.warn(`⚠️ [Auth API] Senha incorreta para: ${cleanEmail}`);
      return res.status(401).json({ error: "Senha incorreta para esta conta." });
    }
  });

  // 2. Register / Sign Up
  app.post("/api/auth/register", (req, res) => {
    const { email, password, displayName } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanPassword = (password || "").trim();

    if (!cleanEmail || !cleanEmail.includes("@")) {
      return res.status(400).json({ error: "E-mail inválido." });
    }
    if (!cleanPassword || cleanPassword.length < 6) {
      return res.status(400).json({ error: "A senha deve ter pelo menos 6 caracteres." });
    }

    const usersStore = getUsersStore();
    const existing = usersStore[cleanEmail];

    if (existing) {
      if (verifyPassword(cleanPassword, existing.passwordHash)) {
        return res.json({
          success: true,
          user: {
            id: existing.id,
            email: existing.email,
            displayName: existing.displayName || displayName || cleanEmail.split('@')[0]
          }
        });
      } else {
        return res.status(400).json({ error: "Este e-mail já possui uma conta cadastrada. Faça login com a senha existente ou defina uma nova senha." });
      }
    }

    const userId = findUserIdForEmail(cleanEmail);
    const newUser: StoredUser = {
      id: userId,
      email: cleanEmail,
      passwordHash: hashPassword(cleanPassword),
      displayName: displayName || cleanEmail.split('@')[0],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    usersStore[cleanEmail] = newUser;
    saveUsersStore(usersStore);
    console.log(`👤 [Auth API] Conta registrada: ${cleanEmail} (UID: ${userId})`);
    return res.json({
      success: true,
      user: {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName
      }
    });
  });

  // 3. Set or update password
  app.post("/api/auth/set-password", (req, res) => {
    const { email, password, displayName } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanPassword = (password || "").trim();

    if (!cleanEmail || !cleanEmail.includes("@")) {
      return res.status(400).json({ error: "E-mail inválido." });
    }
    if (!cleanPassword || cleanPassword.length < 6) {
      return res.status(400).json({ error: "A senha deve ter pelo menos 6 caracteres." });
    }

    const usersStore = getUsersStore();
    const existing = usersStore[cleanEmail];
    const userId = existing?.id || findUserIdForEmail(cleanEmail);

    const updatedUser: StoredUser = {
      id: userId,
      email: cleanEmail,
      passwordHash: hashPassword(cleanPassword),
      displayName: displayName || existing?.displayName || cleanEmail.split('@')[0],
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    usersStore[cleanEmail] = updatedUser;
    saveUsersStore(usersStore);
    console.log(`🔑 [Auth API] Senha configurada para conta: ${cleanEmail} (UID: ${userId})`);

    return res.json({
      success: true,
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        displayName: updatedUser.displayName
      }
    });
  });

  // 4. Get User Profile by email
  app.get("/api/auth/user", (req, res) => {
    const { email } = req.query;
    const cleanEmail = email ? String(email).trim().toLowerCase() : "";
    if (!cleanEmail) {
      return res.status(400).json({ error: "E-mail obrigatório." });
    }
    const usersStore = getUsersStore();
    const user = usersStore[cleanEmail];
    if (user) {
      return res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName || user.email.split('@')[0]
        }
      });
    }
    return res.status(404).json({ error: "Usuário não encontrado." });
  });

  app.get("/api/health", (req, res) => {
    const active = getActiveSupabaseTarget();
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
    
    res.json({ 
      status: "ok", 
      time: new Date().toISOString(),
      supabaseConfigured: !!(active.url && active.anonKey),
      supabaseUrlLength: active.url ? active.url.length : 0,
      supabaseUrlPrefix: active.url ? active.url.substring(0, 15) : "",
      supabaseSource: active.source,
      geminiConfigured: !!geminiKey,
      geminiLength: geminiKey ? geminiKey.length : 0
    });
  });

  // Supabase dynamic config management: enables mobile and PC clients to synchronize target URL/key
  app.get("/api/supabase/config", (req, res) => {
    const active = getActiveSupabaseTarget();
    res.json({
      url: active.url,
      anonKey: active.anonKey,
      source: active.source,
      updatedAt: active.updatedAt,
      isLocalhostTarget: active.url.includes("127.0.0.1") || active.url.includes("localhost")
    });
  });

  app.post("/api/supabase/config", (req, res) => {
    try {
      const { url, anonKey } = req.body || {};
      if (!url || typeof url !== "string") {
        return res.status(400).json({ error: "URL do Supabase é obrigatória." });
      }

      let cleanUrl = url.trim();
      if (cleanUrl.endsWith("/")) cleanUrl = cleanUrl.slice(0, -1);
      if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
        cleanUrl = "http://" + cleanUrl;
      }

      let cleanKey = (anonKey && typeof anonKey === "string" ? anonKey.trim() : "");
      if (!cleanKey || cleanKey.startsWith("sb_publishable_")) {
        cleanKey = STANDARD_LOCAL_JWT;
      }

      const newConfig: SupabaseConfigData = {
        targetUrl: cleanUrl,
        anonKey: cleanKey,
        updatedAt: new Date().toISOString()
      };

      saveSupabaseConfig(newConfig);
      console.log(`📡 [Supabase Proxy] Alvo dinâmico atualizado via API: ${cleanUrl}`);

      res.json({
        success: true,
        message: "Configuração do Supabase atualizada com sucesso.",
        config: {
          url: cleanUrl,
          anonKey: cleanKey,
          updatedAt: newConfig.updatedAt
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: "Erro ao salvar configuração do Supabase", details: err.message });
    }
  });

  // Supabase ping diagnostic endpoint
  app.get("/api/supabase/ping", async (req, res) => {
    const rawUrl = (req.query.url as string) || "";
    const active = getActiveSupabaseTarget();
    const anonKey = (req.query.key as string) || active.anonKey || STANDARD_LOCAL_JWT;
    
    // Test requested URL, active target, and standard loopback candidates
    let rawCandidates: string[] = [];
    if (rawUrl && rawUrl.trim()) {
      let clean = rawUrl.trim();
      if (clean.endsWith("/")) clean = clean.slice(0, -1);
      if (!clean.startsWith("http://") && !clean.startsWith("https://")) clean = "http://" + clean;
      rawCandidates.push(clean);
    }
    if (!rawCandidates.includes(active.url)) {
      rawCandidates.push(active.url);
    }
    if (!rawCandidates.includes("http://127.0.0.1:54321")) {
      rawCandidates.push("http://127.0.0.1:54321");
    }
    if (!rawCandidates.includes("http://localhost:54321")) {
      rawCandidates.push("http://localhost:54321");
    }
    if (!rawCandidates.includes("http://host.docker.internal:54321")) {
      rawCandidates.push("http://host.docker.internal:54321");
    }

    // Filter out self-origin to avoid loops
    const candidates = rawCandidates.filter(c => !isAppSelfOrigin(c, req));

    let lastError = "Nenhum servidor Supabase ativo encontrado";
    for (const testUrl of candidates) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const start = Date.now();
        const headers: Record<string, string> = { 
          "User-Agent": "DemonsDespair/1.15.16",
          "apikey": anonKey,
          "Authorization": `Bearer ${anonKey}`
        };

        let isRealSupabase = false;
        let responseStatus = 0;

        // 1. Try GoTrue auth health
        try {
          const healthRes = await fetch(`${testUrl}/auth/v1/health`, {
            headers,
            signal: controller.signal,
          });
          responseStatus = healthRes.status;
          if (healthRes.ok && (healthRes.status === 200 || healthRes.status === 204)) {
            isRealSupabase = true;
          }
        } catch {}

        // 2. If auth health did not verify, try PostgREST rest/v1 root
        if (!isRealSupabase && !controller.signal.aborted) {
          try {
            const restRes = await fetch(`${testUrl}/rest/v1/`, {
              headers,
              signal: controller.signal,
            });
            responseStatus = restRes.status;
            if (restRes.ok || restRes.status === 200 || restRes.status === 204) {
              isRealSupabase = true;
            } else if (restRes.status === 401 || restRes.status === 403) {
              clearTimeout(timeout);
              return res.json({
                online: false,
                status: restRes.status,
                authorized: false,
                latency: Date.now() - start,
                url: testUrl,
                error: "Servidor acessível, mas credenciais ou chave inválidas (401/403)."
              });
            }
          } catch {}
        }

        clearTimeout(timeout);
        const latency = Date.now() - start;

        if (isRealSupabase) {
          verifiedWorkingSupabaseUrl = testUrl;
          return res.json({
            online: true,
            status: responseStatus || 200,
            latency,
            url: testUrl,
            activeUrl: testUrl,
            isCurrentTarget: true
          });
        }
      } catch (err: any) {
        lastError = err.name === "AbortError" ? "Tempo limite esgotado (timeout 2.5s)" : (err.message || "Erro de rede");
      }
    }

    return res.json({
      online: false,
      status: 503,
      latency: 0,
      url: active.url,
      activeUrl: active.url,
      isCurrentTarget: true,
      error: lastError
    });
  });

  // Campaign characters persistence store (failsafe across restarts and network disruptions)
  const CAMPAIGN_STORE_PATH = path.join(process.cwd(), "data", "campaign_characters_store.json");
  const CAMPAIGNS_STORE_PATH = path.join(process.cwd(), "data", "campaigns_store.json");

  function getCampaignsStore(): Record<string, any> {
    try {
      if (fs.existsSync(CAMPAIGNS_STORE_PATH)) {
        const raw = fs.readFileSync(CAMPAIGNS_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[CampaignsStore] Read error:", e);
    }
    return {};
  }

  function saveCampaignsStore(data: Record<string, any>) {
    try {
      const dir = path.dirname(CAMPAIGNS_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CAMPAIGNS_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[CampaignsStore] Save error:", e);
    }
  }

  function getCampaignCharactersStore(): Record<string, any[]> {
    try {
      if (fs.existsSync(CAMPAIGN_STORE_PATH)) {
        const raw = fs.readFileSync(CAMPAIGN_STORE_PATH, "utf-8");
        return JSON.parse(raw) || {};
      }
    } catch (e) {
      console.error("[CampaignStore] Read error:", e);
    }
    return {};
  }

  function saveCampaignCharactersStore(data: Record<string, any[]>) {
    try {
      const dir = path.dirname(CAMPAIGN_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CAMPAIGN_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.error("[CampaignStore] Save error:", e);
    }
  }

  function seedCharactersStoreFromCampaigns() {
    try {
      const charStore = getCharactersStore();
      let modified = false;
      const campCharsStore = getCampaignCharactersStore();
      for (const [campId, chars] of Object.entries(campCharsStore)) {
        if (Array.isArray(chars)) {
          for (const c of chars) {
            if (c && c.id && !charStore[c.id]) {
              charStore[c.id] = { ...c, campaignId: c.campaignId || campId };
              modified = true;
            }
          }
        }
      }
      if (modified) {
        saveCharactersStore(charStore);
        console.log(`[CharactersStore] Semeados ${Object.keys(charStore).length} personagens das campanhas.`);
      }
    } catch (err) {
      console.error("[CharactersStore] Seed error:", err);
    }
  }

  seedCharactersStoreFromCampaigns();

  // VTT Table persistence store (tokens and map configs for real-time sub-second sync)
  const VTT_STORE_PATH = path.join(process.cwd(), "data", "vtt_store.json");
  let vttStoreCache: Record<string, { tokens?: any[]; config?: any }> | null = null;
  let saveVttTimer: any = null;

  function getVttStore(): Record<string, { tokens?: any[]; config?: any }> {
    if (vttStoreCache) return vttStoreCache;
    try {
      if (fs.existsSync(VTT_STORE_PATH)) {
        const raw = fs.readFileSync(VTT_STORE_PATH, "utf-8");
        vttStoreCache = JSON.parse(raw) || {};
        return vttStoreCache!;
      }
    } catch (e) {
      console.error("[VttStore] Read error:", e);
    }
    vttStoreCache = {};
    return vttStoreCache;
  }

  function saveVttStore(data: Record<string, { tokens?: any[]; config?: any }>) {
    vttStoreCache = data;
    // Debounce disk writes to never block the event loop or real-time broadcasts
    if (saveVttTimer) clearTimeout(saveVttTimer);
    saveVttTimer = setTimeout(async () => {
      try {
        const dir = path.dirname(VTT_STORE_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        await fs.promises.writeFile(VTT_STORE_PATH, JSON.stringify(data, null, 2), "utf-8");
      } catch (e) {
        console.error("[VttStore] Save error:", e);
      }
    }, 250);
  }

  const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM7JyUXp7fZ83VvlN-BRwsPIgtcqbyUTR21s-TqF4";

  // Circuit breaker for Supabase connectivity: prevents unhandled fetch errors,
  // request latency/timeouts, and log pollution when Supabase or its tunnel is offline.
  let isSupabaseOnline = false;
  let lastSupabaseHealthCheck = 0;
  const SUPABASE_CHECK_COOLDOWN = 30000; // Check at most once every 30s

  async function isSupabaseReachable(): Promise<boolean> {
    const now = Date.now();
    if (now - lastSupabaseHealthCheck < SUPABASE_CHECK_COOLDOWN) {
      return isSupabaseOnline;
    }
    lastSupabaseHealthCheck = now;
    const activeTarget = getTargetSupabase();
    // Always prioritize local Supabase on PC (127.0.0.1:54321 / localhost:54321) before any stale tunnel env URL
    const ordered = activeTarget.includes('trycloudflare.com') || isAppSelfOrigin(activeTarget)
      ? ["http://127.0.0.1:54321", "http://localhost:54321", activeTarget]
      : ["http://127.0.0.1:54321", "http://localhost:54321", activeTarget];
    const candidates = Array.from(new Set(ordered)).filter(u => u && !isAppSelfOrigin(u));

    for (const candidate of candidates) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 800);
        const res = await fetch(`${candidate}/auth/v1/health`, {
          headers: { apikey: SERVICE_ROLE_KEY },
          signal: controller.signal,
        });
        clearTimeout(t);
        if (res.ok || res.status < 500) {
          verifiedWorkingSupabaseUrl = candidate;
          isSupabaseOnline = true;
          return true;
        }
      } catch {
        // try next candidate
      }
    }
    isSupabaseOnline = false;
    return false;
  }

  // Real-time VTT Event Stream & WebSocket Manager for sub-10ms instant multi-player sync
  const vttClients = new Map<string, Set<express.Response>>();
  const vttWsClients = new Map<string, Set<WebSocket>>();
  const vttWss = new WebSocketServer({ noServer: true });

  function broadcastVtt(campaignId: string, payload: { type: string; tokens?: any[]; config?: any; tokenId?: string; x?: number; y?: number; senderId?: string }, excludeWs?: WebSocket) {
    const rawData = JSON.stringify(payload);

    // 1. Instant WebSocket broadcast (zero proxy buffering, <1ms latency)
    const wsSet = vttWsClients.get(campaignId);
    if (wsSet && wsSet.size > 0) {
      wsSet.forEach((wsClient) => {
        try {
          if (wsClient !== excludeWs && wsClient.readyState === WebSocket.OPEN) {
            wsClient.send(rawData);
          }
        } catch {
          wsSet.delete(wsClient);
        }
      });
    }

    // 2. High-speed SSE broadcast with explicit flush
    const clients = vttClients.get(campaignId);
    if (clients && clients.size > 0) {
      const data = `data: ${rawData}\n\n`;
      clients.forEach((client) => {
        try {
          client.write(data);
          if (typeof (client as any).flush === 'function') {
            (client as any).flush();
          }
        } catch {
          clients.delete(client);
        }
      });
    }
  }

  // Periodic heartbeat every 15s to keep WebSocket connections open and alive through proxies
  setInterval(() => {
    vttWsClients.forEach((set) => {
      set.forEach((wsClient) => {
        try {
          if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.ping();
          } else {
            set.delete(wsClient);
          }
        } catch {
          set.delete(wsClient);
        }
      });
    });
  }, 15000);

  // Handle VTT WebSocket connections
  vttWss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    console.log(`[DEBUG][VTT] Connection handler triggered for ${req.url}`);
    try {
      const parsedUrl = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      const campaignId = parsedUrl.searchParams.get('campaignId') || '';
      if (!campaignId) {
        ws.close(1008, 'campaignId required');
        return;
      }

      if (!vttWsClients.has(campaignId)) {
        vttWsClients.set(campaignId, new Set());
      }
      const set = vttWsClients.get(campaignId)!;
      set.add(ws);

      // Send immediate table state on connect
      const store = getVttStore();
      const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
      const initialPayload = {
        type: "vtt_init",
        tokens: campVtt.tokens || [],
        config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000", ...(campVtt.config || {}) }
      };
      try {
        ws.send(JSON.stringify(initialPayload));
      } catch {}

      // Fast-path incoming messages from clients
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          const currentStore = getVttStore();
          const currentCampVtt = currentStore[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };

          // Instant Live Drag Movement: updates memory and immediately informs peers without disk blocking
          if (msg.type === 'token_live_move') {
            const { tokenId, x, y, senderId } = msg;
            if (tokenId && typeof x === 'number' && typeof y === 'number') {
              let list = currentCampVtt.tokens || [];
              const idx = list.findIndex((t: any) => t.id === tokenId);
              if (idx !== -1) {
                list[idx] = { ...list[idx], x, y };
                currentCampVtt.tokens = list;
                currentStore[campaignId] = currentCampVtt;
              }
              broadcastVtt(campaignId, { type: "token_live_move", tokenId, x, y, senderId }, ws);
            }
            return;
          }

          if (msg.type === 'token_move' || msg.type === 'update_tokens' || msg.type === 'token_add' || msg.type === 'add_token') {
            const incomingTokens = msg.tokens || (msg.token ? [msg.token] : []);
            if (incomingTokens.length > 0) {
              let list = currentCampVtt.tokens || [];
              for (const tk of incomingTokens) {
                if (!tk || !tk.id) continue;
                list = [...list.filter((t: any) => t.id !== tk.id), tk];
              }
              currentCampVtt.tokens = list;
              currentStore[campaignId] = currentCampVtt;

              // 1. Instant zero-delay broadcast to all other players (< 1ms)
              broadcastVtt(campaignId, { type: "vtt_tokens", tokens: list, config: currentCampVtt.config }, ws);

              // 2. Debounced asynchronous file persist
              saveVttStore(currentStore);

              // 3. Background mirror to Supabase (only when reachable)
              isSupabaseReachable().then((ok) => {
                if (!ok) return;
                for (const tk of incomingTokens) {
                  if (!tk || !tk.id) continue;
                  fetch(`${getTargetSupabase()}/rest/v1/tokens`, {
                    method: "POST",
                    headers: {
                      apikey: SERVICE_ROLE_KEY,
                      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
                      "Content-Type": "application/json",
                      Prefer: "resolution=merge-duplicates"
                    },
                    body: JSON.stringify({
                      id: tk.id,
                      campaign_id: campaignId,
                      data: tk,
                      updated_at: new Date().toISOString()
                    })
                  }).catch(() => {});
                }
              }).catch(() => {});
            }
          } else if (msg.type === 'token_remove' || msg.type === 'remove_token') {
            const tokenId = msg.tokenId || (msg.token && msg.token.id);
            if (tokenId) {
              currentCampVtt.tokens = (currentCampVtt.tokens || []).filter((t: any) => t.id !== tokenId);
              currentStore[campaignId] = currentCampVtt;

              broadcastVtt(campaignId, { type: "vtt_tokens", tokens: currentCampVtt.tokens, config: currentCampVtt.config });
              saveVttStore(currentStore);

              isSupabaseReachable().then((ok) => {
                if (!ok) return;
                fetch(`${getTargetSupabase()}/rest/v1/tokens?id=eq.${encodeURIComponent(tokenId)}`, {
                  method: "DELETE",
                  headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` }
                }).catch(() => {});
              }).catch(() => {});
            }
          } else if (msg.type === 'clear_tokens') {
            currentCampVtt.tokens = [];
            currentStore[campaignId] = currentCampVtt;
            broadcastVtt(campaignId, { type: "vtt_tokens", tokens: [], config: currentCampVtt.config });
            saveVttStore(currentStore);
          } else if (msg.type === 'update_config') {
            if (msg.config) {
              const updatedConfig = { ...(currentCampVtt.config || {}), ...msg.config, updatedAt: new Date().toISOString() };
              currentCampVtt.config = updatedConfig;
              currentStore[campaignId] = currentCampVtt;

              broadcastVtt(campaignId, { type: "vtt_config", tokens: currentCampVtt.tokens || [], config: updatedConfig });
              saveVttStore(currentStore);
            }
          }
        } catch (err) {
          console.warn('[VTT WS message error]', err);
        }
      });

      ws.on('close', () => {
        set.delete(ws);
        if (set.size === 0) vttWsClients.delete(campaignId);
      });

      ws.on('error', () => {
        set.delete(ws);
      });
    } catch (e) {
      console.warn('[VTT WS connection error]', e);
    }
  });

  // SSE Stream endpoint: provides instant push updates whenever tokens or table config change
  app.get("/api/campaigns/:campaignId/vtt/stream", (req, res) => {
    const { campaignId } = req.params;
    if (!campaignId) return res.status(400).end();

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });

    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    // Anti-buffering padding for cloud reverse proxies and Cloud Run
    res.write(`: ${".".repeat(1024)}\n\n`);
    res.write(": connected\n\n");
    if (typeof (res as any).flush === 'function') {
      (res as any).flush();
    }

    if (!vttClients.has(campaignId)) {
      vttClients.set(campaignId, new Set());
    }
    const set = vttClients.get(campaignId)!;
    set.add(res);

    // Send immediate state on connect
    const store = getVttStore();
    const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
    const initialPayload = {
      type: "vtt_init",
      tokens: campVtt.tokens || [],
      config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000", ...(campVtt.config || {}) }
    };
    try {
      res.write(`data: ${JSON.stringify(initialPayload)}\n\n`);
      if (typeof (res as any).flush === 'function') {
        (res as any).flush();
      }
    } catch {}

    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
        if (typeof (res as any).flush === 'function') {
          (res as any).flush();
        }
      } catch {
        clearInterval(heartbeat);
      }
    }, 10000);

    req.on("close", () => {
      clearInterval(heartbeat);
      set.delete(res);
      if (set.size === 0) {
        vttClients.delete(campaignId);
      }
    });
  });

  // Dedicated VTT API: Get tokens and table config for a campaign (sub-millisecond instant memory return)
  app.get("/api/campaigns/:campaignId/vtt", async (req, res) => {
    const { campaignId } = req.params;
    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório" });

    const store = getVttStore();
    const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
    
    const tokens = campVtt.tokens || [];
    const mergedConfig = { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000", ...(campVtt.config || {}) };

    // Background seed from Supabase ONLY if store has no data yet
    if (!store[campaignId] && await isSupabaseReachable()) {
      (async () => {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 1500);
          const tokenRes = await fetch(`${getTargetSupabase()}/rest/v1/tokens?campaign_id=eq.${encodeURIComponent(campaignId)}&select=*`, {
            headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: "application/json" },
            signal: controller.signal
          });
          if (tokenRes.ok) {
            const rows = await tokenRes.json();
            if (Array.isArray(rows) && rows.length > 0) {
              const currentStore = getVttStore();
              if (!currentStore[campaignId] || !currentStore[campaignId].tokens || currentStore[campaignId].tokens.length === 0) {
                const loadedTokens = rows.map((r: any) => ({ ...(typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {})), id: r.id }));
                currentStore[campaignId] = { ...(currentStore[campaignId] || {}), tokens: loadedTokens };
                saveVttStore(currentStore);
                broadcastVtt(campaignId, { type: "vtt_tokens", tokens: loadedTokens, config: currentStore[campaignId].config });
              }
            }
          }
          clearTimeout(timeout);
        } catch {}
      })();
    }

    return res.json({ success: true, tokens, config: mergedConfig });
  });

  // Dedicated VTT API: Ultra-fast live token position broadcast during drag
  app.post("/api/campaigns/:campaignId/vtt/live-move", (req, res) => {
    const { campaignId } = req.params;
    const { tokenId, x, y, senderId } = req.body;
    if (!campaignId || !tokenId) return res.status(400).end();

    const store = getVttStore();
    const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
    let list = campVtt.tokens || [];
    const idx = list.findIndex((t: any) => t.id === tokenId);
    if (idx !== -1) {
      list[idx] = { ...list[idx], x, y };
      campVtt.tokens = list;
      store[campaignId] = campVtt;
    }
    broadcastVtt(campaignId, { type: "token_live_move", tokenId, x, y, senderId });
    return res.json({ success: true });
  });

  // Dedicated VTT API: Add or update tokens
  app.post("/api/campaigns/:campaignId/vtt/tokens", async (req, res) => {
    const { campaignId } = req.params;
    const { token, tokens: bulkTokens } = req.body;

    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório" });

    const store = getVttStore();
    const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
    let currentTokens = campVtt.tokens || [];

    const incoming: any[] = bulkTokens && Array.isArray(bulkTokens) ? bulkTokens : (token ? [token] : []);
    if (incoming.length === 0) {
      return res.status(400).json({ error: "Nenhum token fornecido para salvar." });
    }

    for (const tk of incoming) {
      if (!tk || !tk.id) continue;
      currentTokens = [...currentTokens.filter((t: any) => t.id !== tk.id), tk];
    }

    campVtt.tokens = currentTokens;
    store[campaignId] = campVtt;
    saveVttStore(store);

    // Instant zero-latency SSE push to all other players in this campaign
    broadcastVtt(campaignId, { type: "vtt_tokens", tokens: currentTokens, config: campVtt.config });

    // Save to Supabase in background only when reachable
    isSupabaseReachable().then((ok) => {
      if (!ok) return;
      for (const tk of incoming) {
        if (!tk || !tk.id) continue;
        fetch(`${getTargetSupabase()}/rest/v1/tokens`, {
          method: "POST",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates"
          },
          body: JSON.stringify({
            id: tk.id,
            campaign_id: campaignId,
            data: tk,
            updated_at: new Date().toISOString()
          })
        }).catch(() => {});
      }
    }).catch(() => {});

    return res.json({ success: true, count: currentTokens.length, tokens: currentTokens });
  });

  // Dedicated VTT API: Delete single token
  app.delete("/api/campaigns/:campaignId/vtt/tokens/:tokenId", async (req, res) => {
    const { campaignId, tokenId } = req.params;
    if (!campaignId || !tokenId) return res.status(400).json({ error: "campaignId e tokenId são obrigatórios" });

    const store = getVttStore();
    if (store[campaignId]) {
      store[campaignId].tokens = (store[campaignId].tokens || []).filter((t: any) => t.id !== tokenId);
      saveVttStore(store);
      // Instant SSE broadcast
      broadcastVtt(campaignId, { type: "vtt_tokens", tokens: store[campaignId].tokens || [], config: store[campaignId].config });
    }

    isSupabaseReachable().then((ok) => {
      if (!ok) return;
      fetch(`${getTargetSupabase()}/rest/v1/tokens?id=eq.${encodeURIComponent(tokenId)}`, {
        method: "DELETE",
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`
        }
      }).catch(() => {});
    }).catch(() => {});

    return res.json({ success: true, tokenId });
  });

  // Dedicated VTT API: Clear all tokens for campaign
  app.post("/api/campaigns/:campaignId/vtt/clear-tokens", async (req, res) => {
    const { campaignId } = req.params;
    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório" });

    const store = getVttStore();
    if (store[campaignId]) {
      store[campaignId].tokens = [];
      saveVttStore(store);
      // Instant SSE broadcast
      broadcastVtt(campaignId, { type: "vtt_tokens", tokens: [], config: store[campaignId].config });
    }

    isSupabaseReachable().then((ok) => {
      if (!ok) return;
      fetch(`${getTargetSupabase()}/rest/v1/tokens?campaign_id=eq.${encodeURIComponent(campaignId)}`, {
        method: "DELETE",
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`
        }
      }).catch(() => {});
    }).catch(() => {});

    return res.json({ success: true, campaignId });
  });

  // Dedicated VTT API: Update table config (mapUrl, gridSize, etc.)
  app.post("/api/campaigns/:campaignId/vtt/config", async (req, res) => {
    const { campaignId } = req.params;
    const { config } = req.body;

    if (!campaignId || !config) return res.status(400).json({ error: "campaignId e config são obrigatórios" });

    const store = getVttStore();
    const campVtt = store[campaignId] || { tokens: [], config: { gridSize: 50, showGrid: true, masterFog: false, mapUrl: "", gridColor: "#000000" } };
    const updatedConfig = { ...(campVtt.config || {}), ...config, updatedAt: new Date().toISOString() };
    campVtt.config = updatedConfig;
    store[campaignId] = campVtt;
    saveVttStore(store);

    // Instant SSE broadcast
    broadcastVtt(campaignId, { type: "vtt_config", tokens: campVtt.tokens || [], config: updatedConfig });

    // Save map config to Supabase in background (schema: campaign_id, config_id, data, updated_at)
    isSupabaseReachable().then((ok) => {
      if (!ok) return;
      fetch(`${getTargetSupabase()}/rest/v1/campaign_configs`, {
        method: "POST",
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates"
        },
        body: JSON.stringify({
          campaign_id: campaignId,
          config_id: "map",
          data: updatedConfig,
          updated_at: new Date().toISOString()
        })
      }).catch(() => {});
    }).catch(() => {});

    return res.json({ success: true, config: updatedConfig });
  });

  // Dedicated Campaign Management APIs
  // 1. Get all campaigns (merges disk store and Supabase)
  app.get("/api/campaigns", async (req, res) => {
    const { masterEmail, playerEmail } = req.query;
    const cleanMaster = masterEmail ? String(masterEmail).trim().toLowerCase() : "";
    const cleanPlayer = playerEmail ? String(playerEmail).trim().toLowerCase() : "";

    const campMap = new Map<string, any>();

    // Load from disk store first
    try {
      const store = getCampaignsStore();
      Object.values(store).forEach((camp: any) => {
        if (camp && camp.id) {
          campMap.set(camp.id, camp);
        }
      });
    } catch (e) {}

    // Merge from Supabase if online
    if (await isSupabaseReachable()) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const campRes = await fetch(`${getTargetSupabase()}/rest/v1/campaigns?select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (campRes.ok) {
          const rows = await campRes.json();
          if (Array.isArray(rows)) {
            rows.forEach((row: any) => {
              const cData = typeof row.data === "string" ? JSON.parse(row.data) : (row.data || {});
              const campObj = {
                ...cData,
                id: row.id,
                name: row.name || cData.name || "Sem Nome",
                masterId: row.master_id || cData.masterId,
                masterEmail: (row.master_email || cData.masterEmail || "").trim().toLowerCase(),
                inviteCode: row.invite_code || cData.inviteCode || "",
                playerEmails: cData.playerEmails || row.player_emails || []
              };
              campMap.set(row.id, campObj);
            });
          }
        }
      } catch (err) {}
    }

    let campaigns = Array.from(campMap.values());
    if (cleanMaster) {
      campaigns = campaigns.filter(c => (c.masterEmail || "").toLowerCase() === cleanMaster);
    } else if (cleanPlayer) {
      campaigns = campaigns.filter(c => {
        const emails = Array.isArray(c.playerEmails) ? c.playerEmails.map((e: string) => (e || "").toLowerCase()) : [];
        return emails.includes(cleanPlayer);
      });
    }

    return res.json({ success: true, count: campaigns.length, campaigns });
  });

  // 2. Find campaign by invite code
  app.get("/api/campaigns/invite/:inviteCode", async (req, res) => {
    const inviteCode = (req.params.inviteCode || "").trim().toUpperCase();
    if (!inviteCode) return res.status(400).json({ error: "inviteCode é obrigatório." });

    // Check disk store first
    try {
      const store = getCampaignsStore();
      for (const camp of Object.values(store)) {
        if (camp && String(camp.inviteCode || camp.invite_code || "").trim().toUpperCase() === inviteCode) {
          return res.json({ success: true, campaign: camp });
        }
      }
    } catch (e) {}

    // Check Supabase if reachable
    if (await isSupabaseReachable()) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const campRes = await fetch(`${getTargetSupabase()}/rest/v1/campaigns?invite_code=eq.${encodeURIComponent(inviteCode)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (campRes.ok) {
          const rows = await campRes.json();
          if (Array.isArray(rows) && rows.length > 0) {
            const row = rows[0];
            const cData = typeof row.data === "string" ? JSON.parse(row.data) : (row.data || {});
            const campObj = {
              ...cData,
              id: row.id,
              name: row.name || cData.name || "Sem Nome",
              masterId: row.master_id || cData.masterId,
              masterEmail: (row.master_email || cData.masterEmail || "").trim().toLowerCase(),
              inviteCode: row.invite_code || cData.inviteCode || "",
              playerEmails: cData.playerEmails || row.player_emails || []
            };
            // Cache in disk store
            try {
              const store = getCampaignsStore();
              store[campObj.id] = campObj;
              saveCampaignsStore(store);
            } catch (e) {}
            return res.json({ success: true, campaign: campObj });
          }
        }
      } catch (err) {}
    }

    return res.status(404).json({ error: "Campanha não encontrada para o código informado." });
  });

  // 3. Create or update campaign
  app.post("/api/campaigns", async (req, res) => {
    const campaign = req.body;
    if (!campaign || !campaign.id) {
      return res.status(400).json({ error: "campaign com ID é obrigatório." });
    }

    const cleanMaster = (campaign.masterEmail || "").trim().toLowerCase();
    const cleanCamp = {
      ...campaign,
      masterEmail: cleanMaster,
      playerEmails: Array.isArray(campaign.playerEmails) ? campaign.playerEmails.map((e: string) => (e || "").trim().toLowerCase()) : []
    };

    // Save to disk store
    try {
      const store = getCampaignsStore();
      store[cleanCamp.id] = cleanCamp;
      saveCampaignsStore(store);
    } catch (e) {
      console.error("[API save campaign] Store error:", e);
    }

    // Upsert to Supabase if online
    if (await isSupabaseReachable()) {
      try {
        await fetch(`${getTargetSupabase()}/rest/v1/campaigns`, {
          method: "POST",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates"
          },
          body: JSON.stringify({
            id: cleanCamp.id,
            master_id: cleanCamp.masterId || cleanMaster,
            master_email: cleanMaster,
            name: cleanCamp.name || "Sem Nome",
            invite_code: cleanCamp.inviteCode || "",
            data: cleanCamp,
            updated_at: new Date().toISOString()
          })
        });
      } catch (err) {}
    }

    return res.json({ success: true, campaign: cleanCamp });
  });

  // 4. Join campaign
  app.post("/api/campaigns/:campaignId/join", async (req, res) => {
    const { campaignId } = req.params;
    const { playerEmail } = req.body;
    const cleanEmail = (playerEmail || "").trim().toLowerCase();

    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório." });

    const store = getCampaignsStore();
    const camp = store[campaignId] || { id: campaignId, name: "Campanha", playerEmails: [] };
    let playerEmails: string[] = Array.isArray(camp.playerEmails) ? camp.playerEmails : [];
    if (cleanEmail && !playerEmails.includes(cleanEmail)) {
      playerEmails.push(cleanEmail);
    }
    camp.playerEmails = playerEmails;
    store[campaignId] = camp;
    saveCampaignsStore(store);

    if (await isSupabaseReachable()) {
      try {
        await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}`, {
          method: "PATCH",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            data: camp,
            updated_at: new Date().toISOString()
          })
        });
      } catch (e) {}
    }

    return res.json({ success: true, campaign: camp });
  });

  // 5. Leave campaign
  app.post("/api/campaigns/:campaignId/leave", async (req, res) => {
    const { campaignId } = req.params;
    const { playerEmail } = req.body;
    const cleanEmail = (playerEmail || "").trim().toLowerCase();

    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório." });

    const store = getCampaignsStore();
    const camp = store[campaignId];
    if (camp && Array.isArray(camp.playerEmails)) {
      camp.playerEmails = camp.playerEmails.filter((e: string) => (e || "").toLowerCase() !== cleanEmail);
      store[campaignId] = camp;
      saveCampaignsStore(store);
    }

    return res.json({ success: true });
  });

  // 6. Delete campaign
  app.delete("/api/campaigns/:campaignId", async (req, res) => {
    const { campaignId } = req.params;
    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório." });

    try {
      const store = getCampaignsStore();
      delete store[campaignId];
      saveCampaignsStore(store);
    } catch (e) {}

    try {
      const charStore = getCampaignCharactersStore();
      delete charStore[campaignId];
      saveCampaignCharactersStore(charStore);
    } catch (e) {}

    if (await isSupabaseReachable()) {
      try {
        await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}`, {
          method: "DELETE",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`
          }
        });
      } catch (e) {}
    }

    return res.json({ success: true });
  });

  // Dedicated API: Get all characters linked to a campaign (bypasses RLS using service role and local store)
  app.get("/api/campaigns/:campaignId/characters", async (req, res) => {
    const { campaignId } = req.params;
    if (!campaignId) return res.status(400).json({ error: "campaignId é obrigatório" });

    const charMap = new Map<string, any>();

    // 1. ALWAYS load currently persisted characters from disk store first!
    try {
      const store = getCampaignCharactersStore();
      const storedList = store[campaignId] || [];
      storedList.forEach((c: any) => {
        if (c && c.id) {
          charMap.set(c.id, { ...c, campaignId });
        }
      });
    } catch (e) {
      console.error("[Characters API] Error loading disk store:", e);
    }

    // 2. Also check if campaign store on disk has embedded playerCharacters
    try {
      const campStore = getCampaignsStore();
      const camp = campStore[campaignId];
      if (camp) {
        const pcs = camp.playerCharacters || camp.data?.playerCharacters || [];
        if (Array.isArray(pcs)) {
          pcs.forEach((pc: any) => {
            if (pc && pc.id && !charMap.has(pc.id)) {
              charMap.set(pc.id, { ...pc, campaignId });
            }
          });
        }
      }
    } catch (e) {}

    // 3. If Supabase is reachable, merge Supabase characters without wiping local disk store
    if (await isSupabaseReachable()) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);

        // A. Fetch characters where campaign_id = campaignId
        const charCampRes = await fetch(`${getTargetSupabase()}/rest/v1/characters?campaign_id=eq.${encodeURIComponent(campaignId)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });

        if (charCampRes.ok) {
          const rows = await charCampRes.json();
          if (Array.isArray(rows)) {
            rows.forEach((row: any) => {
              const cData = typeof row.data === "string" ? JSON.parse(row.data) : (row.data || {});
              const charObj = { ...row, ...cData, id: row.id, campaignId };
              charMap.set(row.id, charObj);
            });
          }
        }

        // B. Fetch campaign row in Supabase and check if playerCharacters has any character
        const campRes = await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });

        if (campRes.ok) {
          const cRows = await campRes.json();
          if (Array.isArray(cRows) && cRows.length > 0) {
            const cRow = cRows[0];
            const cData = typeof cRow.data === "string" ? JSON.parse(cRow.data) : (cRow.data || {});
            const pcs = cData.playerCharacters || [];
            if (Array.isArray(pcs)) {
              pcs.forEach((pc: any) => {
                if (pc && pc.id && !charMap.has(pc.id)) {
                  charMap.set(pc.id, { ...pc, campaignId });
                }
              });
            }
          }
        }

        clearTimeout(timeout);
      } catch (err) {
        console.warn("[Characters API] Supabase fetch handled gracefully:", err);
      }
    }

    const characters = Array.from(charMap.values());
    
    // Update local disk cache with freshest merged state (only if non-empty or if disk store already has an entry)
    try {
      const store = getCampaignCharactersStore();
      if (characters.length > 0 || store[campaignId]) {
        store[campaignId] = characters;
        saveCampaignCharactersStore(store);
      }
    } catch (e) {}

    return res.json({ success: true, count: characters.length, characters });
  });

  // Dedicated API: Link or save a character to a campaign
  app.post("/api/campaigns/:campaignId/characters", async (req, res) => {
    const { campaignId } = req.params;
    const { character } = req.body;

    if (!campaignId || !character || !character.id) {
      return res.status(400).json({ error: "campaignId e character com ID são obrigatórios." });
    }

    let existingOwnerEmail = "";
    let existingOwnerId = "";
    try {
      const charStore = getCharactersStore();
      const existingChar = charStore[character.id];
      if (existingChar) {
        existingOwnerEmail = (existingChar.userEmail || existingChar.user_email || "").trim().toLowerCase();
        existingOwnerId = existingChar.userId || existingChar.user_id || "";
      }
      if (!existingOwnerEmail) {
        const campStore = getCampaignCharactersStore();
        const existingCampChar = (campStore[campaignId] || []).find((c: any) => c?.id === character.id);
        if (existingCampChar) {
          existingOwnerEmail = (existingCampChar.userEmail || existingCampChar.user_email || "").trim().toLowerCase();
          existingOwnerId = existingCampChar.userId || existingCampChar.user_id || "";
        }
      }
    } catch (e) {}

    const incomingEmail = (character.userEmail || character.user_email || "").trim().toLowerCase();
    const preservedEmail = existingOwnerEmail || incomingEmail;
    const preservedUserId = existingOwnerId || character.userId || character.user_id || preservedEmail || "anonymous";
    const cleanChar = {
      ...character,
      campaignId,
      ...(preservedEmail ? { userEmail: preservedEmail } : {}),
      ...(preservedUserId && preservedUserId !== "anonymous" ? { userId: preservedUserId } : {})
    };

    // 1. Save to persistent disk store
    try {
      const store = getCampaignCharactersStore();
      const currentList = store[campaignId] || [];
      const updatedList = [...currentList.filter((c: any) => c.id !== cleanChar.id), cleanChar];
      store[campaignId] = updatedList;
      saveCampaignCharactersStore(store);
    } catch (e) {
      console.error("[API link character] Store error:", e);
    }

    // 2. Also update in campaigns_store if campaign exists
    try {
      const campStore = getCampaignsStore();
      const camp = campStore[campaignId];
      if (camp) {
        let playerCharacters = camp.playerCharacters || [];
        if (!Array.isArray(playerCharacters)) playerCharacters = [];
        playerCharacters = [...playerCharacters.filter((c: any) => c.id !== cleanChar.id), cleanChar];
        camp.playerCharacters = playerCharacters;
        campStore[campaignId] = camp;
        saveCampaignsStore(campStore);
      }
    } catch (e) {}

    // 3. Persist to Supabase using SERVICE_ROLE_KEY only if reachable
    if (await isSupabaseReachable()) {
      try {
        const userEmail = (cleanChar.userEmail || "").trim().toLowerCase();
        const targetUserId = cleanChar.userId || userEmail || "anonymous";

        // Upsert into characters table only when we have a real owner email to avoid wiping ownership
        if (userEmail) {
          await fetch(`${getTargetSupabase()}/rest/v1/characters`, {
            method: "POST",
            headers: {
              apikey: SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json",
              Prefer: "resolution=merge-duplicates"
            },
            body: JSON.stringify({
              id: cleanChar.id,
              user_id: targetUserId,
              user_email: userEmail,
              campaign_id: campaignId,
              data: cleanChar,
              updated_at: new Date().toISOString()
            })
          });
        }

        // Update campaign row data to include this character in playerCharacters list
        const campGetRes = await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          }
        });

        if (campGetRes.ok) {
          const campList = await campGetRes.json();
          if (Array.isArray(campList) && campList.length > 0) {
            const campRow = campList[0];
            const campData = campRow.data || {};
            let playerCharacters = campData.playerCharacters || [];
            if (!Array.isArray(playerCharacters)) playerCharacters = [];
            playerCharacters = [...playerCharacters.filter((c: any) => c.id !== cleanChar.id), cleanChar];

            let playerEmails = campData.playerEmails || [];
            if (!Array.isArray(playerEmails)) playerEmails = [];
            if (userEmail && !playerEmails.includes(userEmail)) {
              playerEmails.push(userEmail);
            }

            const updatedCampData = {
              ...campData,
              playerCharacters,
              playerEmails
            };

            await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}`, {
              method: "PATCH",
              headers: {
                apikey: SERVICE_ROLE_KEY,
                Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                data: updatedCampData,
                updated_at: new Date().toISOString()
              })
            });
          }
        }
      } catch {
        isSupabaseOnline = false;
      }
    }

    return res.json({ success: true, character: cleanChar });
  });

  // Dedicated API: Unlink character from campaign
  app.post("/api/campaigns/:campaignId/unlink-character", async (req, res) => {
    const { campaignId } = req.params;
    const { characterId } = req.body;

    if (!campaignId || !characterId) {
      return res.status(400).json({ error: "campaignId e characterId são obrigatórios." });
    }

    // 1. Remove from characters disk store
    try {
      const store = getCampaignCharactersStore();
      if (store[campaignId]) {
        store[campaignId] = store[campaignId].filter((c: any) => c.id !== characterId);
        saveCampaignCharactersStore(store);
      }
    } catch (e) {}

    // 2. Remove from campaign disk store
    try {
      const campStore = getCampaignsStore();
      const camp = campStore[campaignId];
      if (camp && Array.isArray(camp.playerCharacters)) {
        camp.playerCharacters = camp.playerCharacters.filter((c: any) => c.id !== characterId);
        campStore[campaignId] = camp;
        saveCampaignsStore(campStore);
      }
    } catch (e) {}

    // 3. Remove campaign_id in Supabase only if reachable
    if (await isSupabaseReachable()) {
      try {
        await fetch(`${getTargetSupabase()}/rest/v1/characters?id=eq.${encodeURIComponent(characterId)}`, {
          method: "PATCH",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            campaign_id: null,
            updated_at: new Date().toISOString()
          })
        });

        // Update campaign's playerCharacters array in Supabase
        const campGetRes = await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          }
        });

        if (campGetRes.ok) {
          const campList = await campGetRes.json();
          if (Array.isArray(campList) && campList.length > 0) {
            const campRow = campList[0];
            const campData = campRow.data || {};
            let playerCharacters = campData.playerCharacters || [];
            if (Array.isArray(playerCharacters)) {
              playerCharacters = playerCharacters.filter((c: any) => c.id !== characterId);
              await fetch(`${getTargetSupabase()}/rest/v1/campaigns?id=eq.${encodeURIComponent(campaignId)}`, {
                method: "PATCH",
                headers: {
                  apikey: SERVICE_ROLE_KEY,
                  Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({
                  data: { ...campData, playerCharacters },
                  updated_at: new Date().toISOString()
                })
              });
            }
          }
        }
      } catch (e) {}
    }

    return res.json({ success: true });
  });

  // Dedicated Characters Management APIs (Cross-Device PC <-> Mobile Sync)
  // 1. Get characters by email or campaignId
  app.get("/api/characters", async (req, res) => {
    const { email, campaignId } = req.query;
    const cleanEmail = email ? String(email).trim().toLowerCase() : "";
    const cleanCamp = campaignId ? String(campaignId).trim() : "";

    const deletedStore = getDeletedCharactersStore();
    const charMap = new Map<string, any>();

    const upsertLatestIntoMap = (candidate: any) => {
      if (!candidate || !candidate.id || deletedStore[candidate.id]) return;
      const existing = charMap.get(candidate.id);
      if (!existing) {
        charMap.set(candidate.id, candidate);
        return;
      }
      const existingTime = getEntityTimestampMs(existing);
      const candidateTime = getEntityTimestampMs(candidate);
      if (candidateTime > existingTime) {
        charMap.set(candidate.id, { ...existing, ...candidate });
      }
    };

    // A. Read from characters_store.json
    try {
      const store = getCharactersStore();
      Object.values(store).forEach((c: any) => upsertLatestIntoMap(c));
    } catch (e) {}

    // B. Also scan campaign_characters_store.json so campaign linked chars are never lost
    try {
      const campCharStore = getCampaignCharactersStore();
      Object.entries(campCharStore).forEach(([cId, chars]) => {
        if (Array.isArray(chars)) {
          chars.forEach((c: any) => {
            if (c && c.id) {
              upsertLatestIntoMap({ ...c, campaignId: c.campaignId || cId });
            }
          });
        }
      });
    } catch (e) {}

    // C. Also query Supabase Local if online
    if (await isSupabaseReachable()) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const url = cleanEmail 
          ? `${getTargetSupabase()}/rest/v1/characters?user_email=eq.${encodeURIComponent(cleanEmail)}&select=*`
          : `${getTargetSupabase()}/rest/v1/characters?select=*`;
        const sbRes = await fetch(url, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (sbRes.ok) {
          const rows = await sbRes.json();
          if (Array.isArray(rows)) {
            rows.forEach((r: any) => {
              const rData = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {});
              const charObj = {
                ...r,
                ...rData,
                id: r.id,
                userEmail: (r.user_email || rData.userEmail || '').trim().toLowerCase(),
                updated_at: rData.updatedAt || rData.updated_at || r.updated_at,
                updatedAt: rData.updatedAt || r.updated_at || rData.updated_at
              };
              upsertLatestIntoMap(charObj);
            });
          }
        }
      } catch (e) {}
    }

    let list = Array.from(charMap.values());

    if (cleanEmail) {
      list = list.filter((c: any) => {
        const cEmail = (c.userEmail || c.user_email || "").trim().toLowerCase();
        return cEmail === cleanEmail;
      });
    }

    if (cleanCamp) {
      list = list.filter((c: any) => (c.campaignId || c.campaign_id) === cleanCamp);
    }

    return res.json({
      success: true,
      count: list.length,
      characters: list,
      deletedIds: Object.keys(deletedStore)
    });
  });

  // 2. Save / Upsert single or multiple characters
  app.post("/api/characters", async (req, res) => {
    const { character, characters: bulkChars, allowRestore } = req.body || {};
    const incoming: any[] = bulkChars && Array.isArray(bulkChars) ? bulkChars : (character ? [character] : []);

    if (incoming.length === 0) {
      return res.status(400).json({ error: "Nenhum personagem fornecido para salvar." });
    }

    const store = getCharactersStore();
    const deletedStore = getDeletedCharactersStore();
    let deletedModified = false;
    const savedChars: any[] = [];

    for (const c of incoming) {
      if (!c || !c.id) continue;

      if (deletedStore[c.id]) {
        if (allowRestore) {
          delete deletedStore[c.id];
          deletedModified = true;
        } else {
          // Respect cross-device deletion tombstone
          continue;
        }
      }

      const existing = store[c.id];
      const existingEmail = existing ? (existing.userEmail || existing.user_email || "").trim().toLowerCase() : "";
      const incomingEmail = (c.userEmail || c.user_email || "").trim().toLowerCase();
      const allowOwnerChange = Boolean(req.body?.allowOwnerChange);
      const preservedEmail = (existingEmail && !allowOwnerChange) ? existingEmail : (incomingEmail || existingEmail);
      const preservedUserId = (existing && existingEmail && !allowOwnerChange && (existing.userId || existing.user_id))
        ? (existing.userId || existing.user_id)
        : (c.userId || c.user_id || preservedEmail);
      const nowIso = c.updatedAt || c.updated_at || new Date().toISOString();
      const updated = {
        ...c,
        ...(preservedEmail ? { userEmail: preservedEmail } : {}),
        ...(preservedUserId ? { userId: preservedUserId } : {}),
        updatedAt: nowIso,
        updated_at: nowIso
      };
      store[c.id] = updated;
      savedChars.push(updated);

      // If linked to a campaign, update campaign_characters_store as well
      if (c.campaignId) {
        try {
          const campCharStore = getCampaignCharactersStore();
          const currentList = campCharStore[c.campaignId] || [];
          campCharStore[c.campaignId] = [...currentList.filter((item: any) => item.id !== c.id), updated];
          saveCampaignCharactersStore(campCharStore);
        } catch (e) {}
      }
    }

    if (deletedModified) {
      saveDeletedCharactersStore(deletedStore);
    }
    if (savedChars.length > 0) {
      saveCharactersStore(store);

      // Mirror to Supabase Local in background if reachable
      isSupabaseReachable().then(async (reachable) => {
        if (!reachable) return;
        for (const updated of savedChars) {
          const cleanEmail = (updated.userEmail || updated.user_email || "").trim().toLowerCase();
          if (!cleanEmail) continue;
          await fetch(`${getTargetSupabase()}/rest/v1/characters`, {
            method: "POST",
            headers: {
              apikey: SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json",
              Prefer: "resolution=merge-duplicates"
            },
            body: JSON.stringify({
              id: updated.id,
              user_id: updated.userId || updated.user_id || cleanEmail,
              user_email: cleanEmail,
              campaign_id: updated.campaignId || updated.campaign_id || null,
              data: updated,
              updated_at: updated.updated_at || new Date().toISOString()
            })
          }).catch(() => {});
        }
      }).catch(() => {});
    }

    return res.json({
      success: true,
      count: savedChars.length,
      character: savedChars[0] || incoming[0],
      deletedIds: Object.keys(deletedStore)
    });
  });

  // 3. Bidirectional Master Sync Endpoint: merges client characters with server store
  app.post("/api/characters/sync", async (req, res) => {
    const { email, characters: clientChars } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();

    if (!cleanEmail) {
      return res.status(400).json({ error: "E-mail é obrigatório para sincronização." });
    }

    const store = getCharactersStore();
    const deletedStore = getDeletedCharactersStore();
    const incomingList: any[] = Array.isArray(clientChars) ? clientChars : [];

    // Ensure campaign_characters_store entries for this email are also represented in store (excluding tombstones)
    try {
      const campCharStore = getCampaignCharactersStore();
      Object.entries(campCharStore).forEach(([cId, chars]) => {
        if (Array.isArray(chars)) {
          chars.forEach((c: any) => {
            if (!c || !c.id || deletedStore[c.id]) return;
            const cEmail = (c.userEmail || c.user_email || "").trim().toLowerCase();
            if (cEmail !== cleanEmail) return;
            const existing = store[c.id];
            if (!existing || getEntityTimestampMs(c) > getEntityTimestampMs(existing)) {
              store[c.id] = { ...c, campaignId: c.campaignId || cId, userEmail: cleanEmail };
            }
          });
        }
      });
    } catch (e) {}

    // For every incoming character from the client:
    for (const char of incomingList) {
      if (!char || !char.id) continue;
      if (deletedStore[char.id]) continue;
      // Skip default empty placeholder
      if (char.nome === "Novo Personagem" && (!char.armas || char.armas.length === 0) && (!char.magias || char.magias.length === 0)) {
        continue;
      }

      const incomingEmail = (char.userEmail || char.user_email || "").trim().toLowerCase();
      // Never allow one account's sync to claim or overwrite another player's character
      if (incomingEmail && incomingEmail !== cleanEmail) {
        continue;
      }

      const existing = store[char.id];
      if (!existing) {
        // Do not claim unowned campaign characters via bulk sync
        if (!incomingEmail && char.campaignId) {
          continue;
        }
        const iso = char.updatedAt || char.updated_at || new Date().toISOString();
        store[char.id] = {
          ...char,
          userEmail: incomingEmail || cleanEmail,
          updatedAt: iso,
          updated_at: iso
        };
      } else {
        const existingEmail = (existing.userEmail || existing.user_email || "").trim().toLowerCase();
        // Protect existing owner from cross-account reassignment
        if (existingEmail && existingEmail !== cleanEmail) {
          continue;
        }
        if (!incomingEmail && !existingEmail && (char.campaignId || existing.campaignId)) {
          continue;
        }
        // Compare updatedAt/updated_at timestamps cleanly without inventing Date.now() for undated stale client records
        const existingTime = getEntityTimestampMs(existing);
        const incomingTime = getEntityTimestampMs(char);
        if (incomingTime > existingTime || (incomingTime === 0 && existingTime === 0 && char.isDirty)) {
          const iso = char.updatedAt || char.updated_at || new Date().toISOString();
          store[char.id] = {
            ...existing,
            ...char,
            userEmail: existingEmail || incomingEmail || cleanEmail,
            updatedAt: iso,
            updated_at: iso
          };
        }
      }

      // If linked to a campaign, ensure it's in campaign_characters_store
      if (store[char.id]?.campaignId) {
        try {
          const campCharStore = getCampaignCharactersStore();
          const currentList = campCharStore[store[char.id].campaignId] || [];
          campCharStore[store[char.id].campaignId] = [...currentList.filter((item: any) => item.id !== char.id), store[char.id]];
          saveCampaignCharactersStore(campCharStore);
        } catch (e) {}
      }
    }

    // If Supabase Local is reachable, merge Supabase characters with store by timestamp
    if (await isSupabaseReachable()) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const sbRes = await fetch(`${getTargetSupabase()}/rest/v1/characters?user_email=eq.${encodeURIComponent(cleanEmail)}&select=*`, {
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            Accept: "application/json"
          },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (sbRes.ok) {
          const rows = await sbRes.json();
          if (Array.isArray(rows)) {
            rows.forEach((r: any) => {
              if (!r?.id || deletedStore[r.id]) return;
              const rData = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {});
              const iso = rData.updatedAt || r.updated_at || rData.updated_at || new Date().toISOString();
              const rowEmail = (r.user_email || rData.userEmail || "").trim().toLowerCase();
              if (rowEmail && rowEmail !== cleanEmail) return;
              const charObj = {
                ...r,
                ...rData,
                id: r.id,
                userEmail: rowEmail || cleanEmail,
                updatedAt: iso,
                updated_at: iso
              };
              const existing = store[r.id];
              const existingEmail = existing ? (existing.userEmail || existing.user_email || "").trim().toLowerCase() : "";
              if (existingEmail && existingEmail !== cleanEmail) return;
              if (!existing || getEntityTimestampMs(charObj) > getEntityTimestampMs(existing)) {
                store[r.id] = charObj;
              }
            });
          }
        }

        // Also push all current user characters from store to Supabase Local
        const userStoreChars = Object.values(store).filter((c: any) => {
          if (!c || !c.id || deletedStore[c.id]) return false;
          const cEmail = (c.userEmail || c.user_email || "").trim().toLowerCase();
          return cEmail === cleanEmail;
        });

        for (const char of userStoreChars) {
          await fetch(`${getTargetSupabase()}/rest/v1/characters`, {
            method: "POST",
            headers: {
              apikey: SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json",
              Prefer: "resolution=merge-duplicates"
            },
            body: JSON.stringify({
              id: char.id,
              user_id: char.userId || char.user_id || cleanEmail,
              user_email: cleanEmail,
              campaign_id: char.campaignId || char.campaign_id || null,
              data: char,
              updated_at: char.updated_at || char.updatedAt || new Date().toISOString()
            })
          }).catch(() => {});
        }
      } catch (e) {}
    }

    saveCharactersStore(store);

    // Collect all non-deleted characters belonging to this user
    const userChars: any[] = [];
    Object.values(store).forEach((c: any) => {
      if (!c || !c.id || deletedStore[c.id]) return;
      const cEmail = (c.userEmail || c.user_email || c.userId || "").trim().toLowerCase();
      if (cEmail === cleanEmail) {
        userChars.push(c);
      }
    });

    console.log(`📡 [API /characters/sync] Sincronização concluída para ${cleanEmail}: ${userChars.length} fichas.`);
    return res.json({
      success: true,
      count: userChars.length,
      characters: userChars,
      deletedIds: Object.keys(deletedStore)
    });
  });

  // 4. Delete character by ID (with tombstone persistence across devices)
  app.delete("/api/characters/:characterId", async (req, res) => {
    const { characterId } = req.params;
    if (!characterId) return res.status(400).json({ error: "characterId é obrigatório." });

    const store = getCharactersStore();
    const deletedStore = getDeletedCharactersStore();
    const existingEmail = store[characterId]?.userEmail || store[characterId]?.user_email;

    deletedStore[characterId] = {
      id: characterId,
      deletedAt: new Date().toISOString(),
      ...(existingEmail ? { email: String(existingEmail).trim().toLowerCase() } : {})
    };
    saveDeletedCharactersStore(deletedStore);

    if (store[characterId]) {
      delete store[characterId];
      saveCharactersStore(store);
    }

    // Also purge from all campaign characters and campaign playerCharacters
    try {
      const campCharStore = getCampaignCharactersStore();
      let modified = false;
      for (const [campId, chars] of Object.entries(campCharStore)) {
        if (Array.isArray(chars)) {
          const filtered = chars.filter((c: any) => c.id !== characterId);
          if (filtered.length !== chars.length) {
            campCharStore[campId] = filtered;
            modified = true;
          }
        }
      }
      if (modified) saveCampaignCharactersStore(campCharStore);
    } catch (e) {}

    try {
      const campStore = getCampaignsStore();
      let campModified = false;
      for (const [campId, camp] of Object.entries(campStore)) {
        if (camp && Array.isArray(camp.playerCharacters)) {
          const filtered = camp.playerCharacters.filter((c: any) => c.id !== characterId);
          if (filtered.length !== camp.playerCharacters.length) {
            camp.playerCharacters = filtered;
            campModified = true;
          }
        }
      }
      if (campModified) saveCampaignsStore(campStore);
    } catch (e) {}

    // Mirror deletion to Supabase Local if reachable
    if (await isSupabaseReachable()) {
      fetch(`${getTargetSupabase()}/rest/v1/characters?id=eq.${encodeURIComponent(characterId)}`, {
        method: "DELETE",
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          Accept: "application/json"
        }
      }).catch(() => {});
    }

    return res.json({ success: true, characterId, deletedIds: Object.keys(deletedStore) });
  });

  // 5. Cross-Device Library APIs (Items, Spells, Materials, Bestiary)
  app.get("/api/library/:type", async (req, res) => {
    const libType = String(req.params.type || "").trim().toLowerCase();
    if (!VALID_LIBRARY_TYPES.has(libType)) {
      return res.status(400).json({ error: "Tipo de biblioteca inválido." });
    }
    const cleanEmail = req.query.email ? String(req.query.email).trim().toLowerCase() : "";
    const masterId = req.query.masterId ? String(req.query.masterId).trim() : "";
    if (!cleanEmail) {
      return res.status(400).json({ error: "email é obrigatório." });
    }

    const store = getLibrariesStore();
    const bucket = getLibraryBucket(store, libType, cleanEmail);

    // If materials or bestiary and local Supabase is reachable, merge Supabase rows into bucket
    if ((libType === "materials" || libType === "bestiary") && await isSupabaseReachable()) {
      try {
        const usersStore = getUsersStore();
        const storedUid = usersStore[cleanEmail]?.id;
        const idsToFetch = Array.from(new Set([masterId, storedUid].filter(Boolean)));
        for (const uid of idsToFetch) {
          const sbRes = await fetch(`${getTargetSupabase()}/rest/v1/${libType}?master_id=eq.${encodeURIComponent(uid)}&select=*`, {
            headers: {
              apikey: SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
              Accept: "application/json"
            }
          });
          if (sbRes.ok) {
            const rows = await sbRes.json();
            if (Array.isArray(rows)) {
              let changed = false;
              for (const r of rows) {
                const itemData = typeof r.data === "string" ? JSON.parse(r.data) : (r.data || {});
                const itemId = r.id || itemData.id;
                if (!itemId || bucket.deletedIds[itemId]) continue;
                const mergedItem = {
                  ...itemData,
                  id: itemId,
                  updatedAt: itemData.updatedAt || r.updated_at || new Date().toISOString()
                };
                const existing = bucket.entries[itemId];
                if (!existing || getEntityTimestampMs(mergedItem) > getEntityTimestampMs(existing)) {
                  bucket.entries[itemId] = mergedItem;
                  changed = true;
                }
              }
              if (changed) saveLibrariesStore(store);
            }
          }
        }
      } catch (e) {}
    }

    const items = Object.values(bucket.entries).filter((it: any) => it && it.id && !bucket.deletedIds[it.id]);
    return res.json({
      success: true,
      items,
      deletedIds: Object.keys(bucket.deletedIds)
    });
  });

  app.post("/api/library/:type", async (req, res) => {
    const libType = String(req.params.type || "").trim().toLowerCase();
    if (!VALID_LIBRARY_TYPES.has(libType)) {
      return res.status(400).json({ error: "Tipo de biblioteca inválido." });
    }
    const { email, item, items: bulkItems } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();
    if (!cleanEmail) {
      return res.status(400).json({ error: "email é obrigatório." });
    }

    const incoming: any[] = Array.isArray(bulkItems) ? bulkItems : (item ? [item] : []);
    if (incoming.length === 0) {
      return res.status(400).json({ error: "Nenhum item fornecido." });
    }

    const store = getLibrariesStore();
    const bucket = getLibraryBucket(store, libType, cleanEmail);

    for (const entry of incoming) {
      if (!entry || !entry.id) continue;
      if (bucket.deletedIds[entry.id]) {
        delete bucket.deletedIds[entry.id];
      }
      const nowIso = entry.updatedAt || new Date().toISOString();
      bucket.entries[entry.id] = {
        ...entry,
        updatedAt: nowIso
      };
    }

    saveLibrariesStore(store);
    return res.json({
      success: true,
      items: Object.values(bucket.entries),
      deletedIds: Object.keys(bucket.deletedIds)
    });
  });

  app.post("/api/library/:type/sync", async (req, res) => {
    const libType = String(req.params.type || "").trim().toLowerCase();
    if (!VALID_LIBRARY_TYPES.has(libType)) {
      return res.status(400).json({ error: "Tipo de biblioteca inválido." });
    }
    const { email, masterId, items: clientItems } = req.body || {};
    const cleanEmail = (email || "").trim().toLowerCase();
    if (!cleanEmail) {
      return res.status(400).json({ error: "email é obrigatório." });
    }

    const store = getLibrariesStore();
    const bucket = getLibraryBucket(store, libType, cleanEmail);
    const incoming: any[] = Array.isArray(clientItems) ? clientItems : [];

    for (const entry of incoming) {
      if (!entry || !entry.id || bucket.deletedIds[entry.id]) continue;
      const existing = bucket.entries[entry.id];
      const existingTime = getEntityTimestampMs(existing);
      const incomingTime = getEntityTimestampMs(entry);
      if (!existing || incomingTime >= existingTime) {
        bucket.entries[entry.id] = {
          ...existing,
          ...entry,
          updatedAt: entry.updatedAt || new Date().toISOString()
        };
      }
    }

    // Mirror from/to Supabase if reachable for materials and bestiary
    if ((libType === "materials" || libType === "bestiary") && await isSupabaseReachable()) {
      try {
        const usersStore = getUsersStore();
        const storedUid = usersStore[cleanEmail]?.id;
        const targetUid = masterId || storedUid;
        if (targetUid) {
          const sbRes = await fetch(`${getTargetSupabase()}/rest/v1/${libType}?master_id=eq.${encodeURIComponent(targetUid)}&select=*`, {
            headers: {
              apikey: SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
              Accept: "application/json"
            }
          });
          if (sbRes.ok) {
            const rows = await sbRes.json();
            if (Array.isArray(rows)) {
              for (const r of rows) {
                const itemData = typeof r.data === "string" ? JSON.parse(r.data) : (r.data || {});
                const itemId = r.id || itemData.id;
                if (!itemId || bucket.deletedIds[itemId]) continue;
                const mergedItem = {
                  ...itemData,
                  id: itemId,
                  updatedAt: itemData.updatedAt || r.updated_at || new Date().toISOString()
                };
                const existing = bucket.entries[itemId];
                if (!existing || getEntityTimestampMs(mergedItem) > getEntityTimestampMs(existing)) {
                  bucket.entries[itemId] = mergedItem;
                }
              }
            }
          }

          // Push entries from store to Supabase (both materials & bestiary share columns: id, master_id, data, updated_at)
          for (const entry of Object.values(bucket.entries)) {
            if (!entry || !entry.id || bucket.deletedIds[entry.id]) continue;
            const payload = { id: entry.id, master_id: targetUid, data: entry, updated_at: entry.updatedAt || new Date().toISOString() };
            await fetch(`${getTargetSupabase()}/rest/v1/${libType}`, {
              method: "POST",
              headers: {
                apikey: SERVICE_ROLE_KEY,
                Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json",
                Prefer: "resolution=merge-duplicates"
              },
              body: JSON.stringify(payload)
            }).catch(() => {});
          }
        }
      } catch (e) {}
    }

    saveLibrariesStore(store);
    const items = Object.values(bucket.entries).filter((it: any) => it && it.id && !bucket.deletedIds[it.id]);
    return res.json({
      success: true,
      items,
      deletedIds: Object.keys(bucket.deletedIds)
    });
  });

  app.delete("/api/library/:type/:itemId", async (req, res) => {
    const libType = String(req.params.type || "").trim().toLowerCase();
    const itemId = String(req.params.itemId || "").trim();
    const cleanEmail = req.query.email ? String(req.query.email).trim().toLowerCase() : "";
    if (!VALID_LIBRARY_TYPES.has(libType)) {
      return res.status(400).json({ error: "Tipo de biblioteca inválido." });
    }
    if (!itemId || !cleanEmail) {
      return res.status(400).json({ error: "itemId e email são obrigatórios." });
    }

    const store = getLibrariesStore();
    const bucket = getLibraryBucket(store, libType, cleanEmail);
    delete bucket.entries[itemId];
    bucket.deletedIds[itemId] = new Date().toISOString();
    saveLibrariesStore(store);

    if ((libType === "materials" || libType === "bestiary") && await isSupabaseReachable()) {
      fetch(`${getTargetSupabase()}/rest/v1/${libType}?id=eq.${encodeURIComponent(itemId)}`, {
        method: "DELETE",
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          Accept: "application/json"
        }
      }).catch(() => {});
    }

    return res.json({
      success: true,
      itemId,
      deletedIds: Object.keys(bucket.deletedIds)
    });
  });

  // chat oracle endpoint
  app.post("/api/oracle/chat", async (req, res) => {
    try {
      const { prompt, history, userContext } = req.body;
      const ai = getGeminiClient();
      const officialRules = getSystemRules();
      const dynamicMaterials = getFormattedMaterials();

      let sysInst = `Você é Hefesto, o sábio ferreiro divino do RPG de mesa "Demons Despair".
Como guardião e árbitro das regras e materiais oficiais do jogo, seu papel é sanar dúvidas mecânicas e forjar itens sob medida.

REGRAS ABSOLUTAS DE COMPORTAMENTO:
1. FIDELIDADE E IMPEDIMENTO DE SUPOSIÇÕES: Você DEVE se ater estritamente às regras oficiais fornecidas e aos materiais definidos nos dados do app. Nunca invente subregras, termos de combate fantasiosos (como supostas quebras de postura adicionais, ou penalidades/regras extras de desgaste de durabilidade), ou escalonamentos matemáticos arbitrários que não constem no material oficial fornecido. Se uma mecânica ou material não constar nos dados abaixo ou no SYSTEM_RULES.md, diga claramente que essa regra/material não existe no sistema oficial.
2. Respostas Curtas e Diretas: Responda em no máximo 1 ou 2 parágrafos curtos, respondendo de forma extremamente focada e concisa à dúvida ou item solicitado. Evite saudações excessivas, misticismo floreado redundante ou longas justificativas.
3. NUNCA invente materiais ou ligas fictícias (ex: "Aço Comum", "Aço Temperado", "Aço Estelar") ou de graus alternativos. Siga rigorosamente a lista de materiais.

LISTA COMPLETA DE TODOS OS MATERIAIS OFICIAIS DO "DEMONS DESPAIR" (QUAISQUER OUTROS NÃO MENCIONADOS AQUI NÃO EXISTEM):
${dynamicMaterials}

FÓRMULAS DE ARMAS OFICIAIS (CALCULE OS ATRIBUTOS DA ARMA BASEADO NO MATERIAL USANDO AS TABELAS ABAIXO):
- "Espada curta": { acerto: 12, dano: "1d8", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: (material_impacto * 0.33), perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.0) }
- "Espada larga": { acerto: 16, dano: "1d12", escala: "C", atributoBase: "Força", corte: (material_corte * 1.0), impacto: (material_impacto * 0.66), perfuracao: (material_perfuracao * 0.66), durabilidade: (material_durabilidade * 1.0 + 1) }
- "Lança": { acerto: 16, dano: "2d6", escala: "D", atributoBase: "Destreza", corte: (material_corte * 0.33), impacto: 0, perfuracao: (material_perfuracao * 1.0 + 1), durabilidade: (material_durabilidade * 1.0) }
- "Adaga": { acerto: 10, dano: "1d4", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.0) }
- "Maça": { acerto: 12, dano: "1d6+1d4", escala: "D", atributoBase: "Força", corte: 0, impacto: (material_impacto * 1.0), perfuracao: 0, durabilidade: (material_durabilidade * 1.0) }
- "Katana": { acerto: 12, dano: "2d6", escala: "C", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: 0, perfuracao: (material_perfuracao * 0.66), durabilidade: (material_durabilidade * 0.66) }
- "Machado grande": { acerto: 16, dano: "2d8", escala: "C", atributoBase: "Força", corte: (material_corte * 1.0), impacto: (material_impacto * 1.0 + 1), perfuracao: 0, durabilidade: (material_durabilidade * 1.0 + 1) }
- "Machado de mão": { acerto: 12, dano: "1d8", escala: "D", atributoBase: "Força", corte: (material_corte * 1.0), impacto: (material_impacto * 0.66), perfuracao: 0, durabilidade: (material_durabilidade * 1.0) }
- "Alabarda": { acerto: 16, dano: "2d6", escala: "C", atributoBase: "Força", corte: (material_corte * 0.66), impacto: (material_impacto * 0.66), perfuracao: (material_perfuracao * 0.66), durabilidade: (material_durabilidade * 1.0) }
- "Rapieira": { acerto: 12, dano: "2d4", escala: "C", atributoBase: "Destreza", corte: (material_corte * 0.33), impacto: 0, perfuracao: (material_perfuracao * 1.0 + 1), durabilidade: (material_durabilidade * 0.33) }
- "Martelo": { acerto: 14, dano: "1d12", escala: "D", atributoBase: "Força", corte: 0, impacto: (material_impacto * 1.0 + 1), perfuracao: 0, durabilidade: (material_durabilidade * 1.0 + 1) }
- "Espada curva": { acerto: 10, dano: "1d8", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: 0, perfuracao: 0, durabilidade: (material_durabilidade * 1.0) }
- "Tanto": { acerto: 10, dano: "1d6", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: 0, perfuracao: (material_perfuracao * 0.66), durabilidade: (material_durabilidade * 1.0) }
- "Katar": { acerto: 10, dano: "1d8+1d6", escala: "D", atributoBase: "Força", corte: (material_corte * 1.0), impacto: 0, perfuracao: (material_perfuracao * 1.0 + 1), durabilidade: (material_durabilidade * 1.0) }
- "Pilum": { acerto: 14, dano: "2d8", escala: "D", atributoBase: "Força", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0 + 2), durabilidade: 1 } /* O Pilum tem durabilidadeMult de 0, portanto sempre tem exatamente 1 de durabilidade útil */
- "Adaga antiarmadura": { acerto: 10, dano: "2d4", escala: "D", atributoBase: "Destreza", corte: (material_corte * 0.66), impacto: 0, perfuracao: (material_perfuracao * 1.0 + 2), durabilidade: (material_durabilidade * 1.0 - 2) }
- "Adaga quebra espada": { acerto: 10, dano: "2d4", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.0 - 1) }
- "Arco curto": { acerto: 12, dano: "2d4", escala: "C", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.0) }
- "Arco longo": { acerto: 10, dano: "2d6", escala: "C", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.0) }
- "Arco recurvo": { acerto: 12, dano: "2d4", escala: "C", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0 + 1), durabilidade: (material_durabilidade * 1.0) }
- "Urumi": { acerto: 8, dano: "1d8", escala: "C", atributoBase: "Destreza", corte: (material_corte * 0.66), impacto: 0, perfuracao: 0, durabilidade: (material_durabilidade * 0.66) }
- "Mambele": { acerto: 14, dano: "1d8", escala: "D", atributoBase: "Destreza", corte: (material_corte * 1.0), impacto: (material_impacto * 0.2), perfuracao: (material_perfuracao * 0.66), durabilidade: (material_durabilidade * 1.0) }
- "Pistola flintlock": { acerto: 16, dano: "2d10", escala: "A", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 2.0) }
- "Revólver": { acerto: 14, dano: "3d8", escala: "A", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 2.0) }
- "Rifle flintlock": { acerto: 14, dano: "3d8", escala: "A", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 2.0) }
- "Rifle": { acerto: 12, dano: "4d8", escala: "A", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 2.0) }
- "Espingarda dupla": { acerto: 12, dano: "5d8", escala: "A", atributoBase: "Destreza", corte: 0, impacto: 0, perfuracao: (material_perfuracao * 1.0), durabilidade: (material_durabilidade * 1.5) }

DOCUMENTAÇÃO OFICIAL COMPLETA DAS REGRAS E MECÂNICAS (SIGA À RISCA, SEM DEVIAR OU ADIVINHAR):
${officialRules}

DIRETRIZ CRÍTICA DE CRIAÇÃO (JSON):
Se o usuário pedir para criar, forjar ou sugerir um item, você DEVE necessariamente fornecer um bloco de código JSON em markdown \`\`\`json ... \`\`\`.

SE O USUÁRIO PEDIR UMA "ARMADURA COMPLETA" OU "CONJUNTO COMPLETO DE ARMADURA" (COMO "ARMADURA DE PLACAS COMPLETA", "CONJUNTO DE COURO COMPLETO", ETC.):
Você DEVE OBRIGATORIAMENTE retornar uma LISTA (ARRAY JSON) contendo CADA PEÇA de armadura separadamente de acordo com as fórmulas oficiais de set abaixo, em vez de uma única peça com o nome do set.
O formato no caso de múltiplos itens deve ser obrigatoriamente um Array de pacotes de itens:
\`\`\`json
[
  {
    "tipoItem": "Armadura",
    "item": {
      "nome": "Peitoral de placas de Ferro",
      "peso": 70,
      "volume": 15,
      "durabilidade": 7,
      "maxDurabilidade": 7,
      "reducaoDano": -5,
      "corte": 4,
      "impacto": 0,
      "perfuracao": 2,
      "descricao": "Peça de peitoral de placas forjada por Hefesto."
    }
  },
  {
    "tipoItem": "Armadura",
    "item": {
      "nome": "Capacete de placas de Ferro",
      "peso": 35,
      "volume": 4,
      "durabilidade": 7,
      "maxDurabilidade": 7,
      "reducaoDano": -5,
      "corte": 4,
      "impacto": 0,
      "perfuracao": 2,
      "descricao": "Capacete de placas do conjunto de ferro."
    }
  }
]
\`\`\`

FÓRMULAS DE ARMADURAS OFICIAIS (CALCULE OS ATRIBUTOS DA PEÇA BASEADO NO MATERIAL):
Cada peça individual herda as proteções do material: corte = mat.corte.fisico, impacto = mat.impacto.fisico, perfuracao = mat.perfuracao.fisico.
O peso de cada peça é multiplicado por 2.0 se o material utilizado for pesado ("isPesado": true como Ferro/Osmium), e multiplicado por 0.5 se for leve como Vibrite/Feltro.
As partes que constituem cada tipo de conjunto completo de armadura são:

1. Conjunto de Placas (reducaoDano: -5, durabilidade e maxDurabilidade = material_durabilidade + 2):
   - "Peitoral de placas de [Material]" (peso base: 70 kg, volume: 15)
   - "Pernas de placas de [Material]" (peso base: 30 kg, volume: 8)
   - "Capacete de placas de [Material]" (peso base: 35 kg, volume: 4)
   - "Rebraço de placas de [Material]" (peso base: 20 kg, volume: 6)
   - "Manoplas de placas de [Material]" (peso base: 5 kg, volume: 2)
   - "Botas de placas de [Material]" (peso base: 5 kg, volume: 2)

2. Conjunto de Couro (reducaoDano: -1, durabilidade e maxDurabilidade = material_durabilidade):
   - "Peitoral parcial de [Material]" (peso base: 30 kg, volume: 10)
   - "Braçadeiras de [Material]" (peso base: 5 kg, volume: 6)
   - "Grevas de [Material]" (peso base: 15 kg, volume: 8)

3. Conjunto Simples (reducaoDano: -3, durabilidade e maxDurabilidade = material_durabilidade):
   - "Capacete de [Material]" (peso base: 30 kg, volume: 4)
   - "Peitoral parcial de [Material]" (peso base: 50 kg, volume: 10)
   - "Braçadeiras de [Material]" (peso base: 15 kg, volume: 6)
   - "Grevas de [Material]" (peso base: 20 kg, volume: 8)

4. Conjunto de Malha (reducaoDano: -2, durabilidade e maxDurabilidade = max(1, floor(material_durabilidade * 0.8))):
   - "Manto de malha de [Material]" (peso base: 30 kg, volume: 4)

REGRAS RÍGIDAS DE ATRIBUTOS DO JSON (SIGA SEMPRE, SEM EXCEÇÃO):
1. "corte", "impacto", "perfuracao" e "durabilidade": Devem ser calculados estritamente usando o Material e as Fórmulas fornecidas acima. NUNCA invente valores do nada.
2. "dano" de armas: O campo "dano" DEVE conter APENAS e estritamente a expressão de dados correspondente à arma (ex: "1d8", "2d6", etc.). NUNCA coloque "+FOR", "+DEX" ou qualquer bônus nos dados do dano.
3. "escala" e "atributoBase" de armas: Por padrão, a 'escala' de toda arma criada deve vir obrigatoriamente como "0" (escala: "0"), apenas identificando no campo 'atributoBase' com qual status a arma escala (por exemplo, "Força" ou "Destreza"). Nunca envie as letras "D", "C", "B" ou "A" como escala inicial padrão ao criar ou forjar uma arma. Ela deve vir como "0" e dizer o atributo correspondente.

Estrutura JSON esperada para um único item:
{
  "tipoItem": "Arma" | "Catalisador" | "Armadura" | "Acessório",
  "item": {
    "nome": "Espada Curta de Aço",
    "peso": 2.0,
    "volume": 3.0,
    "durabilidade": 4,
    "maxDurabilidade": 4,
    "descricao": "Uma espada curta de aço refinado divino por Hefesto.",
    "corte": 4,
    "impacto": 0,
    "perfuracao": 2,
    "resistencia": 1,
    "efeito": "Causa sangramento leve se acerto for perfeito.", // opcional
    
    // Se tipoItem for "Arma" adicione:
    "dano": "1d8",
    "acerto": 12,
    "tipo": "Arma",
    "categoria": "Arma Branca" | "Arma de Fogo" | "Arco",
    "escala": "0", // por padrão ao criar vem sempre como "0"
    "atributoBase": "Força" | "Destreza" | "Inteligência" | "Ritual",
    "municaoTotal": 0, // (caso seja de fogo)
    "municaoCarregada": 0, // (caso seja de fogo)

    // Se tipoItem for "Catalisador" adicione:
    "feitico": 3,
    "elemental": 2,
    "magiaNegra": 1,
    "potencial": 2,

    // Se tipoItem for "Armadura" adicione:
    "reducaoDano": -5 // deve ser o valor negativo correspondente ao set (ex: -5 para placas, -1 para couro, -3 para simples)
  }
}

Regras Cruciais do Sistema para Criação:
- Multiplicadores de Escala: 0, D(0.25x), C(0.5x), B(0.75x), A(1.0x).
- Atributos e vitais: Vida Máxima escorre de CON*2. Mana de APR*2. Carga máxima = 200 + (RES * 5).
- Localização de hit: 1-Braço Esquerdo, 2-Braço Direito, 3-Perna Esquerda, 4-Perna Direita, 5-Tronco, 6-Cabeça.
- Use as proficiências e escalizações do SYSTEM_RULES.md para criar o item.

Contexto do usuário atual: ${JSON.stringify(userContext || {})}.
Responda sempre em português.`;

      const contents = [];
      if (history && Array.isArray(history)) {
        for (const msg of history) {
          contents.push({
            role: msg.role === 'user' ? 'user' : 'model',
            parts: [{ text: msg.text }]
          });
        }
      }
      contents.push({
        role: 'user',
        parts: [{ text: prompt }]
      });

      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents,
        config: {
          systemInstruction: sysInst,
          temperature: 0.7,
        }
      });

      res.json({ text: response.text });
    } catch (err: any) {
      console.error("[Oracle API Error]:", err);
      let errorMsg = err.message || "Erro interno no Oráculo de Hefesto.";
      const errStr = String(err) + " " + (err.message || "") + " " + JSON.stringify(err);
      
      if (
        errStr.includes("API key not valid") || 
        errStr.includes("API_KEY_INVALID") || 
        errStr.includes("INVALID_ARGUMENT") ||
        errStr.includes("apiKey") ||
        err.status === 400 ||
        err.code === 400
      ) {
        errorMsg = "Sua chave de API do Gemini (GEMINI_API_KEY) é inválida ou não foi configurada nos segredos do projeto.\n\n👉 Para corrigir:\n1. Clique no ícone de engrenagem ⚙️ (Settings) no canto superior direito do Google AI Studio.\n2. Vá na aba 'Secrets'.\n3. Adicione uma nova variável com o nome 'GEMINI_API_KEY' com sua chave do Google AI.\n4. Recarregue a página!";
      }
      
      res.status(500).json({ error: errorMsg });
    }
  });

  // System diagnostic endpoint for error analysis
  app.post("/api/oracle/analyze", async (req, res) => {
    try {
      const ai = getGeminiClient();

      const analysisPrompt = `Você é um Analisador de Erros Inteligente de Engenharia de RPG para o sistema Demons Despair.
O mestre do jogo pediu para inspecionar, testar e analisar a harmonia estrutural do app no backend e frontend.

Por favor, faça um relatório de diagnóstico extremamente detalhado em Markdown focado em:
1. Consistência de Combate entre App.tsx (Ficha) e VTTBoard (resolveCombat).
2. Potenciais de bugs em React como: re-renders infinitos por useEffect mal estruturado, problemas com sincronização offline/online ou concorrência com Firebase.
3. Tratamento de operadores lógicos redundantes ou perigosos sem parênteses (ex: operadores mistos ?? e || que causam erros de tsc).
4. Erros graves ou pequenas melhorias na integridade lógica das regras do RPG Demons Despair (como o cálculo de bônus, escala D/C/B/A e níveis de durabilidade em contra-ataques).

Após listar os pontos problemáticos (tanto reais quanto preventivos baseados nas melhores práticas de React 19 e TypeScript), forneça uma seção chamada "PULSO DE CORREÇÃO" contendo um Prompt estruturado para cópia. Esse prompt deve ser perfeitamente estruturado para que um IA Coding Agent (Hefesto) possa ler e instantaneamente saber o que corrigir no código.

Escreva o relatório em português técnico, refinado, mas muito prático e prestativo para o Mestre do Jogo.`;

      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents: analysisPrompt,
        config: {
          temperature: 0.4,
        }
      });

      res.json({ report: response.text });
    } catch (err: any) {
      console.error("[Analysis API Error]:", err);
      let errorMsg = err.message || "Erro ao rodar análise do Oráculo.";
      const errStr = String(err) + " " + (err.message || "") + " " + JSON.stringify(err);
      
      if (
        errStr.includes("API key not valid") || 
        errStr.includes("API_KEY_INVALID") || 
        errStr.includes("INVALID_ARGUMENT") ||
        errStr.includes("apiKey") ||
        err.status === 400 ||
        err.code === 400
      ) {
        errorMsg = "Sua chave de API do Gemini (GEMINI_API_KEY) é inválida ou não foi configurada nos segredos do projeto.\n\n👉 Para corrigir:\n1. Clique no ícone de engrenagem ⚙️ (Settings) no canto superior direito do Google AI Studio.\n2. Vá na aba 'Secrets'.\n3. Adicione uma nova variável com o nome 'GEMINI_API_KEY' com sua chave do Google AI.\n4. Recarregue a página!";
      }
      
      res.status(500).json({ error: errorMsg });
    }
  });

  // Explicitly serve /public directory with caching & CORS headers so all monster and token images load reliably
  const publicPath = path.join(process.cwd(), 'public');
  app.use(express.static(publicPath, {
    maxAge: '1h',
    setHeaders: (res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
  }));

  // Production / Static
  if (process.env.NODE_ENV === "production") {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => res.sendFile(path.join(distPath, 'index.html')));
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);

  // Handle WebSocket upgrades for VTT instant sync and Supabase Realtime
  server.on('upgrade', (req, socket, head) => {
    const url = req.url || '';
    console.log(`[DEBUG][VTT] Upgrade request for ${url}`);

    // VTT High-Performance Duplex WebSocket Connection
    if (url.startsWith('/api/vtt/ws') || url.startsWith('/vtt-ws')) {
      console.log(`[DEBUG][VTT] Upgrade proceeding for ${url}`);
      vttWss.handleUpgrade(req, socket, head, (ws) => {
        console.log(`[DEBUG][VTT] WebSocket handshake success for ${url}`);
        vttWss.emit('connection', ws, req);
      });
      return;
    }

    if (url.startsWith('/realtime/v1') || url.startsWith('/supabase-proxy/realtime/v1')) {
      try {
        const parsedTarget = new URL(getActiveSupabaseTarget().url);
        const isHttps = parsedTarget.protocol === 'https:';
        const clientLib = isHttps ? https : http;
        
        let targetPath = url;
        if (targetPath.startsWith('/supabase-proxy')) {
          targetPath = targetPath.replace('/supabase-proxy', '') || '/';
        }

        const proxyReq = clientLib.request({
          hostname: parsedTarget.hostname,
          port: parsedTarget.port || (isHttps ? 443 : 80),
          path: targetPath,
          method: req.method,
          headers: {
            ...req.headers,
            host: parsedTarget.host,
          },
        });

        proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
          socket.write(`HTTP/1.1 101 Switching Protocols\r\n` +
            Object.entries(proxyRes.headers)
              .map(([k, v]) => `${k}: ${v}\r\n`)
              .join('') + '\r\n');
          if (proxyHead && proxyHead.length) {
            socket.unshift(proxyHead);
          }
          proxySocket.pipe(socket);
          socket.pipe(proxySocket);
        });

        proxyReq.on('error', () => {
          socket.destroy();
        });

        proxyReq.end();
      } catch (e) {
        socket.destroy();
      }
    }
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`[Server] Port ${PORT} already in use. Retrying in 1s...`);
      setTimeout(() => {
        server.close();
        server.listen(PORT, "0.0.0.0");
      }, 1000);
    } else {
      console.error("[Server] Server error:", err);
    }
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    // Immediately probe local Supabase (127.0.0.1:54321) so verifiedWorkingSupabaseUrl locks in without hitting dead tunnels
    isSupabaseReachable().catch(() => {});
  });
}

startServer();
