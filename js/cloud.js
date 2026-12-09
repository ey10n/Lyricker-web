// GitHub の Gist（非公開）を使って、作業中の内容を端末どうしで同期する。
//
// 各端末で、Gist の権限だけを持つ GitHub のアクセストークンを登録してもらう。
// Gist の中の lyricker-sync.json に { rev, updatedAt, device, songs, state, stateSong, prompts } を置き、
// rev（書き込むたびに 1 増える番号）で、他の端末が先に書き換えたかを見分ける。
// songs は作業中の全曲（形は songs.js）。state と stateSong は以前の版（1 曲だけの版）の Lyricker 向け。
//
//   - この端末だけが変わった … 書き込む
//   - 他の端末だけが変わった … 読み込む
//   - 両方が変わった … 曲ごとに、前回同期したときの内容と比べて合わせる（songs.js の mergeSongs）。
//     同じ曲を両方で違うように変えていたときだけ、その曲をどちらにするか利用者に選んでもらう
//
// APIキーの一覧は、トークンから作った鍵で暗号化して同じファイルの secrets に置く（secrets.js）。
// 歌詞と違って丸ごと置き換えず、キーの名前ごとに新しい方を残して合わせる。

import * as store from './store.js';
import { canonical, decryptSecrets, encryptSecrets, mergeSecrets } from './secrets.js';
import { isEmptySong, mergeSongs, songsFromData, sortSongs } from './songs.js';

const API = 'https://api.github.com';
const FILE = 'lyricker-sync.json';
/** 編集が止まってから書き込むまでの待ち時間 */
const PUSH_DELAY_MS = 2500;
/** 画面を開いている間、他の端末の更新を見に行く間隔 */
const POLL_MS = 60 * 1000;

export class SyncError extends Error {}

/** この端末の呼び名（競合したときに、どの端末の内容かを示すため） */
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return 'ブラウザ';
}

async function github(token, path, options = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      ...options,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
  } catch (e) {
    throw new SyncError('通信できませんでした。インターネット接続を確認してください。');
  }
  if (res.ok) return res.json();
  let msg = '';
  try { msg = (await res.json()).message || ''; } catch { /* 本文なし */ }
  if (res.status === 401) throw new SyncError('トークンが正しくないか、期限が切れています。同期の設定で登録し直してください。');
  if (res.status === 403 || res.status === 404) {
    throw new SyncError(`トークンに Gist の権限が無いか、同期用の Gist が見つかりません（${res.status}）。\n${msg}`);
  }
  throw new SyncError(`GitHub のエラー (${res.status})\n${msg}`);
}

/** 同期用の Gist を探す。無ければ null */
async function findGist(token) {
  for (let page = 1; page <= 10; page++) {
    const list = await github(token, `/gists?per_page=100&page=${page}`);
    const hit = list.find((g) => g.files && g.files[FILE]);
    if (hit) return hit.id;
    if (list.length < 100) break;
  }
  return null;
}

async function readGist(token, id, version = '') {
  const g = await github(token, `/gists/${id}${version ? `/${version}` : ''}`);
  const f = g.files?.[FILE];
  if (!f) throw new SyncError('同期用の Gist の中身が見つかりません。');
  let text = f.content;
  // 大きいときは中身が省略されるので、元のファイルを取りに行く
  if (f.truncated && f.raw_url) text = await (await fetch(f.raw_url, { cache: 'no-store' })).text();
  try {
    const data = JSON.parse(text || '{}');
    return { ...data, rev: Number(data.rev) || 0 };
  } catch {
    return { rev: 0 };
  }
}

function fileContent(data) {
  return { files: { [FILE]: { content: JSON.stringify(data, null, 1) } } };
}

