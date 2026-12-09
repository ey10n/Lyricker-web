// 曲の再生。Suno などからダウンロードした曲のファイルを開いて、歌詞を見ながら聴く。
//
// 曲はこの端末の中で読むだけで、どこにも送らない。読み込み直しても続きから聴けるよう、
// 作業中の曲（歌詞）ごとに、開いた曲のファイルと再生位置をブラウザの中（IndexedDB）に置いておく
// （キーは歌詞の曲の id。歌詞の曲を切り替えると、曲のファイルも切り替わる）。
// 置けない（プライベートブラウズなど）ときは、置かずに再生だけする。

const DB_NAME = 'lyricker-player';
const STORE = 'song';
/** 歌詞が 1 曲だけだった頃に、最後に開いた曲を置いていたキー（最初に開いたとき、今の曲へ移す） */
const OLD_KEY = 'last';
/** 戻す・進める秒数 */
export const SKIP_SEC = 5;

const $ = (id) => document.getElementById(id);

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const dbGet = (key) => dbRun('readonly', (s) => s.get(key));
const dbPut = (key, value) => dbRun('readwrite', (s) => s.put(value, key));
const dbDelete = (key) => dbRun('readwrite', (s) => s.delete(key));

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 拡張子を除いたファイル名を曲名にする */
function songTitle(fileName) {
  return (fileName || '曲').replace(/\.[^.]+$/, '');
}

/**
 * songId は今の歌詞の曲の id。歌詞の曲を切り替えたら setSong(id) を呼ぶ
 */
