import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { PublicClientApplication } from '@azure/msal-node';
import {
  ROOT, DATA_DIR, ensureDataDir, readJson, writeJson, pruneByTime,
  stripHtmlLines, classifyBulk, sleep
} from './util.mjs';
import { isOwnSideSender } from './teams-work.mjs';

ensureDataDir();

const CACHE_FILE = path.join(DATA_DIR, 'teams-token.json');
const TEAMS_EVENTS_FILE = path.join(DATA_DIR, 'teams-events.json');
const CHAT_CACHE_FILE = path.join(DATA_DIR, 'teams-chat-cache.json');
const MAIL_EVENTS_FILE = path.join(DATA_DIR, 'graph-mail-events.json');

const CONFIG = readJson(path.join(ROOT, 'config.json'), {});
const CLIENT_ID = CONFIG.teams?.clientId || '14d82eec-204b-4c2f-b7e8-296a70dab67e';
const TENANT = CONFIG.teams?.tenant || 'common';
const AUTHORITY = `https://login.microsoftonline.com/${TENANT}`;
const SCOPES = ['User.Read', 'Mail.Read', 'Chat.Read', 'offline_access'];
const GRAPH = 'https://graph.microsoft.com/v1.0';
const REDIRECT_URI = `http://localhost:${CONFIG.port || 7010}/auth/callback`;
let pendingAuth = null;

const pca = new PublicClientApplication({
  auth: {
    clientId: CLIENT_ID,
    authority: AUTHORITY
  },
  system: {
    loggerOptions: {
      loggerCallback: () => {},
      piiLoggingEnabled: false,
      logLevel: 4
    }
  }
});

const authState = {
  connected: false,
  pending: false,
  info: null,
  account: null,
  error: null,
  clientId: CLIENT_ID
};

let meInfo = null;
let cachedToken = null;
let teamsEvents = readJson(TEAMS_EVENTS_FILE, []);
let graphMailEvents = readJson(MAIL_EVENTS_FILE, []);
let chatCache = new Map(Object.entries(readJson(CHAT_CACHE_FILE, {})));
let syncingTeams = null;
let syncingMail = null;

export const teamsSyncState = { lastSync: null, error: null, running: false };
export const mailSyncState = { lastSync: null, error: null, running: false };

export function getAuthState() {
  return { ...authState };
}

export function getTeamEvents() {
  return teamsEvents;
}

export function getMailEvents() {
  return graphMailEvents;
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, pca.getTokenCache().serialize(), 'utf8');
  } catch {}
}

function loadCache() {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    if (raw && raw.trim()) pca.getTokenCache().deserialize(raw);
  } catch {}
}

function accountInfo(account) {
  if (!account) return null;
  return {
    name: account.name || account.username || '',
    username: account.username || '',
    homeAccountId: account.homeAccountId || '',
    tenantId: account.tenantId || ''
  };
}

export async function initTeams() {
  loadCache();
  try {
    const accounts = await pca.getTokenCache().getAllAccounts();
    if (accounts.length) {
      authState.account = accountInfo(accounts[0]);
      authState.connected = true;
    }
  } catch {}
}

function friendlyAuthError(e) {
  const code = String(e?.errorCode || e?.subError || '');
  const msg = String(e?.errorMessage || e?.message || e);
  if (/AADSTS65001/i.test(code + msg)) {
    return '管理者の同意が必要です。Entra（Azure）でAPIアクセスを承認するか、テナント管理者に依頼してください。';
  }
  if (/AADSTS700016/i.test(code + msg)) {
    return 'clientIdがこのテナントに見つかりません。config.json の teams.clientId を確認してください。';
  }
  if (/AADSTS7000218/i.test(code + msg)) {
    return 'アプリがパブリッククライアントとして設定されていません（Allow public client flows を有効にしてください）。';
  }
  if (/AADSTS50020|AADSTS50059/i.test(code + msg)) {
    return 'このMicrosoftアカウントはテナントに存在しません。Teamsと同じアカウントでサインインしてください。';
  }
  if (/AADSTS70008|expired/i.test(code + msg)) {
    return 'サインインの有効期限が切れました。もう一度接続してください。';
  }
  if (/AADSTS530035/i.test(code + msg)) {
    return 'テナントのセキュリティ既定値によりこの方式のサインインがブロックされました。ブラウザー方式で再試行してください。';
  }
  if (/AADSTS50011/i.test(code + msg)) {
    return 'リダイレクト URI が未登録です。Entra のアプリ登録 → Authentication (Preview) → リダイレクト URI の構成 に http://localhost:7010/auth/callback を追加してください。';
  }
  if (/cancel/i.test(msg)) {
    return '認証がキャンセルされました。';
  }
  return msg.slice(0, 300);
}