/**
 * 同期の係。hooks で画面とつなぐ。
 *   snapshot()              … 同期する内容 { songs, state, stateSong, prompts }
 *   apply(data, start)      … 合わせた内容 { songs, prompts, device } をこの端末に入れる。
 *                             start は合わせ始めたときのこの端末の曲（その後に編集した曲はそのまま残すため）
 *   getSecrets()            … この端末の APIキーの一覧（secrets.js の形）
 *   applySecrets(secrets)   … 合わせた APIキーの一覧をこの端末に入れる
 *   status(kind, text)      … 状態の表示（kind: off / busy / ok / error / conflict）
 *   resolve(c, remote)      … 同じ曲を両方で変えていたとき（c は { id, local, remote }。remote は Gist の中身）
 *                             'remote' / 'local' / null（あとで）を返す
 */
export class GistSync {
  constructor(hooks) {
    this.hooks = hooks;
    this.meta = Object.assign({ token: '', gistId: '', base: 0, synced: '', device: deviceName() },
      store.load('cloud', {}));
    this.busy = false;
    this.again = false;
    this.timer = 0;
    this.lastPull = 0;
    setInterval(() => {
      if (document.visibilityState === 'visible') this.syncNow();
    }, POLL_MS);
  }

  get enabled() {
    return !!this.meta.token;
  }

  saveMeta() {
    store.save('cloud', this.meta);
  }

  /** トークンを登録して同期を始める（同期用の Gist を探し、無ければ作る） */
  async setup(token) {
    const meta = { token, gistId: '', base: 0, synced: '', device: this.meta.device };
    meta.gistId = await findGist(token);
    if (!meta.gistId) {
      // 作ったばかりの Gist は一覧に出るまで少しかかることがあるので、もう一度だけ探す
      // （見落として 2 つ目を作ると、端末ごとに別の Gist に同期してしまう）
      await new Promise((r) => setTimeout(r, 3000));
      meta.gistId = await findGist(token);
    }
    if (!meta.gistId) {
      const data = await this.payload(1, token, '');
      const g = await github(token, '/gists', {
        method: 'POST',
        body: JSON.stringify({ description: 'Lyricker の同期データ（自動作成）', public: false, ...fileContent(data) }),
      });
      meta.gistId = g.id;
      meta.base = 1;
      meta.synced = JSON.stringify(this.hooks.snapshot());
    }
    this.meta = meta;
    this.saveMeta();
    await this.syncNow();
  }

  stop() {
    this.meta = { token: '', gistId: '', base: 0, synced: '', device: this.meta.device };
    this.saveMeta();
    this.hooks.status('off', '同期: オフ');
  }

  /** Gist に書く内容。APIキーの一覧はトークンから作った鍵で暗号化して入れる */
  async payload(rev, token, salt) {
    const secrets = await encryptSecrets(token, this.hooks.getSecrets(), salt);
    return {
      app: 'lyricker', rev, updatedAt: new Date().toISOString(), device: this.meta.device,
      ...this.hooks.snapshot(), secrets,
    };
  }

