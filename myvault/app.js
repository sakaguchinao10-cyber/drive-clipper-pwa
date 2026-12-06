// マイ保管庫 MyVault v1 — ①写真・動画 ②クリップ ③日経 ＋ 閲覧
// 依存: DOMPurify, marked, MediaDate（すべて同一オリジン）。Google Identity Services（トークン取得のみ）
'use strict';

const CFG = {
  VERSION: '1.1.1',
  CLIENT_ID: '548818324610-44ncv651psd7j0i7epflh4avouve56dk.apps.googleusercontent.com',
  SCOPES: {
    file: 'https://www.googleapis.com/auth/drive.file',
    readonly: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
    full: 'https://www.googleapis.com/auth/drive',
  },
  ROOT: 'マイ保管庫_MyVault',
  MEDIA: '01_写真動画_Media',
  CLIPS: '02_クリップ_Clips',
  NIKKEI: '03_日経_Nikkei',
  EVERNOTE: '90_Evernote移行_Evernote',
  LEGACY: 'WebClips',            // 旧 DriveClipper の保存先（同じGCPプロジェクトなので見える）
  SMALL_MAX: 5 * 1024 * 1024,    // これ以下は一括アップロード
  CHUNK: 8 * 1024 * 1024,        // 分割アップロードの単位（256KBの倍数）
  BLOB_IMG_MAX: 25 * 1024 * 1024,
  BLOB_VIDEO_MAX: 100 * 1024 * 1024,
};
const API = 'https://www.googleapis.com/drive/v3/';
const UP = 'https://www.googleapis.com/upload/drive/v3/';
const FOLDER = 'application/vnd.google-apps.folder';

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem('mv_' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mv_' + k, JSON.stringify(v)); } catch { /* 保存できなくても動作は続ける */ } },
};

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast on' + (err ? ' err' : '');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.className = 'toast', err ? 6000 : 3000);
}
function ymd(d = new Date()) { return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`; }
function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset(), s = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${s}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
function safeName(s, max = 60) {
  return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function appBase() { return location.origin + location.pathname.replace(/index\.html$/, ''); }

// ===================== 認証（トークンはメモリ内のみ） =====================
const Auth = {
  token: null, exp: 0, client: null, waiters: null,
  scopeMode() { return LS.get('scope', 'file'); },
  valid() { return this.token && Date.now() < this.exp - 60000; },
  async gis() {
    for (let i = 0; i < 100 && !(window.google && google.accounts && google.accounts.oauth2); i++) await new Promise(r => setTimeout(r, 100));
    if (!(window.google && google.accounts && google.accounts.oauth2)) throw new Error('Googleのログイン部品を読み込めませんでした。通信状況を確認してください。');
  },
  async login() {
    await this.gis();
    if (!this.client) {
      this.client = google.accounts.oauth2.initTokenClient({
        client_id: CFG.CLIENT_ID,
        scope: CFG.SCOPES[this.scopeMode()] || CFG.SCOPES.file,
        callback: r => {
          const w = this.waiters; this.waiters = null;
          if (r && r.access_token) {
            this.token = r.access_token; this.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
            w && w.res();
          } else w && w.rej(new Error((r && r.error) || 'ログインできませんでした'));
        },
        error_callback: e => { const w = this.waiters; this.waiters = null; w && w.rej(new Error(e && e.type === 'popup_closed' ? 'ログインが中断されました' : 'ログインできませんでした')); },
      });
    }
    return new Promise((res, rej) => {
      this.waiters = { res, rej };
      const hint = LS.get('email', '');
      this.client.requestAccessToken(hint ? { login_hint: hint } : {});
    });
  },
  drop() { this.token = null; this.exp = 0; },
};
class NeedLogin extends Error {}

async function gfetch(url, opts = {}) {
  if (!Auth.valid()) { Auth.drop(); throw new NeedLogin('ログインの有効期限が切れました'); }
  const headers = Object.assign({}, opts.headers, { Authorization: 'Bearer ' + Auth.token });
  const r = await fetch(url, Object.assign({}, opts, { headers }));
  if (r.status === 401) { Auth.drop(); throw new NeedLogin('ログインの有効期限が切れました'); }
  if (!r.ok && r.status !== 308) {
    let msg = r.status + ' ' + r.statusText;
    try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch { /* 本文なし */ }
    throw new Error('Drive エラー: ' + msg);
  }
  return r;
}

// ===================== Drive 操作 =====================
const qs = o => new URLSearchParams(o).toString();
const qEsc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const Drive = {
  pathCache: new Map(),
  async list(q, fields = 'files(id,name,mimeType,modifiedTime,size,parents),nextPageToken', extra = {}) {
    const out = []; let pageToken;
    do {
      const r = await gfetch(API + 'files?' + qs(Object.assign({ q, fields, pageSize: 1000, spaces: 'drive', orderBy: 'folder,name desc' }, pageToken ? { pageToken } : {}, extra)));
      const j = await r.json(); out.push(...(j.files || [])); pageToken = j.nextPageToken;
    } while (pageToken);
    return out;
  },
  async children(id) { return this.list(`'${qEsc(id)}' in parents and trashed=false`); },
  async findFolder(name, parent) {
    const f = await this.list(`name='${qEsc(name)}' and '${qEsc(parent)}' in parents and mimeType='${FOLDER}' and trashed=false`, 'files(id,name)');
    return f[0] ? f[0].id : null;
  },
  async createFolder(name, parent) {
    const r = await gfetch(API + 'files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent], appProperties: { app: 'MyVault' } }) });
    return (await r.json()).id;
  },
  // ['マイ保管庫_MyVault','01_…','2026'] のようなパスを（無ければ作って）ID にする。同時実行でも重複作成しない
  ensurePath(parts) {
    let p = Promise.resolve('root'), key = '';
    for (const name of parts) {
      const parentP = p; key += '/' + name; const k = key;
      if (!this.pathCache.has(k)) {
        const prom = parentP.then(async parent => (await this.findFolder(name, parent)) || this.createFolder(name, parent));
        prom.catch(() => this.pathCache.delete(k));
        this.pathCache.set(k, prom);
      }
      p = this.pathCache.get(k);
    }
    return p;
  },
  async get(id, fields = 'id,name,mimeType,size,parents,modifiedTime,webViewLink,description') {
    return (await gfetch(API + 'files/' + encodeURIComponent(id) + '?' + qs({ fields }))).json();
  },
  async media(id) { return gfetch(API + 'files/' + encodeURIComponent(id) + '?alt=media'); },
  async upload(blob, meta, onProgress) {
    meta = Object.assign({ appProperties: { app: 'MyVault' } }, meta);
    const type = blob.type || 'application/octet-stream';
    if (blob.size <= CFG.SMALL_MAX) {
      const b = 'mv' + Math.random().toString(36).slice(2);
      const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`, JSON.stringify(meta),
        `\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`, blob, `\r\n--${b}--`]);
      const r = await gfetch(UP + 'files?uploadType=multipart&fields=id,name,parents', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
      onProgress && onProgress(1);
      return r.json();
    }
    // 大きなファイルは分割（resumable）アップロード。途中で失敗しても続きから再送する
    const init = await gfetch(UP + 'files?uploadType=resumable&fields=id,name,parents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(blob.size) },
      body: JSON.stringify(meta),
    });
    const session = init.headers.get('Location');
    if (!session) throw new Error('分割アップロードを開始できませんでした');
    let pos = 0, tries = 0;
    while (pos < blob.size) {
      const end = Math.min(pos + CFG.CHUNK, blob.size);
      let r;
      try {
        r = await gfetch(session, { method: 'PUT', headers: { 'Content-Range': `bytes ${pos}-${end - 1}/${blob.size}` }, body: blob.slice(pos, end) });
      } catch (e) {
        if (e instanceof NeedLogin || ++tries > 4) throw e;
        await new Promise(res => setTimeout(res, 1000 * 2 ** tries));
        const st = await gfetch(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${blob.size}` } });
        if (st.status !== 308) return st.json();
        const rg = st.headers.get('Range'); pos = rg ? Number(rg.split('-')[1]) + 1 : 0;
        continue;
      }
      tries = 0;
      if (r.status === 308) { const rg = r.headers.get('Range'); pos = rg ? Number(rg.split('-')[1]) + 1 : end; }
      else { onProgress && onProgress(1); return r.json(); }
      onProgress && onProgress(pos / blob.size);
      Idle.touch();
    }
    throw new Error('アップロードが完了しませんでした');
  },
  async uniqueName(folderId, name, taken) {
    if (!taken.has(folderId)) taken.set(folderId, new Set((await this.children(folderId)).map(f => f.name)));
    const set = taken.get(folderId);
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    let n = name, i = 2;
    while (set.has(n)) n = `${base}_${i++}${ext}`;
    set.add(n);
    return n;
  },
};

function addRecent(item) {
  const r = LS.get('recent', []).filter(x => x.id !== item.id);
  r.unshift(Object.assign({ at: Date.now() }, item));
  LS.set('recent', r.slice(0, 20));
}

// ===================== 自動ロック =====================
const Idle = {
  last: Date.now(), timer: null,
  touch() { this.last = Date.now(); },
  minutes() { return Math.min(120, Math.max(1, Number(LS.get('idle', 15)) || 15)); },
  start() {
    ['pointerdown', 'keydown', 'scroll'].forEach(ev => addEventListener(ev, () => this.touch(), { passive: true }));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.check(); });
    clearInterval(this.timer); this.timer = setInterval(() => this.check(), 20000);
  },
  check() { if (Auth.token && Date.now() - this.last > this.minutes() * 60000) lock('しばらく操作がなかったためロックしました'); },
};

// ===================== 画面切り替え =====================
let booted = false;
function showLock(msg) {
  $('#lock').hidden = false; $('#main').hidden = true; $('#btnLock').hidden = true;
  $('#lockMsg').textContent = msg || '';
}
function lock(msg) {
  Auth.drop(); Viewer.clear(); Drive.pathCache.clear();
  $('#who').textContent = '';
  showLock(msg);
}
async function onLogin() {
  $('#lockMsg').textContent = '';
  try {
    await Auth.login();
  } catch (e) { $('#lockMsg').textContent = e.message; return; }
  Idle.touch();
  $('#lock').hidden = true; $('#main').hidden = false; $('#btnLock').hidden = false;
  gfetch(API + 'about?fields=user(emailAddress)').then(r => r.json()).then(j => {
    const em = j.user && j.user.emailAddress; if (em) { $('#who').textContent = em; LS.set('email', em); }
  }).catch(() => {});
  if (!booted) { booted = true; route(); }
  else toast('ログインしました。続きの操作をどうぞ');
}
function handleErr(e) {
  if (e instanceof NeedLogin) { showLock(e.message + '。ログインすると入力内容はそのまま続けられます'); return; }
  console.error(e);
  toast(e.message || String(e), true);
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [page, query] = h.split('?');
  return { page: page || 'home', params: new URLSearchParams(query || '') };
}
async function route() {
  if (!Auth.token) return;
  const { page, params } = parseHash();
  const pages = ['home', 'media', 'clip', 'browse', 'settings', 'share', 'evernote'];
  const p = pages.includes(page) ? page : 'home';
  $$('section[data-page]').forEach(s => s.classList.toggle('on', s.dataset.page === (p === 'share' ? 'clip' : p)));
  window.scrollTo(0, 0);
  try {
    if (p === 'home') renderHome();
    else if (p === 'media') Media.enter();
    else if (p === 'clip') await Clip.enter(params);
    else if (p === 'browse') await Browse.enter(params);
    else if (p === 'settings') Settings.enter();
    else if (p === 'evernote') await Evernote.enter();
    else if (p === 'share') await Share.receive();
  } catch (e) { handleErr(e); }
}

function renderHome() {
  const r = LS.get('recent', []);
  $('#recent').innerHTML = r.length ? r.map(x =>
    `<li><a href="#/browse?id=${encodeURIComponent(x.parent || '')}&f=${encodeURIComponent(x.id)}"><span class="ico">${x.kind === 'media' ? '🖼' : x.kind === 'nikkei' ? '📰' : '🔖'}</span><span class="nm">${esc(x.name)}</span><span class="sub">${new Date(x.at).toLocaleDateString('ja-JP')}</span></a></li>`).join('')
    : '<li><span class="empty">まだありません</span></li>';
}

// ===================== ① 写真・動画 =====================
const Media = {
  items: [],
  entered: false,
  enter() {
    if (this.entered) return; this.entered = true;
    const inp = $('#mediaInput'), drop = $('#drop');
    inp.addEventListener('change', () => { this.add(inp.files); inp.value = ''; });
    $('#mediaCamera').addEventListener('change', e => e.target.checked ? inp.setAttribute('capture', 'environment') : inp.removeAttribute('capture'));
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => this.add(e.dataTransfer.files));
    $('#mediaUpload').addEventListener('click', () => this.upload().catch(handleErr));
    $('#mediaClear').addEventListener('click', () => { if (this.busy) return; this.items = []; this.render(); });
  },
  async add(fileList) {
    const files = Array.from(fileList || []).filter(f => /^(image|video)\//.test(f.type) || /\.(heic|heif|jpe?g|png|gif|webp|mov|mp4|m4v|3gp)$/i.test(f.name));
    for (const file of files) {
      const st = await MediaDate.captureStamp(file, { trustFileTime: IS_IOS });
      const ext = MediaDate.normalizeExt(file);
      this.items.push({ file, stamp: st.stamp, source: st.source, estimated: st.estimated, name: `${st.stamp}${st.estimated ? '_日時推定' : ''}.${ext}`, status: 'wait' });
    }
    if (fileList && fileList.length && !files.length) toast('写真・動画のファイルを選んでください', true);
    this.render();
  },
  render() {
    const tb = $('#mediaTbl tbody');
    $('#mediaTbl').hidden = !this.items.length;
    const lbl = { wait: '待機', up: '✓ 保存済み', err: '× 失敗' };
    tb.innerHTML = this.items.map((it, i) => `<tr><td>${esc(it.file.name)}</td><td class="${it.estimated ? 'est' : ''}">${esc(it.final || it.name)}</td><td id="ms${i}" class="${it.status === 'up' ? 'ok' : it.status === 'err' ? 'ng' : ''}">${it.pct != null && it.status === 'wait' ? Math.round(it.pct * 100) + '%' : lbl[it.status]}</td></tr>`).join('');
    const waiting = this.items.filter(i => i.status !== 'up').length;
    $('#mediaUpload').disabled = !waiting;
    const est = this.items.filter(i => i.estimated && i.status !== 'up').length;
    $('#mediaNote').textContent = est ? `撮影日時が読めなかったファイルが ${est} 件あります（更新日時で命名します）。` : '';
  },
  async upload() {
    const btn = $('#mediaUpload'); btn.disabled = true; this.busy = true;
    const taken = new Map(); let ok = 0, ng = 0;
    try {
      for (let i = 0; i < this.items.length; i++) {
        const it = this.items[i]; if (it.status === 'up') continue;
        try {
          const y = it.stamp.slice(0, 4), m = it.stamp.slice(4, 6);
          const folder = await Drive.ensurePath([CFG.ROOT, CFG.MEDIA, y, `${y}-${m}`]);
          it.final = await Drive.uniqueName(folder, it.name, taken);
          const cell = () => $('#ms' + i);
          const f = await Drive.upload(it.file, {
            name: it.final, parents: [folder],
            description: `元のファイル名: ${it.file.name} / 日時の根拠: ${{ exif: 'EXIF', quicktime: '動画メタデータ', mvhd: '動画メタデータ(UTC)', 'file-ios': 'ファイル日時（iPhone/iPad）', file: '更新日時（推定）' }[it.source]}`,
            appProperties: { app: 'MyVault', kind: 'media', original: it.file.name.slice(0, 100) },
          }, p => { it.pct = p; const c = cell(); if (c) c.textContent = Math.round(p * 100) + '%'; });
          it.status = 'up'; ok++;
          addRecent({ id: f.id, name: it.final, parent: folder, kind: 'media' });
        } catch (e) {
          if (e instanceof NeedLogin) throw e;
          it.status = 'err'; ng++; console.error(e);
        }
        this.render();
      }
      toast(ng ? `${ok} 件保存、${ng} 件失敗しました（もう一度「Drive に保存」で再送できます）` : `${ok} 件を保存しました`, !!ng);
    } finally { this.busy = false; this.render(); }
  },
};

// ===================== ②③ クリップ =====================
const NIKKEI_RE = /^https?:\/\/([a-z0-9-]+\.)*nikkei\.com(\/|$)/i;
const Clip = {
  files: [], entered: false,
  enter: async function (params) {
    if (!this.entered) {
      this.entered = true;
      $('#cFiles').addEventListener('change', e => { this.addFiles(e.target.files); e.target.value = ''; });
      $('#cNikkei').addEventListener('change', () => this.mode());
      ['#cTitle', '#cUrl'].forEach(s => $(s).addEventListener('input', () => { if (s === '#cUrl') this.autoNikkei(); this.preview(); }));
      $('#cNewFolder').addEventListener('click', () => this.newFolder().catch(handleErr));
      $('#cFolder').addEventListener('change', () => { LS.set('lastFolder', $('#cFolder').value); this.preview(); });
      $('#clipForm').addEventListener('submit', e => { e.preventDefault(); this.save().catch(handleErr); });
    }
    if (params && params.toString()) this.fill(params);
    else if (!this.dirty()) this.reset(false);
    await this.loadFolders();
    this.mode();
  },
  dirty() { return ['#cUrl', '#cTitle', '#cText', '#cMemo'].some(s => $(s).value.trim()) || this.files.length; },
  reset(nikkei) {
    ['#cUrl', '#cTitle', '#cText', '#cMemo'].forEach(s => $(s).value = '');
    this.files = []; this.renderFiles();
    $('#cNikkei').checked = !!nikkei;
  },
  // 共有で渡された値を振り分ける（url / title / text / shared=まとめて）
  fill(p) {
    this.reset(p.get('nikkei') === '1');
    let url = (p.get('url') || '').trim(), title = (p.get('title') || '').trim(), text = (p.get('text') || '').trim();
    const shared = (p.get('shared') || '').trim();
    if (shared) text = text ? text + '\n' + shared : shared;
    const found = text.match(/https?:\/\/[^\s<>"'）)」]+/);
    if (!url && found) url = found[0];
    if (url && text) text = text.replace(url, '').trim();
    if (!title && text) { const first = text.split('\n')[0].trim(); if (first.length <= 120) { title = first; text = text.slice(first.length).trim(); } }
    $('#cUrl').value = url; $('#cTitle').value = title; $('#cText').value = text;
    this.autoNikkei();
  },
  autoNikkei() { if (NIKKEI_RE.test($('#cUrl').value.trim())) { $('#cNikkei').checked = true; this.mode(); } },
  mode() {
    const n = $('#cNikkei').checked;
    $('#clipTitle').textContent = n ? '③ 日経クリップ' : '② クリップ';
    $('#cFolderWrap').hidden = n;
    this.preview();
  },
  cleanTitle(t) {
    return String(t || '').replace(/\s*[|｜:：\-–—]\s*日本経済新聞.*$/, '').replace(/^日本経済新聞\s*[|｜:：\-–—]\s*/, '').trim();
  },
  baseName() {
    const n = $('#cNikkei').checked;
    const t = safeName(n ? this.cleanTitle($('#cTitle').value) : $('#cTitle').value, 50) || (n ? '' : '無題');
    return n ? `日経新聞_${ymd()}${t ? '_' + t : ''}` : `${ymd()}_${t}`;
  },
  preview() {
    const n = $('#cNikkei').checked;
    const folder = n ? `${CFG.NIKKEI} / ${new Date().getFullYear()}` : `${CFG.CLIPS}${$('#cFolder').value ? ' / ' + $('#cFolder').selectedOptions[0].textContent : ''}`;
    $('#cName').textContent = `保存名: ${this.baseName()}.md　（${folder}）`;
  },
  async loadFolders() {
    const clips = await Drive.ensurePath([CFG.ROOT, CFG.CLIPS]);
    const subs = (await Drive.children(clips)).filter(f => f.mimeType === FOLDER).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    const last = LS.get('lastFolder', '');
    $('#cFolder').innerHTML = `<option value="">（クリップ直下）</option>` + subs.map(f => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
    if (subs.some(f => f.id === last)) $('#cFolder').value = last;
    this.preview();
  },
  async newFolder() {
    const name = safeName(prompt('新しいフォルダ名（02_クリップ_Clips の中に作ります）') || '', 40);
    if (!name) return;
    const id = await Drive.ensurePath([CFG.ROOT, CFG.CLIPS, name]);
    LS.set('lastFolder', id);
    await this.loadFolders();
    toast(`フォルダ「${name}」を作りました`);
  },
  addFiles(list) { this.files.push(...Array.from(list || [])); this.renderFiles(); },
  renderFiles() { $('#cFileList').innerHTML = this.files.map(f => `<li>${esc(f.name || '画像')}</li>`).join(''); },
  async save() {
    const url = $('#cUrl').value.trim(), title = $('#cTitle').value.trim(), text = $('#cText').value.trim(), memo = $('#cMemo').value.trim();
    if (!url && !title && !text && !memo && !this.files.length) { toast('保存する内容がありません', true); return; }
    if (url && !/^https?:\/\//i.test(url)) { toast('URL は http(s):// で始まるものを入力してください', true); return; }
    const btn = $('#cSave'); btn.disabled = true; btn.textContent = '保存中…';
    try {
      const nikkei = $('#cNikkei').checked;
      const folder = nikkei ? await Drive.ensurePath([CFG.ROOT, CFG.NIKKEI, String(new Date().getFullYear())])
        : ($('#cFolder').value || await Drive.ensurePath([CFG.ROOT, CFG.CLIPS]));
      const taken = new Map();
      const mdName = await Drive.uniqueName(folder, this.baseName() + '.md', taken);
      const base = mdName.replace(/\.md$/, '');
      const links = [];
      for (let i = 0; i < this.files.length; i++) {
        const f = this.files[i];
        const ext = MediaDate.normalizeExt(f);
        const an = await Drive.uniqueName(folder, `${base}_${i + 1}.${ext}`, taken);
        await Drive.upload(f, { name: an, parents: [folder], appProperties: { app: 'MyVault', kind: 'attachment', note: mdName.slice(0, 100) } });
        links.push(/^image\//.test(f.type) ? `![${an}](${encodeURIComponent(an)})` : `[${an}](${encodeURIComponent(an)})`);
      }
      const shownTitle = (nikkei ? this.cleanTitle(title) : title) || (nikkei ? '日経新聞' : '無題');
      const yq = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ') + '"';
      const md = ['---', `title: ${yq(shownTitle)}`, `url: ${yq(url)}`, `source: ${yq(nikkei ? '日経新聞' : 'Web')}`, `created: ${yq(isoLocal())}`, 'tags: []', 'app: "MyVault"', '---', '',
        `# ${shownTitle}`, '', url ? `<${url}>` : '', '',
        text ? text.split('\n').map(l => '> ' + l).join('\n') : '', '',
        memo ? '## メモ\n\n' + memo : '', '',
        links.join('\n\n'), ''].join('\n').replace(/\n{3,}/g, '\n\n');
      const f = await Drive.upload(new Blob([md], { type: 'text/markdown' }), { name: mdName, parents: [folder], mimeType: 'text/markdown', appProperties: { app: 'MyVault', kind: nikkei ? 'nikkei' : 'clip' } });
      addRecent({ id: f.id, name: mdName, parent: folder, kind: nikkei ? 'nikkei' : 'clip' });
      this.reset(false);
      toast(`「${mdName}」を保存しました`);
      location.hash = '#/';
    } finally { btn.disabled = false; btn.textContent = '保存'; }
  },
};