async function getToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }
  let accounts = [];
  try {
    accounts = await pca.getTokenCache().getAllAccounts();
  } catch {}
  if (!accounts.length) {
    authState.connected = false;
    return null;
  }
  const preferred = authState.account?.homeAccountId
    ? accounts.find((a) => a.homeAccountId === authState.account.homeAccountId)
    : null;
  const account = preferred || accounts[0];

  try {
    const res = await pca.acquireTokenSilent({ account, scopes: SCOPES });
    const expires = res.expiresOn ? res.expiresOn.getTime() : Date.now() + 3_600_000;
    cachedToken = { token: res.accessToken, expiresAt: expires };
    authState.connected = true;
    authState.error = null;
    authState.account = accountInfo(account);
    saveCache();
    return res.accessToken;
  } catch (e) {
    authState.error = friendlyAuthError(e);
    if (/invalid_grant|interaction_required|consent_required|login_required/i.test(String(e?.errorCode || e?.message))) {
      authState.connected = false;
      cachedToken = null;
    }
    return null;
  }
}

export async function startAuth() {
  if (authState.pending) return authState.info || { pending: true };
  authState.pending = true;
  authState.error = null;
  authState.info = null;

  let resolveInfo;
  const infoPromise = new Promise((resolve) => { resolveInfo = resolve; });
  let settled = false;

  const run = (async () => {
    try {
      const res = await pca.acquireTokenByDeviceCode({
        scopes: SCOPES,
        deviceCodeCallback: (info) => {
          if (settled) return;
          settled = true;
          authState.info = {
            userCode: info.userCode,
            verificationUri: info.verificationUri,
            message: info.message,
            expiresAt: Date.now() + (Number(info.expiresIn) || 900) * 1000
          };
          resolveInfo(authState.info);
        }
      });
      authState.pending = false;
      authState.connected = true;
      authState.error = null;
      authState.account = accountInfo(res.account);
      cachedToken = res.accessToken
        ? { token: res.accessToken, expiresAt: res.expiresOn ? res.expiresOn.getTime() : Date.now() + 3_600_000 }
        : null;
      saveCache();
      return res;
    } catch (e) {
      authState.pending = false;
      authState.connected = false;
      authState.error = friendlyAuthError(e);
      if (!settled) {
        settled = true;
        resolveInfo(null);
      }
      throw e;
    }
  })();
  run.catch(() => {});

  const info = await Promise.race([
    infoPromise,
    sleep(12_000).then(() => null)
  ]);

  if (!info && authState.error) throw new Error(authState.error);
  return authState.info || { pending: true };
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ブラウザー方式（認可コード + PKCE）。デバイスコード方式は
// セキュリティ既定値が有効なテナントで AADSTS530035 によりブロックされるため使わない。
export async function beginBrowserAuth() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const stateParam = b64url(crypto.randomBytes(16));
  const url = await pca.getAuthCodeUrl({
    scopes: SCOPES,
    redirectUri: REDIRECT_URI,
    state: stateParam,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    prompt: 'select_account'
  });
  pendingAuth = { state: stateParam, verifier, createdAt: Date.now() };
  authState.pending = true;
  authState.error = null;
  authState.info = null;
  return { url, state: stateParam };
}

export async function completeBrowserAuth({ code, state: returnedState }) {
  if (!code) throw new Error('サインインがキャンセルされました。');
  if (!pendingAuth || !returnedState || returnedState !== pendingAuth.state) {
    throw new Error('サインインの照合に失敗しました。もう一度「Microsoft にサインイン」からやり直してください。');
  }
  const { verifier } = pendingAuth;
  pendingAuth = null;
  try {
    const res = await pca.acquireTokenByCode({
      code,
      scopes: SCOPES,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier
    });
    authState.pending = false;
    authState.connected = true;
    authState.error = null;
    authState.info = null;
    authState.account = accountInfo(res.account);
    cachedToken = res.accessToken
      ? { token: res.accessToken, expiresAt: res.expiresOn ? res.expiresOn.getTime() : Date.now() + 3_600_000 }
      : null;
    saveCache();
    return accountInfo(res.account);
  } catch (e) {
    authState.pending = false;
    authState.connected = false;
    authState.error = friendlyAuthError(e);
    throw new Error(authState.error);
  }
}