  /** 編集したあと、少し待ってから同期する */
  schedule() {
    if (!this.enabled) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.syncNow(), PUSH_DELAY_MS);
  }

  /** 画面に戻ったときなど。続けて呼ばれても 10 秒に 1 回まで */
  pullSoon() {
    if (Date.now() - this.lastPull > 10 * 1000) this.syncNow();
  }

  async syncNow() {
    if (!this.enabled) {
      this.hooks.status('off', '同期: オフ');
      return;
    }
    if (this.busy) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.busy = true;
    this.lastPull = Date.now();
    this.hooks.status('busy', '同期中…');
    try {
      const { token, gistId } = this.meta;
      const remote = await readGist(token, gistId);
      const salt = remote.secrets?.salt || '';

      // APIキーの一覧は、名前ごとに新しい方を残して合わせる（丸ごと置き換えない）
      let remoteSecrets = { providers: {} };
      let unreadable = false;
      if (remote.secrets) {
        try {
          remoteSecrets = await decryptSecrets(token, remote.secrets);
        } catch {
          // 別のトークンで暗号化されている。この端末のキーで書き直す
          unreadable = true;
        }
      }
      const localSecrets = this.hooks.getSecrets();
      const merged = mergeSecrets(localSecrets, remoteSecrets);
      if (canonical(merged) !== canonical(localSecrets)) this.hooks.applySecrets(merged);
      const secretsChanged = unreadable || canonical(merged) !== canonical(remoteSecrets);

      // 歌詞（全曲）と指示の一覧
      const localData = this.hooks.snapshot();
      const local = JSON.stringify(localData);
      const dirty = local !== this.meta.synced;
      let wrote = false;

      if (remote.rev > this.meta.base) {
        // 他の端末が書き換えている。前回同期したときの内容と比べて、曲ごとに合わせる
        const base = this.baseData();
        const baseSongs = songsFromData(base);
        const remoteSongs = songsFromData(remote, baseSongs, base?.stateSong || '');
        let songs = remoteSongs;
        let prompts = remote.prompts;
        if (dirty && !this.isEmpty()) {
          const m = mergeSongs(baseSongs, localData.songs, remoteSongs);
          songs = m.songs;
          for (const c of m.conflicts) {
            const choice = await this.hooks.resolve(c, remote);
            if (choice !== 'remote' && choice !== 'local') {
              this.saveMeta();
              this.hooks.status('conflict', '同期: 未解決の競合');
              return;
            }
            songs.push(choice === 'local' ? c.local : c.remote);
          }
          sortSongs(songs);
          // 指示の一覧は、この端末で変えていればこの端末の方
          if (JSON.stringify(localData.prompts) !== JSON.stringify(base?.prompts)) prompts = localData.prompts;
        }
        this.hooks.apply({ songs, prompts, device: remote.device }, localData.songs);
        const after = this.hooks.snapshot();
        // 合わせた結果が Gist の内容と違えば（この端末の変更が残っていれば）書き込む
        if (JSON.stringify(after.songs) !== JSON.stringify(remoteSongs) ||
            JSON.stringify(after.prompts) !== JSON.stringify(remote.prompts ?? null) ||
            !Array.isArray(remote.songs)) {
          await this.write(remote.rev + 1, salt);
          wrote = true;
        } else {
          this.meta.base = remote.rev;
          this.meta.synced = JSON.stringify(after);
        }
      } else if (dirty) {
        await this.write(Math.max(remote.rev, this.meta.base) + 1, salt);
        wrote = true;
      }
      // 歌詞は変わっていなくても、APIキーの一覧が違えば書き込む
      if (!wrote && secretsChanged) {
        await this.write(Math.max(remote.rev, this.meta.base) + 1, salt);
      }
      this.saveMeta();
      const t = new Date();
      this.hooks.status('ok', `同期済み ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}`,
        unreadable ? '以前のトークンで保存された APIキーは読めなかったため、この端末のキーで置き換えました。' : '');
    } catch (e) {
      this.hooks.status('error', '同期エラー', e.message);
    } finally {
      this.busy = false;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }

  async write(rev, salt) {
    const data = await this.payload(rev, this.meta.token, salt);
    const { songs, state, stateSong, prompts } = data;
    await github(this.meta.token, `/gists/${this.meta.gistId}`, {
      method: 'PATCH',
      body: JSON.stringify(fileContent(data)),
    });
    this.meta.base = rev;
    this.meta.synced = JSON.stringify({ songs, state, stateSong, prompts });
  }

  /** 前回同期したときの内容（無ければ null） */
  baseData() {
    try {
      return this.meta.synced ? JSON.parse(this.meta.synced) : null;
    } catch {
      return null;
    }
  }

  /** Gist の過去の版の一覧（新しい順）。{ version, at } の配列 */
  async history() {
    const { token, gistId } = this.meta;
    const out = [];
    for (let page = 1; page <= 3; page++) {
      const list = await github(token, `/gists/${gistId}/commits?per_page=100&page=${page}`);
      for (const c of list) out.push({ version: c.version, at: c.committed_at });
      if (list.length < 100) break;
    }
    return out;
  }

  /** Gist の過去の版の中身 */
  readVersion(version) {
    return readGist(this.meta.token, this.meta.gistId, version);
  }

  /** この端末に、まだ何も書いていないか（新しい端末なら他の端末の内容をそのまま読み込む） */
  isEmpty() {
    return this.hooks.snapshot().songs.every(isEmptySong);
  }
}