export function initPlayer({ showMsg, onLayout, songId }) {
  const audio = new Audio();
  audio.preload = 'auto';
  // iOS で画面をロックしても止めないための準備:
  // ・音の種類を「再生（音楽）」にする（Safari 16.4 以降。既定のままだと画面を消すと止められることがある）
  // ・audio はページの中に置く（ページに無い audio は裏に回ると止められやすい）
  if (navigator.audioSession) {
    try { navigator.audioSession.type = 'playback'; } catch { /* 対応していなければそのまま */ }
  }
  audio.setAttribute('playsinline', '');
  audio.hidden = true;
  document.body.append(audio);
  const bar = $('playerBar');
  const seek = $('plSeek');
  const btnPlay = $('plPlay');
  const fileInput = $('plFile');
  let url = '';
  let title = '';
  let key = songId;       // 今の歌詞の曲の id（曲のファイルの置き場所のキー）
  let loadSeq = 0;        // 切り替えを続けて押したとき、古い読み込みを捨てるための番号
  let seeking = false;
  let saveTimer = 0;

  function setVisible(on) {
    bar.hidden = !on;
    onLayout?.();
  }

  function render() {
    const dur = audio.duration;
    const cur = audio.currentTime;
    $('plTime').textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    if (!seeking) {
      seek.max = Number.isFinite(dur) ? String(dur) : '0';
      seek.value = String(cur);
    }
    const playing = !audio.paused && !audio.ended;
    btnPlay.textContent = playing ? '❚❚' : '▶';
    btnPlay.title = playing ? '一時停止（F2）' : '再生（F2）';
    btnPlay.setAttribute('aria-label', playing ? '一時停止' : '再生');
    // ロック画面の表示（再生中か・位置）もそろえる
    if ('mediaSession' in navigator && url) {
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
      if (Number.isFinite(dur) && dur > 0) {
        try {
          navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(cur, dur), playbackRate: audio.playbackRate || 1 });
        } catch { /* 対応していなければ表示しない */ }
      }
    }
  }

  // 再生位置は少し間をおいて置く（読み込み直したとき続きから聴けるように）
  function savePositionSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosition, 1500);
  }
  async function savePosition() {
    clearTimeout(saveTimer);
    if (!url) return;
    await savePositionOf(key, audio.currentTime);
  }
  async function savePositionOf(k, pos) {
    try {
      const rec = await dbGet(k);
      if (rec) {
        rec.pos = pos;
        await dbPut(k, rec);
      }
    } catch {
      // 置けなくても再生は続ける
    }
  }

  function load(blob, name, pos = 0) {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    title = songTitle(name);
    audio.src = url;
    $('plTitle').textContent = title;
    $('plTitle').title = name || '';
    if (pos > 0) {
      audio.addEventListener('loadedmetadata', () => {
        audio.currentTime = Math.min(pos, Math.max(0, audio.duration - 1));
      }, { once: true });
    }
    if ('mediaSession' in navigator && 'MediaMetadata' in window) {
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist: 'Lyricker' });
    }
    setVisible(true);
    render();
  }

  async function openFile(file) {
    if (!file) return;
    if (file.type && !file.type.startsWith('audio/') && !file.type.startsWith('video/')) {
      showMsg('曲のファイル（mp3 など）を選んでください');
      return;
    }
    audio.pause();
    loadSeq++;
    load(file, file.name);
    try {
      await dbPut(key, { blob: file, name: file.name, pos: 0 });
    } catch {
      // 置けなくても再生はできる（読み込み直すと消える）
    }
    showMsg(`曲を開きました: ${title}`);
  }

  /** 曲を外す（置いてあるものはそのまま） */
  function unload() {
    clearTimeout(saveTimer);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (url) URL.revokeObjectURL(url);
    url = '';
    title = '';
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
    setVisible(false);
  }

  /** 今の歌詞の曲から、曲のファイルを外す */
  async function closeSong() {
    loadSeq++;
    unload();
    try { await dbDelete(key); } catch { /* 無くてもよい */ }
  }

  /** 歌詞の曲 id に置いてある曲のファイルを開く（再生はしない）。無ければ曲の帯を隠す */
  async function restore(id) {
    const seq = ++loadSeq;
    try {
      let rec = await dbGet(id);
      // 歌詞が 1 曲だけだった頃に開いていた曲は、最初に開いた歌詞の曲へ移す
      if (!rec) {
        const old = await dbGet(OLD_KEY);
        if (old?.blob) {
          await dbPut(id, old);
          await dbDelete(OLD_KEY);
          rec = old;
        }
      }
      if (seq !== loadSeq) return;
      if (rec?.blob) load(rec.blob, rec.name, rec.pos || 0);
    } catch {
      // 置き場所が使えないときは、曲を開き直してもらう
    }
  }

  /** 歌詞の曲を切り替えたとき。前の曲の位置を残してから、切り替えた曲のファイルを開く */
  async function setSong(id) {
    if (id === key) return;
    // 前の曲はすぐに外し（帯に残さない）、再生位置はあとから置く
    const had = !!url;
    const oldKey = key;
    const pos = audio.currentTime;
    unload();
    key = id;
    if (had) savePositionOf(oldKey, pos);
    await restore(id);
  }

  /** 歌詞の曲を削除したとき、その曲のファイルも消す */
  async function forgetSong(id) {
    if (id === key) {
      await closeSong();
      return;
    }
    try { await dbDelete(id); } catch { /* 無くてもよい */ }
  }

  function togglePlay() {
    if (!url) {
      fileInput.click();
      return;
    }
    if (audio.paused || audio.ended) audio.play().catch(() => showMsg('再生できませんでした'));
    else audio.pause();
  }

  function stop() {
    audio.pause();
    audio.currentTime = 0;
    savePosition();
    render();
  }

  function skip(sec) {
    if (!url) return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.max(0, Math.min(dur, audio.currentTime + sec));
    render();
  }

  for (const ev of ['timeupdate', 'durationchange', 'loadedmetadata', 'play', 'pause', 'ended']) {
    audio.addEventListener(ev, render);
  }
  audio.addEventListener('timeupdate', savePositionSoon);
  audio.addEventListener('pause', savePosition);
  audio.addEventListener('error', () => {
    if (url) showMsg('この曲のファイルは再生できません');
  });

  $('btnSong').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    openFile(fileInput.files?.[0]);
    fileInput.value = '';
  });
  btnPlay.addEventListener('click', togglePlay);
  $('plStop').addEventListener('click', stop);
  $('plBack').addEventListener('click', () => skip(-SKIP_SEC));
  $('plFwd').addEventListener('click', () => skip(SKIP_SEC));
  $('plClose').addEventListener('click', closeSong);
  seek.addEventListener('input', () => {
    seeking = true;
    $('plTime').textContent = `${fmtTime(Number(seek.value))} / ${fmtTime(audio.duration)}`;
  });
  seek.addEventListener('change', () => {
    seeking = false;
    audio.currentTime = Number(seek.value);
    render();
  });

  // ロック画面やイヤホンのボタンからも操作できるようにする
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const handlers = {
      play: () => audio.play().catch(() => {}),
      pause: () => audio.pause(),
      stop,
      seekbackward: () => skip(-SKIP_SEC),
      seekforward: () => skip(SKIP_SEC),
      // ロック画面の位置のつまみ
      seekto: (d) => {
        if (!url || !Number.isFinite(d.seekTime)) return;
        audio.currentTime = d.seekTime;
        render();
      },
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try { ms.setActionHandler(action, fn); } catch { /* 対応していない操作は飛ばす */ }
    }
  }

  addEventListener('pagehide', savePosition);

  // 前回開いていた曲を戻す（再生はしない）
  restore(key);

  /** 開いている曲の名前（開いていなければ空） */
  const songName = () => (url ? title : '');

  return { togglePlay, skip, closeSong, songName, setSong, forgetSong };
}