// ===================== 共有の受け取り（Android: Service Worker 経由） =====================
const Share = {
  async receive() {
    const cache = await caches.open('mv-share');
    const metaRes = await cache.match(new URL('./share/meta', location.href).href);
    if (!metaRes) { location.replace('#/clip'); return; }
    const meta = await metaRes.json();
    const files = [];
    for (const f of meta.files || []) {
      const r = await cache.match(new URL('./share/' + f.key, location.href).href);
      if (r) files.push(new File([await r.blob()], f.name || 'shared', { type: f.type || '', lastModified: f.lastModified || Date.now() }));
    }
    for (const k of await cache.keys()) await cache.delete(k);
    const textAll = [meta.title, meta.text, meta.url].join(' ');
    const hasUrl = /https?:\/\//.test(textAll);
    if (!hasUrl && files.length && files.every(f => /^(image|video)\//.test(f.type))) {
      history.replaceState(null, '', '#/media');
      $$('section[data-page]').forEach(s => s.classList.toggle('on', s.dataset.page === 'media'));
      Media.enter(); await Media.add(files);
      return;
    }
    const p = new URLSearchParams();
    if (meta.url) p.set('url', meta.url); if (meta.title) p.set('title', meta.title); if (meta.text) p.set('text', meta.text);
    history.replaceState(null, '', '#/clip');
    await Clip.enter(p);
    Clip.addFiles(files);
  },
};

// ===================== 閲覧 =====================
const Viewer = {
  urls: [],
  clear() { this.urls.forEach(u => URL.revokeObjectURL(u)); this.urls = []; const v = $('#viewer'); if (v) { v.innerHTML = ''; v.hidden = true; } },
  blobUrl(blob) { const u = URL.createObjectURL(blob); this.urls.push(u); return u; },
};
DOMPurify.addHook('afterSanitizeAttributes', n => {
  if (n.tagName === 'A' && n.getAttribute('href')) { n.setAttribute('target', '_blank'); n.setAttribute('rel', 'noopener noreferrer'); }
});
const Browse = {
  async enter(params) {
    const id = params.get('id'), fid = params.get('f');
    Viewer.clear();
    let folderId = id, items;
    if (!folderId) {
      folderId = await Drive.ensurePath([CFG.ROOT]);
      items = await Drive.children(folderId);
      const legacy = await Drive.findFolder(CFG.LEGACY, 'root').catch(() => null);
      if (legacy) items.push({ id: legacy, name: CFG.LEGACY + '（旧DriveClipper）', mimeType: FOLDER });
      $('#crumbs').innerHTML = '<b>トップ</b>';
    } else {
      items = await Drive.children(folderId);
      await this.crumbs(folderId);
    }
    this.items = items; this.folderId = folderId;
    const folders = items.filter(f => f.mimeType === FOLDER).sort((a, b) => /^\d+$/.test(a.name) && /^\d+$/.test(b.name) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name, 'ja'));
    const files = items.filter(f => f.mimeType !== FOLDER).sort((a, b) => b.name.localeCompare(a.name, 'ja'));
    const ico = f => f.mimeType === FOLDER ? '📁' : /^image\//.test(f.mimeType) ? '🖼' : /^video\//.test(f.mimeType) ? '🎬' : /pdf/.test(f.mimeType) ? '📄' : /\.md$/.test(f.name) ? (f.name.startsWith('日経新聞_') ? '📰' : '🔖') : '📎';
    const size = f => f.size ? (f.size > 1048576 ? (f.size / 1048576).toFixed(1) + 'MB' : Math.ceil(f.size / 1024) + 'KB') : '';
    $('#blist').innerHTML = [...folders, ...files].map(f => f.mimeType === FOLDER
      ? `<li><a href="#/browse?id=${encodeURIComponent(f.id)}"><span class="ico">📁</span><span class="nm">${esc(f.name)}</span></a></li>`
      : `<li class="${f.id === fid ? 'sel' : ''}"><a href="#/browse?id=${encodeURIComponent(folderId)}&f=${encodeURIComponent(f.id)}"><span class="ico">${ico(f)}</span><span class="nm">${esc(f.name)}</span><span class="sub">${size(f)}</span></a></li>`).join('')
      || '<li><span class="empty">空のフォルダです</span></li>';
    $('.browse').classList.toggle('split', !!fid);
    if (fid) await this.show(fid);
  },
  async crumbs(id) {
    const chain = [];
    let cur = id;
    for (let i = 0; i < 8 && cur; i++) {
      let f; try { f = await Drive.get(cur, 'id,name,parents'); } catch (e) { if (e instanceof NeedLogin) throw e; break; }
      chain.unshift(f);
      if (f.name === CFG.ROOT || f.name === CFG.LEGACY) break;
      cur = f.parents && f.parents[0];
    }
    $('#crumbs').innerHTML = '<a href="#/browse">トップ</a>' + chain.map((f, i) => ' › ' + (i === chain.length - 1 ? `<b>${esc(f.name)}</b>` : `<a href="#/browse?id=${encodeURIComponent(f.id)}">${esc(f.name)}</a>`)).join('');
  },
  async show(fid) {
    const v = $('#viewer'); v.hidden = false; v.innerHTML = '<p class="note">読み込み中…</p>';
    const f = await Drive.get(fid);
    const bar = `<div class="vbar">${f.webViewLink ? `<a class="btn small" href="${esc(f.webViewLink)}" target="_blank" rel="noopener noreferrer">Drive で開く</a>` : ''}<a class="btn small ghost" href="#/browse?id=${encodeURIComponent(this.folderId)}">閉じる</a></div>`;
    const meta = `<div class="meta">${esc(f.name)}　${f.modifiedTime ? new Date(f.modifiedTime).toLocaleString('ja-JP') : ''}${f.description ? '<br>' + esc(f.description) : ''}</div>`;
    const size = Number(f.size || 0);
    if (/\.md$|^text\//.test(f.name) || /^text\//.test(f.mimeType)) {
      const raw = await (await Drive.media(fid)).text();
      const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
      const body = m ? raw.slice(m[0].length) : raw;
      const fm = {};
      if (m) m[1].split(/\r?\n/).forEach(l => { const k = /^(\w+):\s*"?(.*?)"?\s*$/.exec(l); if (k) fm[k[1]] = k[2].replace(/\\"/g, '"'); });
      const tpl = document.createElement('template');
      tpl.innerHTML = DOMPurify.sanitize(marked.parse(body));
      const imgs = Array.from(tpl.content.querySelectorAll('img'));
      imgs.forEach(img => { img.dataset.src = img.getAttribute('src') || ''; img.removeAttribute('src'); img.alt = img.alt || ''; });
      if (fm.title && !/^\s*#\s/.test(body)) { const h = document.createElement('h1'); h.textContent = fm.title; tpl.content.prepend(h); }
      const fmHtml = (fm.notebook ? `ノートブック: ${esc(fm.notebook)}<br>` : '') + (fm.url ? `<a href="${esc(fm.url)}" target="_blank" rel="noopener noreferrer">${esc(fm.url)}</a><br>` : '') + (fm.created ? `${fm.source === 'Evernote' ? '作成日時' : '保存日時'}: ${esc(fm.created)}` : '');
      v.innerHTML = bar + `<div class="meta">${esc(f.name)}${fmHtml ? '<br>' + fmHtml : ''}</div>`;
      v.appendChild(tpl.content);
      for (const img of v.querySelectorAll('img[data-src]')) {
        const src = img.dataset.src;
        if (/^(https?:|data:|blob:)/i.test(src)) { img.replaceWith(Object.assign(document.createElement('a'), { href: src, textContent: '［外部画像］' + src, target: '_blank', rel: 'noopener noreferrer' })); continue; }
        let name = src.split('/').pop(); try { name = decodeURIComponent(name); } catch { /* そのまま */ }
        const hit = this.items.find(x => x.name === name);
        if (hit) Drive.media(hit.id).then(r => r.blob()).then(b => { img.src = Viewer.blobUrl(b); }).catch(() => { img.alt = '（画像を読み込めません）'; });
      }
      v.querySelectorAll('a[href]').forEach(a => {
        const href = a.getAttribute('href');
        if (/^(https?:|mailto:|#)/i.test(href)) return;
        let name = href.split('/').pop(); try { name = decodeURIComponent(name); } catch { /* そのまま */ }
        const hit = this.items.find(x => x.name === name);
        a.removeAttribute('target');
        a.setAttribute('href', hit ? `#/browse?id=${encodeURIComponent(this.folderId)}&f=${encodeURIComponent(hit.id)}` : '#');
      });
    } else if (/^image\//.test(f.mimeType) && size <= CFG.BLOB_IMG_MAX) {
      const b = await (await Drive.media(fid)).blob();
      v.innerHTML = bar + meta;
      const img = document.createElement('img'); img.alt = f.name; img.src = Viewer.blobUrl(b); v.appendChild(img);
    } else if (/^video\//.test(f.mimeType) && size <= CFG.BLOB_VIDEO_MAX) {
      v.innerHTML = bar + meta + '<p class="note">動画を読み込み中…</p>';
      const b = await (await Drive.media(fid)).blob();
      const vid = document.createElement('video'); vid.controls = true; vid.playsInline = true; vid.src = Viewer.blobUrl(b);
      v.querySelector('.note').replaceWith(vid);
    } else {
      v.innerHTML = bar + meta + '<p class="note">このファイルはアプリ内では表示しません。「Drive で開く」から見てください。</p>';
    }
    if (innerWidth < 900) v.scrollIntoView({ behavior: 'smooth', block: 'start' });
  },
};

// ===================== Evernote（過去） =====================
const Evernote = {
  entered: false,
  async enter() {
    if (!this.entered) {
      this.entered = true;
      $('#enSearch').addEventListener('submit', e => { e.preventDefault(); this.search($('#enQ').value.trim()).catch(handleErr); });
    }
    $('#enQ').value = '';
    await this.notebooks();
  },
  async notebooks() {
    const id = await Drive.ensurePath([CFG.ROOT, CFG.EVERNOTE]);
    const nbs = (await Drive.children(id)).filter(f => f.mimeType === FOLDER).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    $('#enList').innerHTML = nbs.length ? nbs.map(f => `<li><a href="#/browse?id=${encodeURIComponent(f.id)}"><span class="ico">📒</span><span class="nm">${esc(f.name)}</span></a></li>`).join('')
      : '<li><span class="empty">まだ移行したノートブックはありません</span></li>';
    $('#enNote').textContent = nbs.length ? `${nbs.length} 冊を移行済み。ノートブックを選ぶと年別に表示します。` : 'PC の移行スクリプトでコピーしたノートブックがここに表示されます。';
  },
  async search(q) {
    if (!q) { await this.notebooks(); return; }
    $('#enList').innerHTML = '<li><span class="empty">検索中…</span></li>';
    const hits = await Drive.list(`fullText contains '${qEsc(q)}' and appProperties has { key='kind' and value='evernote' } and trashed=false`,
      'files(id,name,parents,mimeType),nextPageToken', { orderBy: 'name desc', pageSize: 100 });
    const notes = hits.filter(f => /\.md$/.test(f.name)).slice(0, 200);
    $('#enList').innerHTML = notes.length ? notes.map(f => `<li><a href="#/browse?id=${encodeURIComponent((f.parents || [''])[0])}&f=${encodeURIComponent(f.id)}"><span class="ico">📝</span><span class="nm">${esc(f.name)}</span></a></li>`).join('')
      : '<li><span class="empty">見つかりませんでした</span></li>';
    $('#enNote').textContent = notes.length ? `「${q}」を含むノート ${notes.length} 件（最大200件まで表示）` : '';
  },
};

// ===================== 設定 =====================
const Settings = {
  entered: false,
  enter() {
    $('#sIdle').value = Idle.minutes();
    $('#sScope').value = Auth.scopeMode();
    $('#iosUrl').textContent = appBase() + '#/clip?shared=';
    $('#bmk').value = `javascript:(()=>{var s=String(getSelection()).slice(0,3000);window.open('${appBase()}#/clip?url='+encodeURIComponent(location.href)+'&title='+encodeURIComponent(document.title)+'&text='+encodeURIComponent(s),'_blank')})()`;
    $('#about').textContent = `バージョン ${CFG.VERSION}　保存先: マイドライブ / ${CFG.ROOT}`;
    if (this.entered) return; this.entered = true;
    $('#sIdle').addEventListener('change', e => { LS.set('idle', Math.min(120, Math.max(1, Number(e.target.value) || 15))); toast('保存しました'); });
    $('#sScope').addEventListener('change', e => {
      const v = e.target.value;
      if (v !== 'file' && !confirm('権限を広げると、アプリが Drive 全体を読める（C は書き換えもできる）ようになります。GCP 側の設定も必要です。変更しますか？')) { e.target.value = Auth.scopeMode(); return; }
      LS.set('scope', v); Auth.client = null; lock('権限を変更しました。もう一度ログインしてください');
    });
    $$('[data-copy]').forEach(b => b.addEventListener('click', () => {
      const el = $('#' + b.dataset.copy); const t = el.value || el.textContent;
      navigator.clipboard.writeText(t).then(() => toast('コピーしました'), () => toast('コピーできませんでした。長押しで選択してください', true));
    }));
  },
};

// ===================== 起動 =====================
addEventListener('DOMContentLoaded', () => {
  $('#btnLogin').addEventListener('click', onLogin);
  $('#btnLock').addEventListener('click', () => lock('ロックしました'));
  addEventListener('hashchange', () => { Idle.touch(); route(); });
  Idle.start();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const { page } = parseHash();
  showLock(page === 'share' ? '共有されたデータを受け取りました。ログインすると保存画面が開きます'
    : page === 'clip' && location.hash.includes('?') ? 'ログインすると保存画面が開きます' : '');
});
