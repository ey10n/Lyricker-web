// 作業中の曲（複数）の扱い。保存・同期する形をそろえ、端末どうしの内容を曲ごとに合わせる。
//
// 1 曲の形（同期する項目）
//   id         曲を見分ける文字列（端末をまたいで同じ曲は同じ id）
//   title      曲名（空でもよい）
//   suno       Suno のリンク（空でもよい）
//   left       元の歌詞の行の配列
//   right      右のノートの全文（改行は LF）
//   marks      反転表示した文字 { line, ch }
//   lineColors 右のノートで色を付けた行番号 { line, c }
//   seeded     左を右へ読み込んだか
//   created    作った時刻（ミリ秒。並べる順に使う）
//   updatedAt  最後に編集した時刻（ミリ秒。一覧に出す）
//
// Gist には全曲を songs に置く。以前の版（1 曲だけの版）の Lyricker も読めるよう、
// その端末で開いている曲を今までどおり state にも置き、どの曲かを stateSong に書く。
// songs が無い（以前の版の Lyricker が書いた）ときは、state を stateSong の曲の内容とみなす。

/** 1 曲だけだった頃の内容を移したときの曲の id。どの端末で移しても同じ曲になるよう決めておく */
export const LEGACY_ID = 'song-1';

export function newSongId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function parseMarks(v) {
  return Array.isArray(v)
    ? v.filter((m) => Number.isInteger(m?.line) && Number.isInteger(m?.ch)).map((m) => ({ line: m.line, ch: m.ch }))
    : [];
}

export function parseLineColors(v) {
  return Array.isArray(v)
    ? v.filter((m) => Number.isInteger(m?.line) && m.line >= 0 && [1, 2, 3].includes(m.c)).map((m) => ({ line: m.line, c: m.c }))
    : [];
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** 同期する項目だけの曲（形を整えたもの）。id が無ければ null */
export function cleanSong(s) {
  if (!s || typeof s.id !== 'string' || s.id === '') return null;
  return {
    id: s.id,
    title: typeof s.title === 'string' ? s.title : '',
    suno: typeof s.suno === 'string' ? s.suno.trim() : '',
    left: Array.isArray(s.left) ? s.left.map(String) : [],
    right: typeof s.right === 'string' ? s.right : '',
    marks: parseMarks(s.marks),
    lineColors: parseLineColors(s.lineColors),
    seeded: !!s.seeded,
    created: num(s.created),
    updatedAt: typeof s.updatedAt === 'string' ? (Date.parse(s.updatedAt) || 0) : num(s.updatedAt),
  };
}

export function emptySong(id = newSongId()) {
  const now = Date.now();
  return cleanSong({ id, created: now, updatedAt: now });
}

/** 曲の中身（時刻を除く）。同じ内容かを比べるのに使う */
export function songContent(s) {
  return JSON.stringify([s.title, s.suno, s.left, s.right, s.marks, s.lineColors, s.seeded]);
}

export function sameContent(a, b) {
  return songContent(a) === songContent(b);
}

/** 中身が何も無い曲 */
export function isEmptySong(s) {
  return s.left.length === 0 && s.right === '' && s.title.trim() === '' && s.suno === '';
}

/** 作った順（同じなら id の順）に並べる。どの端末でも同じ順になる */
export function sortSongs(list) {
  return list.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 同期の内容（Gist の中身、または前回同期したときの内容）から曲の一覧を取り出す。
 * songs が無いときは以前の版の形なので、state を stateSong の曲（無ければ LEGACY_ID の曲）として
 * baseSongs（前回同期したときの曲）に重ねる。
 */
export function songsFromData(data, baseSongs = [], baseStateSong = '') {
  if (Array.isArray(data?.songs)) {
    const seen = new Set();
    const out = [];
    for (const raw of data.songs) {
      const s = cleanSong(raw);
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(s);
    }
    return sortSongs(out);
  }
  if (!data?.state) return baseSongs.slice();
  const id = baseStateSong || LEGACY_ID;
  const old = baseSongs.find((s) => s.id === id);
  // 以前の版の Windows 版は曲名を知らないので、曲名が無ければ前の曲名のままにする
  const title = typeof data.state.title === 'string' ? data.state.title : (old?.title ?? '');
  // Suno のリンクも以前の版は知らないので、前のままにする
  const suno = typeof data.state.suno === 'string' ? data.state.suno : (old?.suno ?? '');
  const song = cleanSong({ ...data.state, id, title, suno, created: old ? old.created : 0, updatedAt: data.updatedAt || 0 });
  if (old && sameContent(old, song)) return baseSongs.slice();
  return sortSongs([...baseSongs.filter((s) => s.id !== id), song]);
}

/**
 * 曲ごとに 3 者（前回同期したとき・この端末・他の端末）を比べて合わせる。
 *   片方だけが変えた曲 … 変えた方
 *   両方が同じに変えた曲 … そのまま
 *   片方が削除し、もう片方が変えた曲 … 変えた方を残す（消えて困らないように）
 *   両方が違うように変えた曲 … conflicts に入れる（どちらを残すかは呼んだ側が決める）
 * 戻り値 { songs, conflicts: [{ id, local, remote }] }。conflicts の曲は songs に入れていない
 */
export function mergeSongs(base, local, remote) {
  const byId = (list) => new Map(list.map((s) => [s.id, s]));
  const b = byId(base);
  const l = byId(local);
  const r = byId(remote);
  const ids = new Set([...l.keys(), ...r.keys()]);
  const songs = [];
  const conflicts = [];
  const changed = (side, id) => {
    const s = side.get(id);
    const o = b.get(id);
    if (!s) return !!o;        // 削除した
    return !o || !sameContent(s, o);
  };
  for (const id of ids) {
    const ls = l.get(id);
    const rs = r.get(id);
    const lc = changed(l, id);
    const rc = changed(r, id);
    if (!lc) {
      if (rs) songs.push(rs);
    } else if (!rc) {
      if (ls) songs.push(ls);
    } else if (ls && rs) {
      if (sameContent(ls, rs)) songs.push(ls);
      else conflicts.push({ id, local: ls, remote: rs });
    } else {
      songs.push(ls || rs);
    }
  }
  return { songs: sortSongs(songs), conflicts };
}

/** 曲の名前として出す文字（曲名が空なら右のノートの最初の行） */
export function songLabel(s) {
  const t = s.title.trim();
  if (t) return { text: t, untitled: false };
  const first = s.right.split('\n').find((x) => x.trim() !== '') ||
    s.left.find((x) => x.trim() !== '') || '';
  return { text: first.trim() || '新しい曲', untitled: true };
}

/** 歌う行か（空の行と [Verse] のような見出しの行は数えない） */
const isLyricLine = (x) => x.trim() !== '' && !/^\s*\[[^\]]*\]\s*$/.test(x);

/** 仕上がり具合: 右のノートで緑にした行の数と、歌う行の数 */
export function songProgress(s) {
  const lines = s.right === '' ? [] : s.right.split('\n');
  const total = lines.filter(isLyricLine).length;
  const green = s.lineColors.filter((m) => m.c === 3 && m.line < lines.length && isLyricLine(lines[m.line])).length;
  return { green, total };
}

/** 「3 分前」「昨日」のような時刻の言い方 */
export function agoText(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'たった今';
  if (min < 60) return `${min} 分前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 時間前`;
  const d = new Date(ms);
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) -
    new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days === 1) return '昨日';
  if (days < 7) return `${days} 日前`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