function friendlyGraphError(status, body) {
  if (status === 401) return '認証が切れました。Teamsに再接続してください。';
  if (status === 403) return 'APIのアクセス許可が不足しています（管理者の同意が必要な可能性があります）。';
  if (status === 429) return 'APIの制限に達しました。少し待って再試行します。';
  try {
    const j = JSON.parse(body);
    return `${status}: ${j.error?.message || body}`.slice(0, 300);
  } catch {
    return `${status}: ${String(body).slice(0, 300)}`;
  }
}

async function graph(pathAndQuery, token, attempt = 0) {
  const res = await fetch(GRAPH + pathAndQuery, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    }
  });
  if (res.status === 429 && attempt < 2) {
    const wait = Number(res.headers.get('retry-after') || 2) * 1000;
    await sleep(Math.min(wait, 5000));
    return graph(pathAndQuery, token, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(friendlyGraphError(res.status, body));
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function chatDisplayName(chat, myId, myName) {
  const topic = (chat.topic || '').trim();
  const members = Array.isArray(chat.members) ? chat.members : [];
  const others = members
    .filter((m) => {
      if (m.userId && myId && m.userId === myId) return false;
      if (!m.userId && myName && m.displayName === myName) return false;
      return Boolean(m.displayName);
    })
    .map((m) => m.displayName);
  if (topic) return { name: topic, others };
  if (others.length) return { name: others.join('、'), others };
  const previewName = chat.lastMessagePreview?.from?.user?.displayName;
  return { name: previewName || 'チャット', others: previewName ? [previewName] : [] };
}

export async function syncTeams() {
  if (syncingTeams) return syncingTeams;
  syncingTeams = (async () => {
    teamsSyncState.running = true;
    try {
      const token = await getToken();
      if (!token) return { skipped: true };
      if (!meInfo) {
        meInfo = await graph('/me?$select=id,displayName,userPrincipalName,mail', token);
        authState.account = {
          ...(authState.account || {}),
          name: meInfo.displayName,
          username: meInfo.userPrincipalName,
          mail: meInfo.mail
        };
      }

      const resp = await graph(
        '/me/chats?$top=50&$expand=members',
        token
      );
      const chats = Array.isArray(resp.value) ? resp.value : [];
      if (!(chatCache instanceof Map)) chatCache = new Map();
      // 月末の月次台帳（1日〜末日）を作れるよう、取得・保持期間は40日以上確保する
      const cutoff = Date.now() - 40 * 864e5;

      // lastMessagePreview / lastUpdatedDateTime は実メッセージより古いことがあるため、
      // 各チャットの最新メッセージIDで更新有無を判定する（取得は読み取りのみ）
      let changed = false;
      let fetchedChats = 0;
      for (const chat of chats.slice(0, 50)) {
        let first;
        try {
          first = await graph(`/chats/${encodeURIComponent(chat.id)}/messages?$top=50`, token);
        } catch (e) {
          if (e.status === 403 || e.status === 404) continue;
          throw e;
        }
        const firstVals = Array.isArray(first.value) ? first.value : [];
        const newest = firstVals.find((m) => !m.messageType || m.messageType === 'message') || firstVals[0];
        const newestId = newest?.id || '';
        const newestTime = Date.parse(newest?.createdDateTime || '') || 0;
        const cached = chatCache.get(chat.id);
        if (!newestId || (cached && cached.newestId === newestId)) continue;

        // 前回の最新位置（または21日前）まで遡って取得する
        const floor = Math.max(cutoff, (cached?.newestTime || 0) - 60_000);
        const vals = [...firstVals];
        let nextLink = first['@odata.nextLink'] || '';
        let page = 0;
        while (nextLink && page < 4) {
          const oldest = Date.parse(vals[vals.length - 1]?.createdDateTime || '') || 0;
          if (oldest && oldest <= floor) break;
          let r;
          try {
            r = await graph(nextLink.startsWith(GRAPH) ? nextLink.slice(GRAPH.length) : nextLink, token);
          } catch (e) {
            if (e.status === 403 || e.status === 404) break;
            throw e;
          }
          vals.push(...(Array.isArray(r.value) ? r.value : []));
          nextLink = r['@odata.nextLink'] || '';
          page++;
          await sleep(120);
        }

        const meta = chatDisplayName(chat, meInfo.id, meInfo.displayName);
        const fresh = [];
        for (const m of vals) {
          if (m.messageType && m.messageType !== 'message') continue;
          const time = Date.parse(m.createdDateTime || '');
          if (!Number.isFinite(time) || time < cutoff) continue;
          const fromId = m.from?.user?.id || '';
          const fromName = m.from?.user?.displayName || '';
          // 自分と同じアカウント＋社内メンバー（周 媛媛・葛 琦）は送信側、それ以外は先方
          const dir = (fromId && fromId === meInfo.id) || isOwnSideSender(fromName) ? 'out' : 'in';
          fresh.push({
            id: m.id,
            chatId: chat.id,
            chatName: meta.name,
            members: meta.others,
            dir,
            time,
            from: fromName || (dir === 'out' ? '自分' : ''),
            preview: stripHtmlLines(m.body?.content || '').slice(0, 1200)
          });
        }
        if (fresh.length) {
          const byId = new Map(teamsEvents.map((e) => [e.id, e]));
          for (const e of fresh) byId.set(e.id, e);
          teamsEvents = pruneByTime([...byId.values()], 'time', Date.now() - 45 * 864e5)
            .sort((a, b) => b.time - a.time);
          changed = true;
        }
        chatCache.set(chat.id, { newestId, newestTime });
        fetchedChats++;
        await sleep(120);
      }

      if (changed) {
        writeJson(TEAMS_EVENTS_FILE, teamsEvents);
        writeJson(CHAT_CACHE_FILE, Object.fromEntries(chatCache));
      }

      teamsSyncState.lastSync = Date.now();
      teamsSyncState.error = null;
      return { chats: chats.length, updated: fetchedChats };
    } catch (e) {
      teamsSyncState.error = String(e?.message || e).slice(0, 300);
      if (e.status === 401) {
        authState.connected = false;
        cachedToken = null;
      }
      return { error: teamsSyncState.error };
    } finally {
      teamsSyncState.running = false;
      syncingTeams = null;
    }
  })();
  return syncingTeams;
}

function graphMailEvent(m, folder, account) {
  const isIn = folder === 'inbox';
  const addr = m.from?.emailAddress || {};
  const time = Date.parse(isIn ? m.receivedDateTime : m.sentDateTime) || Date.now();
  const subject = m.subject || '(件名なし)';
  return {
    id: `g|${m.id}`,
    src: 'graph',
    account,
    accountLabel: account,
    folder,
    time,
    subject,
    topic: subject,
    fromName: isIn ? (addr.name || addr.address || '') : '自分',
    fromEmail: addr.address || '',
    toName: m.toRecipients?.[0]?.emailAddress?.name || '',
    preview: String(m.bodyPreview || '').replace(/\s+/g, ' ').trim().slice(0, 280),
    bulk: isIn && classifyBulk(addr.address, addr.name, subject),
    unread: isIn && !m.isRead,
    webLink: m.webLink || '',
    convKey: `g|${m.conversationId || subject}`
  };
}

export async function syncMail() {
  if (syncingMail) return syncingMail;
  syncingMail = (async () => {
    mailSyncState.running = true;
    try {
      const token = await getToken();
      if (!token) return { skipped: true };
      if (!meInfo) {
        meInfo = await graph('/me?$select=id,displayName,userPrincipalName,mail', token);
      }
      const account = meInfo.mail || meInfo.userPrincipalName || '';
      const since = new Date(Date.now() - 21 * 864e5).toISOString();

      const inbox = await graph(
        `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}` +
        `&$top=150&$orderby=${encodeURIComponent('receivedDateTime desc')}` +
        '&$select=id,conversationId,subject,from,receivedDateTime,bodyPreview,isRead,webLink',
        token
      );
      const sent = await graph(
        `/me/mailFolders/sentitems/messages?$filter=${encodeURIComponent(`sentDateTime ge ${since}`)}` +
        `&$top=100&$orderby=${encodeURIComponent('sentDateTime desc')}` +
        '&$select=id,conversationId,subject,from,toRecipients,sentDateTime,bodyPreview,webLink',
        token
      );

      const fresh = [];
      for (const m of Array.isArray(inbox.value) ? inbox.value : []) fresh.push(graphMailEvent(m, 'inbox', account));
      for (const m of Array.isArray(sent.value) ? sent.value : []) fresh.push(graphMailEvent(m, 'sent', account));

      const map = new Map(graphMailEvents.map((e) => [e.id, e]));
      for (const e of fresh) map.set(e.id, e);
      graphMailEvents = pruneByTime([...map.values()], 'time', Date.now() - 30 * 864e5)
        .sort((a, b) => b.time - a.time);
      writeJson(MAIL_EVENTS_FILE, graphMailEvents);

      mailSyncState.lastSync = Date.now();
      mailSyncState.error = null;
      return { count: fresh.length };
    } catch (e) {
      mailSyncState.error = String(e?.message || e).slice(0, 300);
      if (e.status === 401) {
        authState.connected = false;
        cachedToken = null;
      }
      return { error: mailSyncState.error };
    } finally {
      mailSyncState.running = false;
      syncingMail = null;
    }
  })();
  return syncingMail;
}

export function getMe() {
  return meInfo;
}
