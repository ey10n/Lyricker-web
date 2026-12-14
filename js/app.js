// Lyricker（Web 版）
//
// 左のノートに元の歌詞を貼り付け、右のノートで編集する。左右を比べて、
// 右で変更した行（✓）・追加した行（+）、左には右で削除した行（−）を行頭に示す。
// 右のノートで同じ行が 2 回以上出てくる行は橙色にする。
// AI には右のノートの内容に指示を付けて送り、応答で右のノートを置き換えられる。
// 曲のファイルを開くと、歌詞を見ながら再生・一時停止できる（js/player.js）。
//
// 作業中の内容と設定はブラウザの中（localStorage）に自動で保存する。

import { computeLineAlignment, computeLineMarks, findRepeatedLines, isDiffRow } from './diff.js';
import * as store from './store.js';
import { AIError, findProvider, getProviders } from './ai.js';
import './gemini.js';
import { loadPrompts, savePrompts } from './prompts.js';
import { GistSync } from './cloud.js';
import { initPlayer, SKIP_SEC } from './player.js';
import { initMora, moraCounts, moraState } from './mora.js';
import {
  LEGACY_ID, agoText, cleanSong, emptySong, isEmptySong, parseLineColors, sameContent, songContent,
  songLabel, songProgress, songsFromData, sortSongs,
} from './songs.js';

const $ = (id) => document.getElementById(id);

/** 画面に出す版の番号。公開し直すときは sw.js の CACHE と同じ番号に上げる */
const APP_VERSION = 'v39';
/** AI を使うか。無償で使える AI（Gemini の無償枠）は遅すぎて実用にならないため、現在は使用を止めている。
 *  AI 関連の画面は index.html の #aiPanel にまとめてあり、true にすれば元どおり表示される */
const AI_ENABLED = false;
/** 文字数の上限（表示のみ。入力は制限しない） */
const MAX_CHARS = 5000;
/** これより狭い画面は 1 画面ずつのタブ表示にし、行を折り返す（app.css と同じ値） */
const NARROW_QUERY = '(max-width: 820px)';
/** 反転表示中の文字を含めて前後この文字数以内を再度ダブルクリックしたら消す */
const MARK_TOLERANCE = 2;

const SVG = {
  changed: '<svg viewBox="0 0 16 16"><polyline points="2,9 6,13 14,3" fill="none" stroke="#00a000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  added: '<svg viewBox="0 0 16 16"><path d="M8 2.5v11M2.5 8h11" stroke="#00a000" stroke-width="2.6" stroke-linecap="round"/></svg>',
  deleted: '<svg viewBox="0 0 16 16"><path d="M2.5 8h11" stroke="#e00000" stroke-width="2.6" stroke-linecap="round"/></svg>',
};

// 画面の部品
const paneLeft = $('paneLeft');
const leftScroll = $('leftScroll');
const leftRows = $('leftRows');
const leftPaste = $('leftPaste');
const rightScroll = $('rightScroll');
const rightRows = $('rightRows');
const rightText = $('rightText');
const statusMsg = $('statusMsg');
const songTitle = $('inpSongTitle');

// 作業中の状態
const st = {
  left: [],          // 元の歌詞の行
  seeded: false,     // 左の内容を右に読み込んだか
  marks: [],         // 右のノートで反転表示している文字 { line, ch }（どちらも 0 始まり）
  lineColors: [],    // 右のノートで色を付けた行番号 { line, c }（c: 1 赤 / 2 黄 / 3 緑）
  prevLines: [],     // 直前の右のノートの行（反転表示の位置を追従させるため）
  rows: [],          // 左右の行の対応
  rightRowOf: [],    // 右の行 → 対応表の何番目か
  leftMarks: [],
  rightMarks: [],
  rightDiff: [],
  repeats: [],
  caretLine: 0,
  leftPin: null,     // 左の行をクリックして選んだ行 { row: 対応表の何番目か, caretLine: そのときの右のカーソル行 }
  aiResult: '',
};

// 設定
const settings = Object.assign({
  fontSize: 15,
  sync: true,
  aiHeight: 240,
  tab: 'right',
  provider: 'gemini',
  prompt: '',
  providers: {},   // AI ごとの { account, accounts: { 名前: { key, model } }, model }
}, store.load('settings', {}));

let prompts = loadPrompts();
const narrowMedia = matchMedia(NARROW_QUERY);

function saveSettings() {
  store.save('settings', settings);
}

function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

let msgTimer = 0;
function showMsg(text) {
  statusMsg.textContent = text;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { statusMsg.textContent = ''; }, 4000);
}

// ブラウザへの保存（localStorage）に失敗している間は、上に赤い帯で知らせる。
// 容量（約 5MB）を超えると保存できず、次に開いたときに直近の変更が消えてしまうため。
// × で閉じても、いったん保存できるようになってから再び失敗したときはまた出す。
let saveWarnClosed = false;
store.onSaveStatus((names) => {
  if (names.length === 0) saveWarnClosed = false;
  $('saveWarnText').textContent = names.includes('songs')
    ? '曲の内容をこの端末に保存できていません（容量不足の可能性）。このまま閉じると直近の変更が消えます。不要な曲を削除してください。'
    : '設定などをこの端末に保存できていません（容量不足の可能性）。不要な曲を削除してください。';
  $('saveWarn').hidden = names.length === 0 || saveWarnClosed;
});
$('btnSaveWarnClose').addEventListener('click', () => {
  saveWarnClosed = true;
  $('saveWarn').hidden = true;
});

function isNarrow() {
  return narrowMedia.matches;
}

// iPhone / iPad は 16px 未満の入力欄に触れると画面を拡大する（横向きなど、文字を 16px 未満にしているとき）。
// maximum-scale=1 を付けるとこの自動拡大が止まる。iOS は指で広げる拡大はこれを無視して許すので、
// 自分で拡大することはできる。Android などでは指での拡大まで止まってしまうので、iOS だけに付ける
if (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
  const vp = document.querySelector('meta[name="viewport"]');
  if (vp && !/maximum-scale/.test(vp.content)) vp.content += ', maximum-scale=1';
}

// 右のノート ----------------------------------------------------------------

/** 右のノートの行。空のときは 0 行として扱う（差異の計算用） */
function rightLines() {
  return rightText.value === '' ? [] : rightText.value.split('\n');
}

/** 0 始まりの行 k の先頭の文字位置 */
function lineStart(text, k) {
  let pos = 0;
  for (let i = 0; i < k; i++) {
    const p = text.indexOf('\n', pos);
    if (p < 0) return text.length;
    pos = p + 1;
  }
  return pos;
}

function lineOfPos(text, pos) {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < pos; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/** 「指定行」の範囲（0 始まり）。選択があれば選択範囲の行、無ければカーソル行。
 *  選択が次の行の行頭で終わっているときは、その行は含めない */
function targetLines() {
  const v = rightText.value;
  const a = lineOfPos(v, rightText.selectionStart);
  let b = lineOfPos(v, rightText.selectionEnd);
  if (b > a && rightText.selectionEnd === lineStart(v, b)) b--;
  return [a, b];
}

/** 右のノートの文字の書き換えで、反転表示の位置を追従させる。
 *  書き換えた行の印は位置が当てにならないので消し、それより後ろの行はずらす */
function shiftMarks(oldLines, newLines) {
  if (!st.marks.length) return;
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let s = 0;
  while (s < oldLines.length - p && s < newLines.length - p &&
         oldLines[oldLines.length - 1 - s] === newLines[newLines.length - 1 - s]) s++;
  const oldEnd = oldLines.length - s;
  const delta = newLines.length - oldLines.length;
  st.marks = st.marks
    .filter((m) => m.line < p || m.line >= oldEnd)
    .map((m) => (m.line >= oldEnd ? { line: m.line + delta, ch: m.ch } : m))
    .filter((m) => m.line < newLines.length && m.ch < newLines[m.line].length);
}

/** 行番号の色も書き換えに追従させる。書き換えた範囲の行は（行数が減った分を除いて）
 *  同じ行に残し、それより後ろの行はずらす */
function shiftLineColors(oldLines, newLines) {
  if (!st.lineColors.length) return;
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let s = 0;
  while (s < oldLines.length - p && s < newLines.length - p &&
         oldLines[oldLines.length - 1 - s] === newLines[newLines.length - 1 - s]) s++;
  const oldEnd = oldLines.length - s;
  const newEnd = newLines.length - s;
  const delta = newLines.length - oldLines.length;
  st.lineColors = st.lineColors
    .filter((m) => m.line < newEnd || m.line >= oldEnd)
    .map((m) => (m.line >= oldEnd ? { line: m.line + delta, c: m.c } : m))
    .filter((m) => m.line < newLines.length);
}

/** 右のノートの行番号をクリック: 赤 → 黄 → 緑 → 元に戻す、を繰り返す */
function cycleLineColor(line) {
  const idx = st.lineColors.findIndex((m) => m.line === line);
  if (idx < 0) st.lineColors.push({ line, c: 1 });
  else if (st.lineColors[idx].c < 3) st.lineColors[idx] = { line, c: st.lineColors[idx].c + 1 };
  else st.lineColors.splice(idx, 1);
  renderRight();
  updateCaret();
  persistSoon();
}

function onRightInput() {
  st.leftPin = null;
  const lines = rightText.value.split('\n');
  shiftMarks(st.prevLines, lines);
  shiftLineColors(st.prevLines, lines);
  st.prevLines = lines;
  update();
  persistSoon();
}

/** 右のノートを丸ごと置き換える。元に戻せる（Ctrl+Z）よう、入力と同じ操作で書き換える */
function replaceRight(text, caret) {
  if (!isNarrow()) rightText.focus({ preventScroll: true });
  rightText.setSelectionRange(0, rightText.value.length);
  let ok = false;
  try {
    ok = text === ''
      ? document.execCommand('delete')
      : document.execCommand('insertText', false, text);
  } catch {
    ok = false;
  }
  if (!ok || rightText.value !== text) {
    rightText.value = text;
    onRightInput();
  }
  const pos = Math.min(caret ?? 0, text.length);
  rightText.setSelectionRange(pos, pos);
  updateCaret();
}

// 表示 ----------------------------------------------------------------------

function update() {
  const lines = rightLines();
  const rows = computeLineAlignment(st.left, lines);
  st.rows = rows;
  st.rightRowOf = new Array(lines.length).fill(-1);
  st.rightDiff = new Array(lines.length).fill(false);
  rows.forEach((r, i) => {
    if (r.right >= 0) {
      st.rightRowOf[r.right] = i;
      st.rightDiff[r.right] = isDiffRow(r);
    }
  });
  const marks = computeLineMarks(rows, lines.length);
  st.leftMarks = marks.leftMarks;
  st.rightMarks = marks.rightMarks;
  st.repeats = findRepeatedLines(lines);

  renderLeft();
  renderRight();
  updateCaret();
  updateCounts();
  updateStatus();
}

function renderLeft() {
  paneLeft.classList.toggle('empty', st.left.length === 0);
  $('btnPaste').disabled = st.left.length > 0;
  $('btnLineToRight').disabled = st.left.length === 0;
  const mora = moraCounts(st.left);
  let html = '';
  st.rows.forEach((r, i) => {
    const filler = r.left < 0;   // 右にしか無い行の位置に入れる空行
    const cls = 'row' + (isDiffRow(r) ? ' diff' : '') + (filler ? ' filler' : '');
    const num = filler ? '<span class="num"></span>'
      : `<span class="num">${moraText(mora[r.left])}</span>`;
    html += `<div class="${cls}" data-r="${i}">${num}` +
      `<span class="mk">${st.leftMarks[i] === 'deleted' ? SVG.deleted : ''}</span>` +
      `<span class="tx">${filler ? '' : esc(st.left[r.left])}</span></div>`;
  });
  leftRows.innerHTML = html;
}

/** 行の文字列に、反転表示する文字の印を入れた HTML */
function lineHtml(text, chs) {
  if (!chs || !chs.length) return esc(text);
  let html = '';
  let pos = 0;
  for (const ch of [...chs].sort((a, b) => a - b)) {
    if (ch < pos || ch >= text.length) continue;
    const len = text.codePointAt(ch) > 0xffff ? 2 : 1;
    html += esc(text.slice(pos, ch)) + `<span class="cm">${esc(text.slice(ch, ch + len))}</span>`;
    pos = ch + len;
  }
  return html + esc(text.slice(pos));
}

function renderRight() {
  const lines = rightText.value.split('\n');
  const marksByLine = new Map();
  for (const m of st.marks) {
    if (!marksByLine.has(m.line)) marksByLine.set(m.line, []);
    marksByLine.get(m.line).push(m.ch);
  }
  const colorOf = new Map(st.lineColors.map((m) => [m.line, m.c]));
  const mora = moraCounts(lines);
  let html = '';
  lines.forEach((text, k) => {
    const cls = 'row' + (st.rightDiff[k] ? ' diff' : '') + (st.repeats[k] ? ' rep' : '');
    const mark = SVG[st.rightMarks[k]] || '';
    const lc = colorOf.has(k) ? ` lc${colorOf.get(k)}` : '';
    html += `<div class="${cls}"><span class="num${lc}">${moraText(mora[k])}</span>` +
      `<span class="mk">${mark}</span><span class="tx">${lineHtml(text, marksByLine.get(k))}</span></div>`;
  });
  rightRows.innerHTML = html;
}

/** 左右のノートの行頭に出すもの: 歌うときの音の数（拍）。数えられないとき（辞書を読み込めなかったときも）は空。
 *  行番号は出さない（音の数と見分けがつかなくなるため） */
function moraText(n) {
  return n == null ? '' : String(n);
}

/** 拍の数が出そろったら、左右のノートの行頭だけを書き換える */
function updateMoraCells() {
  const setNum = (row, t) => {
    const num = row?.firstElementChild;
    if (num && num.textContent !== t) num.textContent = t;
  };
  const lines = rightText.value.split('\n');
  const mora = moraCounts(lines);
  for (let k = 0; k < lines.length; k++) setNum(rightRows.children[k], moraText(mora[k]));
  const leftMora = moraCounts(st.left);
  st.rows.forEach((r, i) => {
    if (r.left >= 0) setNum(leftRows.children[i], moraText(leftMora[r.left]));
  });
}

let moraLastState = '';
function onMoraUpdate() {
  const s = moraState();
  if (s !== moraLastState) {
    moraLastState = s;
    if (s === 'ready') showMsg('読みの辞書を読み込みました。ノートの行頭は歌うときの音の数です');
    else if (s === 'error') showMsg('読みの辞書を読み込めませんでした。音の数は出せません');
  }
  updateMoraCells();
}

/** カーソル行の反転表示。左は右のカーソル行に対応する行を示す。
 *  左の行をクリックしたときは、右のカーソル行が動くまでその行を左のカーソル行にする */
function updateCaret() {
  st.caretLine = lineOfPos(rightText.value, rightText.selectionStart);
  if (st.leftPin && (st.leftPin.caretLine !== st.caretLine || st.leftPin.row >= st.rows.length)) {
    st.leftPin = null;
  }
  rightRows.querySelector('.row.caret')?.classList.remove('caret');
  leftRows.querySelector('.row.caret')?.classList.remove('caret');
  rightRows.children[st.caretLine]?.classList.add('caret');
  const r = leftCaretRow();
  if (r >= 0) leftRows.children[r]?.classList.add('caret');
}

/** 左のカーソル行（対応表の何番目か。無ければ -1） */
function leftCaretRow() {
  return st.leftPin ? st.leftPin.row : (st.rightRowOf[st.caretLine] ?? -1);
}

/** 左の行（対応表の r 番目）を左のカーソル行にする */
function pinLeftRow(r) {
  st.leftPin = { row: r, caretLine: st.caretLine };
  updateCaret();
}

/** 文字数。改行は 1 文字として数える */
function countChars(lines) {
  let n = Math.max(0, lines.length - 1);
  for (const line of lines) n += [...line].length;
  return n;
}

function setCount(el, n) {
  el.textContent = `${n}/${MAX_CHARS}`;
  el.classList.toggle('over', n > MAX_CHARS);
}

function updateCounts() {
  setCount($('leftCount'), countChars(st.left));
  setCount($('rightCount'), countChars(rightLines()));
}

function updateStatus() {
  const leftN = st.rows.filter(isDiffRow).length;
  const rightN = st.rightDiff.filter(Boolean).length;
  $('statusDiff').textContent = `差異: 左 ${leftN} 行 / 右 ${rightN} 行`;
}

// 保存（ブラウザ内） -----------------------------------------------------------

let persistTimer = 0;
function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, 300);
}

// 作業中の曲（複数）。形は songs.js の曲に、この端末だけで覚えるもの
// （caret: 右のノートのカーソル位置、scroll: 右のノートのスクロール位置）を足したもの。
// 画面に出している曲の中身は st と右のノートにあり、保存するときに cur へ書き戻す
let songs = [];
let cur = null;

/** 画面の内容を今の曲へ書き戻す。中身が変わっていれば編集した時刻を更新する */
function syncCurrent() {
  if (!cur) return;
  const next = {
    title: songTitle.value, left: st.left, right: rightText.value,
    marks: st.marks, lineColors: st.lineColors, seeded: st.seeded,
  };
  const before = songContent(cur);
  Object.assign(cur, next);
  if (songContent(cur) !== before) cur.updatedAt = Date.now();
}

/** ブラウザ内に保存し、同期していれば少し後に他の端末へも送る */
function persist() {
  clearTimeout(persistTimer);
  syncCurrent();
  if (cur) {
    cur.caret = rightText.selectionStart;
    cur.scroll = rightScroll.scrollTop;
  }
  store.save('songs', { current: cur?.id, list: songs });
  renderSongBar();
  cloud?.schedule();
}

/** 保存しておいた曲を読み込む。1 曲だけだった頃の内容（state）は、最初の曲として移す */
function restore() {
  const saved = store.load('songs', null);
  if (saved && Array.isArray(saved.list)) {
    for (const raw of saved.list) {
      const s = cleanSong(raw);
      if (!s || songs.some((x) => x.id === s.id)) continue;
      songs.push({ ...s, caret: Number(raw.caret) || 0, scroll: Number(raw.scroll) || 0 });
    }
  } else {
    const old = store.load('state', null);
    if (old) {
      const s = cleanSong({ ...old, id: LEGACY_ID, created: 0, updatedAt: Date.now() });
      if (!isEmptySong(s)) songs.push(s);
    }
  }
  if (songs.length === 0) songs.push(emptySong());
  sortSongs(songs);
  cur = songs.find((x) => x.id === saved?.current) || songs[0];
  loadSong(cur);
}

/** 曲の中身を画面に入れる（表示の更新は呼んだ側で） */
function loadSong(song) {
  st.left = song.left.slice();
  rightText.value = song.right;
  st.marks = song.marks.map((m) => ({ ...m }));
  st.lineColors = song.lineColors.map((m) => ({ ...m }));
  st.seeded = song.seeded;
  st.prevLines = rightText.value.split('\n');
  st.leftPin = null;
  setSongTitle(song.title);
  const pos = Math.min(song.caret || 0, rightText.value.length);
  rightText.setSelectionRange(pos, pos);
}

/** 右のノートのスクロールを、その曲で最後に見ていた位置に戻す */
function restoreScroll(song) {
  rightScroll.scrollTop = song.scroll || 0;
  leftScroll.scrollTop = 0;
  syncFromRight();
}

/** 曲を切り替える */
function switchSong(id, { quiet = false } = {}) {
  const next = songs.find((x) => x.id === id);
  if (!next) return;
  if (next === cur) {
    renderSongBar();
    return;
  }
  persist();
  cur = next;
  loadSong(cur);
  update();
  restoreScroll(cur);
  player?.setSong(cur.id);
  persist();
  if (isNarrow()) setTab(mainTab());
  if (!quiet) showMsg(`「${songLabel(cur).text}」に切り替えました`);
}

/** 前後の曲へ（Ctrl+Alt+← / →） */
function stepSong(delta) {
  if (songs.length < 2) return;
  const i = songs.indexOf(cur);
  switchSong(songs[(i + delta + songs.length) % songs.length].id);
}

/** 「＋」: 新しい曲を足して、その曲にする */
function addSong() {
  // 空の新しい曲がすでにあれば、それを使う
  const blank = songs.find((x) => x !== cur && isEmptySong(x));
  if (blank) {
    switchSong(blank.id, { quiet: true });
  } else if (cur && isEmptySong(syncedCur())) {
    showMsg('この曲はまだ空です。左のノートに歌詞を貼り付けてください');
    return;
  } else {
    const song = emptySong();
    songs.push(song);
    switchSong(song.id, { quiet: true });
  }
  showMsg('新しい曲です。左のノートに元の歌詞を貼り付けてください');
}

function syncedCur() {
  syncCurrent();
  return cur;
}

/** 「曲を削除」: 確認してから今の曲を一覧から消す（曲のファイルも）。最後の 1 曲なら空にする */
function deleteSong() {
  const song = syncedCur();
  const file = player?.songName();
  if (isEmptySong(song) && !file) {
    if (songs.length > 1) removeSong(song);
    return;
  }
  const label = songLabel(song).text;
  if (!confirm(`曲「${label}」を削除します（曲名・左右のノート` + (file ? `・曲のファイル「${file}」` : '') + '）。\n' +
      (cloud?.enabled ? '同期している他の端末からも消えます。\n' : '') + 'よろしいですか？')) return;
  removeSong(song);
  showMsg(`曲「${label}」を削除しました`);
}

function removeSong(song) {
  const i = songs.indexOf(song);
  player?.forgetSong(song.id);
  songs.splice(i, 1);
  if (songs.length === 0) songs.push(emptySong());
  // 消した曲へは書き戻さずに、隣の曲にする
  cur = songs[Math.min(i, songs.length - 1)];
  loadSong(cur);
  update();
  restoreScroll(cur);
  player?.setSong(cur.id);
  persist();
  if (isNarrow()) setTab(mainTab());
}

// 曲ごとの Suno のリンク -------------------------------------------------------

/** 貼り付けた文字から URL を取り出す（Suno の共有の文のように前後に文が付いていてもよい）。無ければ '' */
function urlFromText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s<>"']+/);
  if (!m) return '';
  try {
    return new URL(m[0]).href;
  } catch {
    return '';
  }
}

function isSunoUrl(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)suno\.(com|ai)$/.test(host);
  } catch {
    return false;
  }
}

/** 曲名の横の「Suno ↗」（リンクがあるとき）と、登録・変更のボタン */
function renderSuno() {
  const url = cur?.suno || '';
  const link = $('lnkSuno');
  const btn = $('btnSuno');
  link.hidden = !url;
  if (url) {
    link.href = url;
    link.title = `この曲を Suno で開く\n${url}`;
  } else {
    link.removeAttribute('href');
  }
  btn.textContent = url ? '✎' : '＋ Suno';
  btn.title = url ? 'Suno のリンクを変更する' : 'この曲の Suno のリンクを登録する';
  btn.setAttribute('aria-label', btn.title);
}

function openSunoDialog() {
  const dlg = $('dlgSuno');
  const input = $('dlgSunoUrl');
  const song = cur;
  input.value = song.suno;
  $('dlgSunoRemove').hidden = !song.suno;
  dlg.addEventListener('close', () => {
    if (song !== cur) return;   // 開いている間に他の端末の内容で曲が変わった
    let url = song.suno;
    if (dlg.returnValue === 'remove') {
      url = '';
    } else if (dlg.returnValue === 'ok') {
      const text = input.value.trim();
      url = text === '' ? '' : urlFromText(text);
      if (text !== '' && !url) {
        alert('リンクを読み取れませんでした。「https://」で始まるリンクを貼り付けてください。');
        return;
      }
      if (url && !isSunoUrl(url) && !confirm(`Suno のリンクではないようです。このまま登録しますか？\n${url}`)) return;
    } else {
      return;
    }
    if (url === song.suno) return;
    song.suno = url;
    song.updatedAt = Date.now();
    persist();
    showMsg(url ? 'Suno のリンクを登録しました' : 'Suno のリンクを外しました');
  }, { once: true });
  dlg.returnValue = '';
  dlg.showModal();
  if (!song.suno) input.focus();
}

async function pasteSunoUrl() {
  const input = $('dlgSunoUrl');
  try {
    const text = await navigator.clipboard.readText();
    input.value = urlFromText(text) || text.trim();
  } catch {
    alert('このブラウザではボタンからの貼り付けが許可されていません。欄を長押し（右クリック）して貼り付けてください。');
    input.focus();
  }
}

/** 曲名（入力は任意）を入れ、タブの題名にも出す */
function setSongTitle(title) {
  songTitle.value = typeof title === 'string' ? title : '';
  showSongTitle();
}

function showSongTitle() {
  const t = songTitle.value.trim();
  document.title = t ? `${t} - Lyricker` : 'Lyricker';
}

// 曲の帯（切り替え） ------------------------------------------------------------

/** 曲の説明（一覧と、つまみの吹き出しに出す） */
function songInfo(song) {
  const p = songProgress(song);
  return [agoText(song.updatedAt), p.total ? `緑 ${p.green}/${p.total} 行` : ''].filter(Boolean).join('・');
}

function progressPct(song) {
  const p = songProgress(song);
  return p.total ? Math.round((p.green / p.total) * 100) : 0;
}

/** 広い画面: 曲を横に並べる。狭い画面: 一覧を開くボタンに曲の数を出す */
function renderSongBar() {
  const tabs = $('songTabs');
  let html = '';
  for (const song of songs) {
    const lb = songLabel(song);
    const active = song === cur;
    html += `<button type="button" role="tab" class="song-chip${lb.untitled ? ' untitled' : ''}" ` +
      `aria-selected="${active}" data-id="${esc(song.id)}" style="--p:${progressPct(song)}%" ` +
      `title="${esc(lb.text)}${songInfo(song) ? `\n${esc(songInfo(song))}` : ''}">${esc(lb.text)}</button>`;
  }
  if (tabs.innerHTML !== html) {
    tabs.innerHTML = html;
    tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  const i = songs.indexOf(cur);
  $('songCount').textContent = `${i + 1}/${songs.length}`;
  $('btnSongList').title = `曲の一覧（${songs.length} 曲）`;
  renderSuno();
}

/** 曲の一覧（狭い画面の ▾）。押した曲に切り替える */
function openSongList() {
  syncCurrent();
  const dlg = $('dlgSongs');
  const list = $('songList');
  list.innerHTML = '';
  for (const song of songs) {
    const lb = songLabel(song);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(song === cur));
    btn.className = lb.untitled ? 'untitled' : '';
    btn.style.setProperty('--p', `${progressPct(song)}%`);
    btn.innerHTML = `<span class="name">${esc(lb.text)}</span><span class="sub">${esc(songInfo(song))}</span>`;
    btn.addEventListener('click', () => {
      dlg.close();
      switchSong(song.id);
    });
    list.appendChild(btn);
  }
  dlg.returnValue = '';
  dlg.showModal();
  list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

// 左のノート（貼り付けで読み込む） --------------------------------------------

/** 貼り付けた文字から取り除くもの（AI の出力などに付いてくる太字の印 **） */
function cleanPasted(text) {
  return text.replaceAll('**', '');
}

function loadLeft(text) {
  text = cleanPasted(text).replace(/\r\n?/g, '\n');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (text === '') return;
  st.left = text.split('\n');
  // 新規のときは右にも同じ内容を読み込む
  if (!st.seeded || rightText.value === '') {
    rightText.value = text;
    st.marks = [];
    st.lineColors = [];
    st.prevLines = rightText.value.split('\n');
    rightText.setSelectionRange(0, 0);
  }
  st.seeded = true;
  leftPaste.value = '';
  update();
  persist();
  if (isNarrow()) setTab('right');
  showMsg('元の歌詞を読み込みました');
}

/** 「左にのみ貼付」: クリップボードの内容で左のノートだけを置き換える。右のノートはそのまま。
 *  左に内容があるときは確認する（左は Ctrl+Z で戻せないため） */
async function pasteLeftOnly() {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    alert('このブラウザではボタンからの貼り付けが許可されていません。');
    return;
  }
  text = cleanPasted(text ?? '').replace(/\r\n?/g, '\n');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (text === '') {
    showMsg('クリップボードが空です');
    return;
  }
  if (text === st.left.join('\n')) {
    showMsg('左のノートはクリップボードの内容と同じです');
    return;
  }
  if (st.left.length > 0 &&
      !confirm('左のノートをクリップボードの内容で置き換えます（右のノートはそのままです）。よろしいですか？\n（元に戻せません）')) return;
  st.left = text.split('\n');
  st.seeded = true;
  st.leftPin = null;
  leftPaste.value = '';
  update();
  persist();
  showMsg('クリップボードの内容を左のノートに貼り付けました');
}

async function pasteFromClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) {
      showMsg('クリップボードが空です');
      return;
    }
    loadLeft(text);
  } catch {
    alert('このブラウザではボタンからの貼り付けが許可されていません。\n' +
      '左のノートの枠を長押し（PC は右クリック）して「貼り付け」を選ぶか、Ctrl+V で貼り付けてください。');
    leftPaste.focus();
  }
}

// 戻す・コピー ------------------------------------------------------------------

/** 右のノートの指定行を元の歌詞に戻す。変更した行は元の内容に、追加した行は削除し、
 *  指定行の直前で削除した行（左の − の行）は元に戻す */
function revertLines() {
  if (!st.left.length) return;
  const lines = rightLines();
  const [a, b] = targetLines();
  const rowA = a > 0 && st.rightRowOf[a - 1] >= 0 ? st.rightRowOf[a - 1] + 1 : 0;
  const rowB = b >= lines.length - 1 ? st.rows.length - 1 : st.rightRowOf[b];
  const out = [];
  st.rows.forEach((r, i) => {
    if (i >= rowA && i <= rowB) {
      if (r.left >= 0) out.push(st.left[r.left]);
    } else if (r.right >= 0) {
      out.push(lines[r.right]);
    }
  });
  const text = out.join('\n');
  if (text === rightText.value) {
    showMsg('戻す変更はありません');
    return;
  }
  // カーソルは戻した範囲の先頭の行へ
  let k = 0;
  for (let i = 0; i < rowA; i++) if (st.rows[i].right >= 0) k++;
  replaceRight(text, lineStart(text, k));
  showMsg('元の歌詞に戻しました（Ctrl+Z で取り消せます）');
}

/** 左のカーソル行を、右のノートの対応する行に上書きする。
 *  右で消した行（左の − の行）は、右の同じ位置に差し込む */
function copyLeftLineToRight() {
  if (!st.left.length) return;
  const i = leftCaretRow();
  const r = st.rows[i];
  if (!r) {
    showMsg('コピーする左の行をクリックしてください');
    return;
  }
  if (r.left < 0) {
    showMsg('左のこの行は空いています（右にしか無い行の位置）');
    return;
  }
  const lines = rightLines();
  const line = st.left[r.left];
  let k = r.right;
  if (k >= 0) {
    if (lines[k] === line) {
      showMsg('右の行は左と同じです');
      return;
    }
    lines[k] = line;
  } else {
    // 次に右の行がある位置の前へ入れる。無ければ末尾
    k = lines.length;
    for (let j = i + 1; j < st.rows.length; j++) {
      if (st.rows[j].right >= 0) {
        k = st.rows[j].right;
        break;
      }
    }
    lines.splice(k, 0, line);
  }
  const text = lines.join('\n');
  replaceRight(text, lineStart(text, k));
  scrollRowIntoView(rightScroll, rightRows.children[k]);
  showMsg('左の行を右のノートにコピーしました（Ctrl+Z で取り消せます）');
}

function revertAll() {
  if (!st.left.length) return;
  const text = st.left.join('\n');
  if (text === rightText.value) {
    showMsg('右のノートは元の歌詞と同じです');
    return;
  }
  if (rightText.value !== '' &&
      !confirm('右のノート全体を元の歌詞に戻します。よろしいですか？\n（Ctrl+Z で取り消せます）')) return;
  replaceRight(text, 0);
}

/** 「全文ペースト」: 確認してから、クリップボードの内容で右のノート全体を置き換える */
async function pasteRightAll() {
  // iOS などはボタンを押した直後でないと読めないので、確認より先に読み取る
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    alert('このブラウザではボタンからの貼り付けが許可されていません。\n' +
      '右のノートで全て選択してから、長押し（PC は右クリック）→「貼り付け」か Ctrl+V で貼り付けてください。');
    return;
  }
  text = cleanPasted(text ?? '').replace(/\r\n?/g, '\n');
  if (text === '') {
    showMsg('クリップボードが空です');
    return;
  }
  if (text === rightText.value) {
    showMsg('右のノートはクリップボードの内容と同じです');
    return;
  }
  if (!confirm('右のノート全体をクリップボードの内容で置き換えます。よろしいですか？\n（Ctrl+Z で取り消せます）')) return;
  replaceRight(text, 0);
  rightScroll.scrollTop = 0;
  showMsg('クリップボードの内容を右のノートに貼り付けました');
}

async function copyRight() {
  const text = rightText.value;
  if (text === '') {
    showMsg('右のノートが空です');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // 古いブラウザ向け
    const sel = [rightText.selectionStart, rightText.selectionEnd];
    rightText.focus({ preventScroll: true });
    rightText.select();
    document.execCommand('copy');
    rightText.setSelectionRange(sel[0], sel[1]);
  }
  showMsg('右のノートの全文をコピーしました');
  const btn = $('btnCopy');
  btn.classList.add('done');
  clearTimeout(copyFlashTimer);
  copyFlashTimer = setTimeout(() => btn.classList.remove('done'), 1000);
}
let copyFlashTimer;

// 差異の移動 ------------------------------------------------------------------

function scrollRowIntoView(scroller, row) {
  if (!row) return;
  const top = row.offsetTop;
  if (top < scroller.scrollTop || top + row.offsetHeight > scroller.scrollTop + scroller.clientHeight) {
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
  }
}

function gotoDiff(back) {
  // 狭い画面で左を見ているときは、左のノートの中で移動する
  if (isNarrow() && settings.tab === 'left') {
    const from = Math.floor(leftScroll.scrollTop / lineHeight());
    const idx = findDiff(st.rows.map(isDiffRow), from, back);
    if (idx < 0) return showMsg('これ以上、差異はありません');
    leftScroll.scrollTop = leftRows.children[idx].offsetTop;
    return;
  }
  // カーソル行はその場で数え直す（selectionchange は少し遅れて届くことがある）
  const idx = findDiff(st.rightDiff, lineOfPos(rightText.value, rightText.selectionStart), back);
  if (idx < 0) return showMsg('これ以上、差異はありません');
  const pos = lineStart(rightText.value, idx);
  if (!isNarrow()) rightText.focus({ preventScroll: true });
  rightText.setSelectionRange(pos, pos);
  updateCaret();
  scrollRowIntoView(rightScroll, rightRows.children[idx]);
}

function findDiff(flags, from, back) {
  if (back) {
    for (let i = Math.min(from, flags.length) - 1; i >= 0; i--) if (flags[i]) return i;
  } else {
    for (let i = from + 1; i < flags.length; i++) if (flags[i]) return i;
  }
  return -1;
}

// スクロールの同期（広い画面） --------------------------------------------------

function lineHeight() {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lh')) || 24;
}

let ignoreLeftScroll = false;
let ignoreRightScroll = false;

function syncFromRight() {
  if (ignoreRightScroll) { ignoreRightScroll = false; return; }
  if (isNarrow() || !settings.sync) return;
  const lh = lineHeight();
  const pos = rightScroll.scrollTop / lh;
  const k = Math.floor(pos);
  let r;
  if (k < st.rightRowOf.length && st.rightRowOf[k] >= 0) r = st.rightRowOf[k] + (pos - k);
  else r = st.rows.length + (pos - st.rightRowOf.length);
  setScroll(leftScroll, Math.max(0, r) * lh, rightScroll.scrollLeft, true);
}

function syncFromLeft() {
  if (ignoreLeftScroll) { ignoreLeftScroll = false; return; }
  if (isNarrow() || !settings.sync) return;
  const lh = lineHeight();
  const pos = leftScroll.scrollTop / lh;
  const r = Math.floor(pos);
  let k = -1;
  let frac = 0;
  for (let i = r; i < st.rows.length; i++) {
    if (st.rows[i].right >= 0) {
      k = st.rows[i].right;
      if (i === r) frac = pos - r;
      break;
    }
  }
  if (k < 0) k = st.rightRowOf.length + (r - st.rows.length);
  setScroll(rightScroll, Math.max(0, k + frac) * lh, leftScroll.scrollLeft, false);
}

function setScroll(el, top, left, isLeft) {
  if (Math.abs(el.scrollTop - top) < 1 && Math.abs(el.scrollLeft - left) < 1) return;
  if (isLeft) ignoreLeftScroll = true;
  else ignoreRightScroll = true;
  el.scrollTop = top;
  el.scrollLeft = left;
}

// 右のノートのダブルクリックで 1 文字を反転表示する ------------------------------

function charAtPoint(x, y) {
  // 入力欄は文字が透明なので、下に重ねた行から文字の位置を調べる
  rightText.style.pointerEvents = 'none';
  let node = null;
  let offset = 0;
  try {
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) { node = r.startContainer; offset = r.startOffset; }
    } else if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) { node = p.offsetNode; offset = p.offset; }
    }
  } finally {
    rightText.style.pointerEvents = '';
  }
  if (!node || node.nodeType !== Node.TEXT_NODE) return null;
  const tx = node.parentElement?.closest('.tx');
  const row = tx?.parentElement;
  if (!tx || !row || row.parentElement !== rightRows) return null;

  // クリックした位置を含む文字を、前後の候補から選ぶ
  const range = document.createRange();
  let local = -1;
  for (const cand of [offset, offset - 1]) {
    if (cand < 0 || cand >= node.length) continue;
    range.setStart(node, cand);
    range.setEnd(node, cand + 1);
    const rect = range.getBoundingClientRect();
    if (x >= rect.left - 1 && x <= rect.right + 1) { local = cand; break; }
  }
  if (local < 0) return null;

  // 行の中での位置（反転表示の span で分かれている分を足す）
  let ch = local;
  const walker = document.createTreeWalker(tx, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t && t !== node; t = walker.nextNode()) ch += t.length;
  const text = rightText.value.split('\n')[[...rightRows.children].indexOf(row)] ?? '';
  // サロゲートペアの後半なら前半に寄せる
  if (ch > 0 && /[\udc00-\udfff]/.test(text[ch]) && /[\ud800-\udbff]/.test(text[ch - 1])) ch--;
  return { line: [...rightRows.children].indexOf(row), ch };
}

function onRightDoubleClick(e) {
  const hit = charAtPoint(e.clientX, e.clientY);
  // ダブルクリックでの単語選択はしない（カーソルだけ置く）
  const end = rightText.selectionEnd;
  rightText.setSelectionRange(end, end);
  if (!hit) return;
  const idx = st.marks.findIndex((m) => m.line === hit.line && Math.abs(m.ch - hit.ch) <= MARK_TOLERANCE);
  if (idx >= 0) st.marks.splice(idx, 1);
  else st.marks.push(hit);
  renderRight();
  updateCaret();
  persistSoon();
}

// 画面の切り替え・文字の大きさ ---------------------------------------------------

/** 狭い画面（縦向き）で最初に出すタブ。編集するのは右のノートなので右。
 *  新規（左右とも空）のときだけ、まず貼り付けの画面（左）を出す */
function mainTab() {
  return st.left.length === 0 && rightText.value === '' ? 'left' : 'right';
}

function setTab(tab) {
  settings.tab = tab;
  document.body.dataset.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  }
  saveSettings();
}

function applyLayout() {
  const narrow = isNarrow();
  document.body.classList.toggle('wrap', narrow);
  rightText.setAttribute('wrap', narrow ? 'soft' : 'off');
  // iPhone は 16px 未満の入力欄に触れると画面を拡大してしまうので、狭い画面では 16px 以上
  const fs = narrow ? Math.max(16, settings.fontSize) : settings.fontSize;
  document.documentElement.style.setProperty('--fs', fs + 'px');
  document.documentElement.style.setProperty('--lh', Math.round(fs * 1.6) + 'px');
  document.documentElement.style.setProperty('--ai-h', settings.aiHeight + 'px');
}

function changeFont(delta) {
  settings.fontSize = Math.min(28, Math.max(11, settings.fontSize + delta));
  saveSettings();
  applyLayout();
  syncFromRight();
}

function initSplitter() {
  const split = $('aiSplit');
  split.addEventListener('pointerdown', (e) => {
    split.setPointerCapture(e.pointerId);
    const main = $('main').getBoundingClientRect();
    const move = (ev) => {
      settings.aiHeight = Math.round(Math.min(main.height - 200, Math.max(120, main.bottom - ev.clientY - 6)));
      applyLayout();
    };
    const up = () => {
      split.removeEventListener('pointermove', move);
      split.removeEventListener('pointerup', up);
      saveSettings();
    };
    split.addEventListener('pointermove', move);
    split.addEventListener('pointerup', up);
  });
}

// AI ------------------------------------------------------------------------

const selProvider = $('selProvider');
const selAccount = $('selAccount');
const inpModel = $('inpModel');
const selPrompt = $('selPrompt');
const aiPrompt = $('aiPrompt');
const aiResult = $('aiResult');
let aiAbort = null;

function currentProvider() {
  return findProvider(selProvider.value) || getProviders()[0];
}

/** AI ごとの設定（キーの一覧とモデル）。accounts の t と deleted は、他の端末と合わせるための時刻 */
function providerConfig(p) {
  const all = settings.providers;
  if (!all[p.id]) all[p.id] = { account: '', accounts: {}, model: '' };
  if (!all[p.id].deleted) all[p.id].deleted = {};
  return all[p.id];
}

/** 他の端末と同期する APIキーの一覧（どのキーを選んでいるかは端末ごとなので含めない） */
function getSecrets() {
  const providers = {};
  for (const [pid, cfg] of Object.entries(settings.providers)) {
    const accounts = {};
    for (const [name, a] of Object.entries(cfg.accounts || {})) {
      accounts[name] = { key: a.key, model: a.model || '', t: a.t || 0 };
    }
    providers[pid] = { accounts, deleted: { ...(cfg.deleted || {}) } };
  }
  return { providers };
}

/** 他の端末と合わせた APIキーの一覧を入れる */
function applySecrets(merged) {
  for (const [pid, m] of Object.entries(merged.providers || {})) {
    const cfg = settings.providers[pid] || (settings.providers[pid] = { account: '', accounts: {}, model: '' });
    cfg.accounts = m.accounts || {};
    cfg.deleted = m.deleted || {};
  }
  saveSettings();
  refreshAccounts(providerConfig(currentProvider()).account);
  showMsg('他の端末の APIキーを読み込みました');
}

function currentAccount() {
  const cfg = providerConfig(currentProvider());
  const name = selAccount.value;
  return cfg.accounts[name] ? { name, ...cfg.accounts[name] } : null;
}

function refreshProviders() {
  selProvider.innerHTML = getProviders()
    .map((p) => `<option value="${esc(p.id)}">${esc(p.displayName)}</option>`).join('');
  selProvider.value = findProvider(settings.provider) ? settings.provider : getProviders()[0].id;
}

/** キーの一覧を作り直して selectName を選ぶ（空なら前回選んでいたキー）。
 *  モデル欄も、選んだキーで使っていたモデルに入れ替える */
function refreshAccounts(selectName) {
  const p = currentProvider();
  const cfg = providerConfig(p);
  const names = Object.keys(cfg.accounts);
  selAccount.innerHTML = names.length
    ? names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')
    : '<option value="">（未登録）</option>';
  const want = selectName || cfg.account;
  selAccount.value = names.includes(want) ? want : (names[0] || '');
  cfg.account = selAccount.value;
  const acct = currentAccount();
  inpModel.value = acct?.model || cfg.model || p.defaultModel;
  $('modelList').innerHTML = '';
  $('btnKeyEdit').disabled = !acct;
  $('btnKeyDelete').disabled = !acct;
  saveSettings();
}

/** モデル欄の内容を、選んでいるキー（キーが無ければ AI 全体）の設定として覚える */
function saveModel() {
  const cfg = providerConfig(currentProvider());
  const model = inpModel.value.trim();
  const name = selAccount.value;
  const acct = cfg.accounts[name];
  if (acct) {
    if (acct.model !== model) {
      acct.model = model;
      acct.t = Date.now();
      cloud?.schedule();
    }
  } else {
    cfg.model = model;
  }
  saveSettings();
}

/** APIキーの入力画面。{ name, key } か、取り消したら null */
function openKeyDialog({ title, name = '', key = '', nameEditable = true }) {
  const dlg = $('dlgKey');
  $('dlgKeyTitle').textContent = title;
  $('dlgKeyName').value = name;
  $('dlgKeyName').readOnly = !nameEditable;
  $('dlgKeyValue').value = key;
  $('dlgKeyHelp').innerHTML = currentProvider().keyHelp || '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      if (dlg.returnValue !== 'ok') return resolve(null);
      resolve({ name: $('dlgKeyName').value.trim(), key: $('dlgKeyValue').value.trim() });
    }, { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    (nameEditable ? $('dlgKeyName') : $('dlgKeyValue')).focus();
  });
}

async function addKey() {
  const p = currentProvider();
  const cfg = providerConfig(p);
  const res = await openKeyDialog({ title: `${p.displayName} の APIキーを追加` });
  if (!res || !res.name || !res.key) {
    if (res) alert('キー名と APIキーの両方を入力してください。');
    return false;
  }
  if (cfg.accounts[res.name] &&
      !confirm(`「${res.name}」は既にあります。キーを置き換えますか？`)) return false;
  saveModel();
  cfg.accounts[res.name] = {
    key: res.key,
    model: cfg.accounts[res.name]?.model || inpModel.value.trim() || p.defaultModel,
    t: Date.now(),
  };
  delete cfg.deleted[res.name];
  refreshAccounts(res.name);
  cloud?.schedule();
  showMsg(`APIキー「${res.name}」を登録しました`);
  return true;
}

async function editKey() {
  const acct = currentAccount();
  if (!acct) return;
  const res = await openKeyDialog({ title: `APIキー「${acct.name}」を変更`, name: acct.name, key: acct.key, nameEditable: false });
  if (!res) return;
  if (!res.key) {
    alert('キーを消すときは「削除」を使ってください。');
    return;
  }
  const a = providerConfig(currentProvider()).accounts[acct.name];
  a.key = res.key;
  a.t = Date.now();
  saveSettings();
  cloud?.schedule();
  showMsg('APIキーを変更しました');
}

function deleteKey() {
  const acct = currentAccount();
  if (!acct) return;
  if (!confirm(`APIキー「${acct.name}」を削除しますか？\n（同期している他の端末からも削除されます）`)) return;
  const cfg = providerConfig(currentProvider());
  delete cfg.accounts[acct.name];
  // 削除したことを他の端末にも伝えるため、時刻を残す
  cfg.deleted[acct.name] = Date.now();
  refreshAccounts('');
  cloud?.schedule();
}

async function fetchModels() {
  const p = currentProvider();
  const acct = currentAccount();
  if (!acct) {
    alert('モデル一覧の取得には APIキーが必要です。「追加」から登録してください。');
    return;
  }
  const btn = $('btnModels');
  btn.disabled = true;
  try {
    const names = await p.listModels({ apiKey: acct.key });
    $('modelList').innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
    showMsg(`モデルを ${names.length} 件取得しました。モデル欄から選べます`);
    inpModel.focus();
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
}

function refreshPrompts(selectName) {
  selPrompt.innerHTML = '<option value="">（選択してください）</option>' +
    prompts.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
  selPrompt.value = prompts.some((p) => p.name === selectName) ? selectName : '';
  settings.prompt = selPrompt.value;
  $('btnPromptDelete').disabled = !selPrompt.value;
  saveSettings();
}

function selectPrompt() {
  const p = prompts.find((x) => x.name === selPrompt.value);
  if (p) aiPrompt.value = p.text;
  settings.prompt = selPrompt.value;
  $('btnPromptDelete').disabled = !selPrompt.value;
  saveSettings();
}

function savePrompt() {
  const text = aiPrompt.value.trim();
  if (!text) {
    alert('保存する指示を、指示の欄に入力してください。');
    return;
  }
  const name = (prompt('指示の名前（同じ名前があれば上書きします）', selPrompt.value) || '').trim();
  if (!name) return;
  const idx = prompts.findIndex((p) => p.name === name);
  if (idx >= 0 && name !== selPrompt.value && !confirm(`「${name}」は既にあります。上書きしますか？`)) return;
  if (idx >= 0) prompts[idx].text = text;
  else prompts.push({ name, text });
  if (!savePrompts(prompts)) alert('指示の一覧を保存できませんでした。');
  refreshPrompts(name);
  cloud?.schedule();
  showMsg(`指示「${name}」を保存しました`);
}

function deletePrompt() {
  const name = selPrompt.value;
  if (!name || !confirm(`指示「${name}」を一覧から削除しますか？`)) return;
  prompts = prompts.filter((p) => p.name !== name);
  savePrompts(prompts);
  refreshPrompts('');
  cloud?.schedule();
}

function setAIBusy(busy) {
  const run = $('btnRun');
  run.textContent = busy ? '中止 ■' : '実行 ▶';
  run.classList.toggle('busy', busy);
  selProvider.disabled = busy;
  selAccount.disabled = busy;
  inpModel.disabled = busy;
  $('btnApply').disabled = busy || !st.aiResult;
}

/** AI の応答の前後の空行と、全体を囲む ``` と、太字の印 ** を取り除く */
function cleanResult(text) {
  const lines = cleanPasted(text).replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length >= 2 && lines[0].trim().startsWith('```') && lines[lines.length - 1].trim() === '```') {
    lines.pop();
    lines.shift();
  }
  return lines.join('\n');
}

async function runAI() {
  if (aiAbort) {
    aiAbort.abort();
    return;
  }
  const p = currentProvider();
  let acct = currentAccount();
  if (!acct) {
    if (!(await addKey())) return;
    acct = currentAccount();
    if (!acct) return;
  }
  // 自由文の欄に書いてあれば、指示の代わりにそれを送る
  const inpFree = $('inpFree');
  const free = inpFree.value.trim();
  const instruction = free || aiPrompt.value.trim();
  if (!instruction) {
    alert('指示を一覧から選ぶか、指示の欄に入力してください。');
    return;
  }
  const hasLyrics = rightText.value.trim() !== '';
  if (!free && !hasLyrics) {
    alert('右のノートが空です。');
    return;
  }
  const model = inpModel.value.trim() || p.defaultModel;
  inpModel.value = model;
  saveModel();

  // 右のノートが空なら、自由文だけを送る
  const promptText = hasLyrics
    ? `${instruction}\n\n--- 対象テキスト ---\n${rightText.value}`
    : instruction;
  inpFree.value = '';
  aiAbort = new AbortController();
  st.aiResult = '';
  aiResult.value = 'AI に問い合わせています…';
  setAIBusy(true);
  try {
    st.aiResult = cleanResult(await p.generate({ apiKey: acct.key, model, prompt: promptText, signal: aiAbort.signal }));
    aiResult.value = st.aiResult;
  } catch (e) {
    aiResult.value = '';
    if (e.name === 'AbortError') showMsg('AI への問い合わせを中止しました');
    else alert(e instanceof AIError ? e.message : 'エラー: ' + e.message);
  } finally {
    aiAbort = null;
    setAIBusy(false);
  }
}

function applyAIResult() {
  if (!st.aiResult || aiAbort) return;
  if (isNarrow()) setTab('right');
  replaceRight(st.aiResult, 0);
  rightScroll.scrollTop = 0;
  showMsg('AI の応答を右のノートに反映しました（Ctrl+Z で取り消せます）');
}

// 他の端末との同期（GitHub の Gist） ---------------------------------------------

let cloud = null;

/**
 * 同期で合わせた内容（全曲）をこの端末に入れる。start は合わせ始めたときのこの端末の曲で、
 * そのあと（通信を待っている間）に編集した曲は、編集した内容のまま残す
 */
function applyRemote(data, start = []) {
  syncCurrent();
  const startOf = new Map(start.map((x) => [x.id, x]));
  const localOf = new Map(songs.map((x) => [x.id, x]));
  const incoming = new Set();
  const next = [];
  let changed = false;
  let curChanged = false;
  for (const raw of data.songs || []) {
    const r = cleanSong(raw);
    if (!r || incoming.has(r.id)) continue;
    incoming.add(r.id);
    const l = localOf.get(r.id);
    const s0 = startOf.get(r.id);
    if (l && s0 && !sameContent(l, s0)) {
      next.push(l);   // 通信中に編集した
      continue;
    }
    if (l && sameContent(l, r)) {
      l.updatedAt = r.updatedAt;
      l.created = r.created;
      next.push(l);
      continue;
    }
    changed = true;
    if (l === cur) curChanged = true;
    next.push({ ...r, caret: l?.caret || 0, scroll: l?.scroll || 0 });
  }
  for (const l of songs) {
    if (incoming.has(l.id)) continue;
    // 通信中に足した曲は残す。それ以外は他の端末で削除された曲
    if (!startOf.has(l.id)) {
      next.push(l);
    } else {
      changed = true;
      player?.forgetSong(l.id);
    }
  }
  if (next.length === 0) next.push(emptySong());
  songs = sortSongs(next);
  const keep = songs.find((x) => x.id === cur?.id);
  if (!keep || curChanged) {
    const caret = rightText.selectionStart;
    const scroll = rightScroll.scrollTop;
    cur = keep || songs[0];
    loadSong(cur);
    if (keep) {
      // 同じ曲の中身が変わっただけなら、カーソルとスクロールはそのまま
      const pos = Math.min(caret, rightText.value.length);
      rightText.setSelectionRange(pos, pos);
    }
    update();
    if (keep) rightScroll.scrollTop = scroll;
    else restoreScroll(cur);
    if (!keep) player?.setSong(cur.id);
  } else {
    cur = keep;
  }
  if (Array.isArray(data.prompts)) {
    prompts = data.prompts.filter((p) => p && typeof p.name === 'string' && typeof p.text === 'string');
    savePrompts(prompts);
    refreshPrompts(settings.prompt);
    selectPrompt();
  }
  store.save('songs', { current: cur.id, list: songs });
  renderSongBar();
  if (changed) showMsg(`他の端末（${data.device || '不明'}）の内容を読み込みました`);
}

let lastSyncError = '';

function setSyncStatus(kind, text, detail = '') {
  const btn = $('btnSync');
  btn.dataset.kind = kind;
  $('syncText').textContent = text;
  btn.title = detail ? `${text}\n${detail}` : `他の端末との同期（${text}）`;
  // 同期できなくても、ほかの機能はそのまま使える。
  // 1 分ごとに同期を試すので、同じエラーが続く間は最初の 1 回だけ知らせる
  if (kind === 'error') {
    if (detail !== lastSyncError) showMsg(text + ': ' + detail.split('\n')[0]);
    lastSyncError = detail;
  } else if (kind === 'ok' || kind === 'off') {
    lastSyncError = '';
  }
}

function preview(song) {
  const title = song.title.trim() ? `曲名: ${song.title.trim()}\n` : '';
  const suno = song.suno ? `Suno: ${song.suno}\n` : '';
  return title + suno + (song.right === '' ? '（空）' : song.right);
}

/** 同じ曲を両方の端末で違うように変えていたとき、その曲をどちらにするか選んでもらう */
function resolveConflict(c, remote) {
  const dlg = $('dlgConflict');
  $('cfSong').textContent = `曲「${songLabel(c.local).text}」`;
  $('cfRemote').textContent = preview(c.remote);
  $('cfLocal').textContent = preview(c.local);
  const when = c.remote.updatedAt ? new Date(c.remote.updatedAt).toLocaleString('ja-JP') : '';
  $('cfRemoteInfo').textContent = `（${remote.device || '不明'}${when ? `・${when}` : ''}）`;
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      const v = dlg.returnValue;
      resolve(v === 'remote' || v === 'local' ? v : null);
    }, { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

/** 同期の画面で、トークンの入力欄を出すか（同期していないときと「トークンを変更」のときだけ） */
function showTokenInput(show) {
  $('dlgSyncTokenArea').hidden = !show;
  $('dlgSyncOk').hidden = !show;
  $('dlgSyncNow').hidden = show;
  $('dlgSyncChange').hidden = show;
  $('dlgSyncQr').hidden = show;
  if (show) $('dlgSyncToken').focus();
}

/** トークンを登録して同期を始める（同期の画面・QR コードの両方から使う） */
async function startSync(token) {
  persist();
  setSyncStatus('busy', '同期の準備中…');
  try {
    await cloud.setup(token);
  } catch (e) {
    setSyncStatus('error', '同期エラー', e.message);
    alert(e.message);
  }
}

function openSyncDialog() {
  const dlg = $('dlgSync');
  $('dlgSyncToken').value = '';
  $('dlgSyncStop').disabled = !cloud.enabled;
  $('dlgSyncHistory').disabled = !cloud.enabled;
  // 同期先の Gist の番号の頭を見せて、端末どうしで同じ所に同期しているか確かめられるようにする
  $('dlgSyncState').textContent = cloud.enabled
    ? `同期しています（${$('syncText').textContent}・同期先 Gist ${cloud.meta.gistId.slice(0, 7)}）。` +
      'トークンは登録済みなので、入れ直す必要はありません。'
    : 'まだ同期していません。';
  dlg.addEventListener('close', async () => {
    if (dlg.returnValue === 'now') {
      cloud.syncNow();
      return;
    }
    if (dlg.returnValue === 'history') {
      openHistoryDialog();
      return;
    }
    if (dlg.returnValue === 'stop') {
      if (confirm('この端末の同期を止めます。よろしいですか？\n（この端末の内容と、GitHub の Gist はそのまま残ります）')) cloud.stop();
      return;
    }
    if (dlg.returnValue !== 'ok') return;
    const token = $('dlgSyncToken').value.trim();
    if (!token) {
      alert('トークンを貼り付けてください。');
      return;
    }
    startSync(token);
  }, { once: true });
  dlg.returnValue = '';
  dlg.showModal();
  showTokenInput(!cloud.enabled);
}

// QR コードでトークンを他の端末に渡す ------------------------------------------------
//
// QR コードの中身は「この Lyricker の URL + #sync=トークン」。カメラで読み取ってリンクを開くと、
// 起動時に takeSyncFromUrl がトークンを取り出して同期を始める。# より後ろはサーバーに送られない。
// ホーム画面に追加した Lyricker（iPhone ではカメラから開く Safari と保存場所が別）のために、
// アプリの中のカメラでも読み取れるようにしてある（scanQr）。

const SYNC_HASH = '#sync=';
const scripts = new Map();

/** vendor/ の部品（普通のスクリプト）を必要になったときに読み込む */
function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => {
        scripts.delete(src);
        el.remove();
        reject(new Error('部品を読み込めませんでした。インターネットにつながっているか確かめてください。'));
      };
      document.head.append(el);
    }));
  }
  return scripts.get(src);
}

/** QR コードで渡す URL */
function syncUrl(token) {
  return `${location.origin}${location.pathname}${SYNC_HASH}${encodeURIComponent(token)}`;
}

/** 読み取った文字から GitHub のトークンを取り出す（URL でも、トークンそのものでも）。無ければ '' */
function tokenFromText(text) {
  let t = String(text || '').trim();
  const i = t.indexOf(SYNC_HASH);
  if (i >= 0) {
    try {
      t = decodeURIComponent(t.slice(i + SYNC_HASH.length));
    } catch {
      return '';
    }
  }
  return /^(ghp_|github_pat_|gho_)[A-Za-z0-9_]+$/.test(t) ? t : '';
}

async function openQrDialog() {
  const box = $('qrImage');
  box.textContent = '作成中…';
  $('dlgQr').showModal();
  try {
    await loadScript('vendor/qr/qrcode.js');
    const qr = window.qrcode(0, 'M');
    qr.addData(syncUrl(cloud.meta.token));
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true, alt: '同期用の QR コード' });
  } catch (e) {
    box.textContent = e.message;
  }
}

/** カメラで QR コードを読み取り、トークンを返す（やめたら ''） */
async function scanQr() {
  const dlg = $('dlgScan');
  const video = $('scanVideo');
  const msg = $('scanMsg');
  let stream = null;
  let found = '';
  let open = true;
  msg.textContent = 'カメラを準備しています…';
  dlg.returnValue = '';
  const closed = new Promise((r) => dlg.addEventListener('close', r, { once: true }));
  dlg.showModal();
  closed.then(() => { open = false; });
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('この端末（ブラウザ）ではカメラを使えません。');
    await loadScript('vendor/qr/jsQR.js');
    if (!open) return '';
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    if (!open) return '';
    video.srcObject = stream;
    await video.play();
    msg.textContent = '他の端末に出した QR コードを、枠の中に映してください。';
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    await new Promise((resolve) => {
      const tick = () => {
        if (!open) return resolve();
        if (video.readyState >= 2 && video.videoWidth) {
          // 大きな映像のままだと遅いので、長い辺を 640 に縮めて探す
          const k = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.round(video.videoWidth * k);
          canvas.height = Math.round(video.videoHeight * k);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (code) {
            const token = tokenFromText(code.data);
            if (token) {
              found = token;
              dlg.close();
              return resolve();
            }
            msg.textContent = 'Lyricker の同期用の QR コードではありません。';
          }
        }
        requestAnimationFrame(tick);
      };
      tick();
    });
  } catch (e) {
    msg.textContent = e.name === 'NotAllowedError'
      ? 'カメラの使用が許可されていません。ブラウザ（端末）の設定でカメラを許可してください。'
      : e.message;
    await closed;
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
  return found;
}

/** 起動時、QR コードから開かれた（URL に #sync= が付いている）ならトークンを登録して同期を始める */
function takeSyncFromUrl() {
  if (!location.hash.startsWith(SYNC_HASH)) return;
  const token = tokenFromText(location.hash);
  // トークンが URL に残らないよう、すぐに消す（履歴も置き換える）
  history.replaceState(null, '', location.pathname + location.search);
  if (!token) {
    alert('QR コードの内容を読み取れませんでした。もう一度読み取ってください。');
    return;
  }
  if (cloud.enabled && cloud.meta.token === token) {
    setTimeout(() => alert('この端末は、すでにこのトークンで同期しています。'), 0);
    return;
  }
  setTimeout(() => {
    const text = cloud.enabled
      ? '別のトークンで同期しています。QR コードのトークンに切り替えて同期しますか？'
      : '他の端末と同期を始めますか？\n（この端末に、QR コードを出した端末と同じトークンを登録します）';
    if (confirm(text)) startSync(token);
  }, 0);
}

// 以前の同期内容から戻す ------------------------------------------------------------

function formatWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso || '';
  const y = d.getFullYear() !== new Date().getFullYear() ? `${d.getFullYear()}/` : '';
  return `${y}${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 版の中身の要約（一覧に出す）。歌詞が空なら empty */
function historySummary(data) {
  const list = songsFromData(data);
  const empty = list.every(isEmptySong);
  const names = list.filter((x) => !isEmptySong(x)).map((x) => `「${songLabel(x).text}」`);
  return { empty, text: `${data.device || '不明'}・${empty ? '（空）' : `${names.length} 曲 ${names.join('')}`}` };
}

/** 以前の版の曲を、この端末の同じ曲に戻す（この端末で削除していれば、足し直す） */
function restoreSongFrom(song) {
  syncCurrent();
  const now = Date.now();
  let target = songs.find((x) => x.id === song.id);
  if (!target) {
    target = { ...song, caret: 0, scroll: 0 };
    songs.push(target);
    sortSongs(songs);
  } else {
    Object.assign(target, {
      title: song.title, suno: song.suno, left: song.left.slice(), right: song.right,
      marks: song.marks.map((m) => ({ ...m })), lineColors: song.lineColors.map((m) => ({ ...m })),
      seeded: song.seeded, caret: 0, scroll: 0,
    });
  }
  target.updatedAt = now;
  if (target === cur) {
    loadSong(cur);
    update();
    restoreScroll(cur);
    persist();
  } else {
    switchSong(target.id, { quiet: true });
  }
}

async function openHistoryDialog() {
  const dlg = $('dlgHistory');
  const list = $('hsList');
  const msg = $('hsMsg');
  const restoreBtn = $('hsRestore');
  const pick = $('hsSong');
  const loaded = new Map();   // 版 → 中身（読み込み中は Promise）
  let selected = null;        // { item, songs }
  let open = true;
  list.innerHTML = '';
  pick.innerHTML = '';
  pick.disabled = true;
  $('hsLeft').textContent = '';
  $('hsRight').textContent = '';
  restoreBtn.disabled = true;
  msg.textContent = '一覧を読み込んでいます…';
  dlg.returnValue = '';
  dlg.showModal();

  const load = (version) => {
    if (!loaded.has(version)) loaded.set(version, cloud.readVersion(version));
    return loaded.get(version);
  };
  const showSong = () => {
    const song = selected?.songs[pick.selectedIndex];
    if (!song) return;
    $('hsLeft').textContent = song.left.join('\n') || '（空）';
    $('hsRight').textContent = (song.title.trim() ? `曲名: ${song.title.trim()}\n\n` : '') + (song.right || '（空）');
    restoreBtn.disabled = isEmptySong(song);
  };
  pick.onchange = showSong;
  const show = async (item, btn) => {
    selected = null;
    restoreBtn.disabled = true;
    pick.innerHTML = '';
    pick.disabled = true;
    for (const b of list.children) b.setAttribute('aria-selected', String(b === btn));
    $('hsLeft').textContent = '読み込んでいます…';
    $('hsRight').textContent = '';
    try {
      const data = await load(item.version);
      if (!btn.matches('[aria-selected="true"]')) return;   // 読み込み中に別の版を選んだ
      const vs = songsFromData(data);
      selected = { item, songs: vs };
      for (const song of vs) pick.add(new Option(songLabel(song).text));
      pick.disabled = vs.length < 2;
      // 今の曲と同じ曲があれば、それを選んでおく
      const i = vs.findIndex((x) => x.id === cur.id);
      pick.selectedIndex = Math.max(0, i);
      if (vs.length === 0) {
        $('hsLeft').textContent = '（空）';
        $('hsRight').textContent = '（空）';
      }
      showSong();
    } catch (e) {
      $('hsLeft').textContent = `読み込めませんでした。\n${e.message}`;
    }
  };

  dlg.addEventListener('close', () => {
    open = false;
    if (dlg.returnValue !== 'restore' || !selected) return;
    const song = selected.songs[pick.selectedIndex];
    if (!song) return;
    const label = songLabel(song).text;
    const exists = songs.some((x) => x.id === song.id);
    if (!confirm(`${formatWhen(selected.item.at)} の曲「${label}」に戻します。\n` +
        (exists ? 'この端末のその曲の曲名と左右のノートは置き換わり' : 'この曲はこの端末に無いので一覧に足し') +
        '、他の端末にも同期します（ほかの曲はそのままです）。よろしいですか？')) return;
    restoreSongFrom(song);
    showMsg(`${formatWhen(selected.item.at)} の曲「${label}」に戻しました`);
    cloud.schedule();
  }, { once: true });

  let items;
  try {
    items = await cloud.history();
  } catch (e) {
    msg.textContent = `一覧を読み込めませんでした。${e.message}`;
    return;
  }
  msg.textContent = `${items.length} 件`;
  const buttons = items.map((item, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', 'false');
    btn.innerHTML = `${esc(formatWhen(item.at))}${i === 0 ? '（今の内容）' : ''}<span class="sub">…</span>`;
    btn.addEventListener('click', () => show(item, btn));
    list.appendChild(btn);
    return btn;
  });
  // 各版の要約を少しずつ読み込んで一覧に出す（空にされた版がひと目で分かるように）
  let next = 0;
  const worker = async () => {
    while (open && next < items.length) {
      const i = next++;
      const sub = buttons[i].querySelector('.sub');
      try {
        const sum = historySummary(await load(items[i].version));
        sub.textContent = sum.text;
        buttons[i].classList.toggle('empty', sum.empty);
      } catch {
        sub.textContent = '読み込めませんでした';
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

/** 同期する内容。songs は全曲、state と stateSong は以前の版の Lyricker 向けに今の曲 */
function syncSnapshot() {
  syncCurrent();
  const c = cleanSong(cur);
  return {
    songs: songs.map(cleanSong),
    state: { title: c.title, left: c.left, right: c.right, marks: c.marks, lineColors: c.lineColors, seeded: c.seeded },
    stateSong: c.id,
    prompts,
  };
}

function initCloud() {
  cloud = new GistSync({
    snapshot: syncSnapshot,
    apply: applyRemote,
    getSecrets,
    applySecrets,
    status: setSyncStatus,
    resolve: resolveConflict,
  });
  $('btnSync').addEventListener('click', openSyncDialog);
  $('dlgSyncChange').addEventListener('click', () => showTokenInput(true));
  $('dlgSyncQr').addEventListener('click', openQrDialog);
  $('dlgSyncScan').addEventListener('click', async () => {
    const token = await scanQr();
    if (!token) return;
    $('dlgSyncToken').value = token;
    $('dlgSync').close('ok');   // 「保存して同期」と同じ
  });
  document.addEventListener('visibilitychange', () => {
    // 戻ってきたら他の端末の更新を見に行き、離れるときはこの端末の変更を送る
    if (document.visibilityState === 'visible') cloud.pullSoon();
    else cloud.syncNow();
  });
  if (cloud.enabled) cloud.syncNow();
  else setSyncStatus('off', '同期: オフ');
  takeSyncFromUrl();
}

// 起動 ------------------------------------------------------------------------

let player = null;

function bind() {
  // 右のノート
  rightText.addEventListener('input', onRightInput);
  // 貼り付けるときに ** を取り除く（元に戻せるよう、入力と同じ操作で入れる）
  rightText.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain');
    if (!text || !text.includes('**')) return;
    e.preventDefault();
    const cleaned = cleanPasted(text);
    let ok = false;
    try { ok = document.execCommand('insertText', false, cleaned); } catch { ok = false; }
    if (!ok) {
      rightText.setRangeText(cleaned, rightText.selectionStart, rightText.selectionEnd, 'end');
      onRightInput();
    }
  });
  rightText.addEventListener('dblclick', onRightDoubleClick);
  rightRows.addEventListener('click', (e) => {
    const num = e.target.closest('.num');
    if (!num) return;
    cycleLineColor([...rightRows.children].indexOf(num.parentElement));
  });
  for (const ev of ['keyup', 'click', 'focus', 'select']) rightText.addEventListener(ev, updateCaret);
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === rightText) updateCaret();
  });
  rightScroll.addEventListener('scroll', syncFromRight, { passive: true });
  leftScroll.addEventListener('scroll', syncFromLeft, { passive: true });

  // 左のノート: 行をクリックすると、その行を左のカーソル行にし（「行を右へ」で使う）、
  // 広い画面では右のカーソルも対応する行へ動かす
  leftRows.addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    const r = Number(row.dataset.r);
    if (!isNarrow()) {
      let k = -1;
      for (let i = r; i < st.rows.length && k < 0; i++) if (st.rows[i].right >= 0) k = st.rows[i].right;
      if (k < 0) k = Math.max(0, rightText.value.split('\n').length - 1);
      const pos = lineStart(rightText.value, k);
      rightText.focus({ preventScroll: true });
      rightText.setSelectionRange(pos, pos);
      updateCaret();
    }
    pinLeftRow(r);
  });

  // 左が空のときの貼り付け欄。貼り付けだけを受け付ける（元の歌詞は直接編集しない）
  leftPaste.addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'insertFromPaste') e.preventDefault();
  });
  leftPaste.addEventListener('paste', (e) => {
    e.preventDefault();
    loadLeft(e.clipboardData?.getData('text/plain') || '');
  });

  $('btnPaste').addEventListener('click', pasteFromClipboard);
  $('btnPasteLeft').addEventListener('click', pasteLeftOnly);
  $('btnClear').addEventListener('click', deleteSong);
  $('btnLineToRight').addEventListener('click', copyLeftLineToRight);
  $('btnRevertLines').addEventListener('click', revertLines);
  $('btnRevertAll').addEventListener('click', revertAll);
  $('btnPasteRight').addEventListener('click', pasteRightAll);
  $('btnCopy').addEventListener('click', copyRight);
  $('btnPrevDiff').addEventListener('click', () => gotoDiff(true));
  $('btnNextDiff').addEventListener('click', () => gotoDiff(false));
  $('chkSync').checked = settings.sync;
  $('chkSync').addEventListener('change', (e) => {
    settings.sync = e.target.checked;
    saveSettings();
    syncFromRight();
  });
  $('btnFontDown').addEventListener('click', () => changeFont(-1));
  $('btnFontUp').addEventListener('click', () => changeFont(1));
  for (const b of document.querySelectorAll('.tabs button')) {
    b.addEventListener('click', () => setTab(b.dataset.tab));
  }
  narrowMedia.addEventListener('change', () => {
    // 縦向きにしたときは、編集する右のノートを出す
    if (isNarrow()) setTab(mainTab());
    applyLayout();
    syncFromRight();
  });
  initSplitter();

  // AI
  selProvider.addEventListener('change', () => {
    settings.provider = selProvider.value;
    refreshAccounts('');
  });
  selAccount.addEventListener('change', () => {
    providerConfig(currentProvider()).account = selAccount.value;
    refreshAccounts(selAccount.value);
  });
  inpModel.addEventListener('change', saveModel);
  $('btnKeyAdd').addEventListener('click', addKey);
  $('btnKeyEdit').addEventListener('click', editKey);
  $('btnKeyDelete').addEventListener('click', deleteKey);
  $('btnModels').addEventListener('click', fetchModels);
  selPrompt.addEventListener('change', selectPrompt);
  $('btnPromptSave').addEventListener('click', savePrompt);
  $('btnPromptDelete').addEventListener('click', deletePrompt);
  $('btnRun').addEventListener('click', runAI);
  // 自由文の欄で Enter を押したら送る（日本語入力の変換を確定する Enter は除く）
  $('inpFree').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      runAI();
    }
  });
  $('btnApply').addEventListener('click', applyAIResult);

  // 曲の切り替え
  $('songTabs').addEventListener('click', (e) => {
    const chip = e.target.closest('.song-chip');
    if (chip) switchSong(chip.dataset.id);
  });
  $('btnSongList').addEventListener('click', openSongList);
  $('btnSongAdd').addEventListener('click', addSong);
  $('dlgSongsAdd').addEventListener('click', () => {
    $('dlgSongs').close();
    addSong();
  });

  // 曲ごとの Suno のリンク
  $('btnSuno').addEventListener('click', openSunoDialog);
  $('dlgSunoPaste').addEventListener('click', pasteSunoUrl);
  $('dlgSunoUrl').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      $('dlgSuno').close('ok');
    }
  });

  // 曲名。入力するたびに保存（同期していれば他の端末へも）し、Enter で確定してノートへ戻る
  songTitle.addEventListener('input', () => {
    showSongTitle();
    persistSoon();
  });
  songTitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      songTitle.blur();
    }
  });

  // キー操作
  document.addEventListener('keydown', (e) => {
    if (AI_ENABLED && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      runAI();
    } else if (e.ctrlKey && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      // 前後の曲へ
      e.preventDefault();
      stepSong(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === 'F3') {
      e.preventDefault();
      gotoDiff(e.shiftKey);
    } else if (e.key === 'F2' && player) {
      // 曲の再生・一時停止（Shift で 5 秒戻す）。編集しながら手を離さずに使えるよう F キーにする
      e.preventDefault();
      if (e.shiftKey) player.skip(-SKIP_SEC);
      else player.togglePlay();
    }
  });

  // 閉じる直前に、待っている保存を済ませる
  addEventListener('pagehide', persist);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persist();
  });
}

function start() {
  restore();
  st.prevLines = rightText.value.split('\n');
  // AI を使わないときは AI 関連をまとめて隠し、状態表示の帯を一番下にする
  $('aiPanel').hidden = !AI_ENABLED;
  document.body.classList.toggle('ai-off', !AI_ENABLED);
  if (!AI_ENABLED && settings.tab === 'ai') settings.tab = 'right';
  applyLayout();
  setTab(settings.tab || 'right');
  bind();
  refreshProviders();
  refreshAccounts('');
  // 初回は一覧の先頭の指示を選んでおく
  refreshPrompts(settings.prompt || prompts[0]?.name || '');
  selectPrompt();
  setAIBusy(false);
  update();
  restoreScroll(cur);
  renderSongBar();
  initCloud();
  player = initPlayer({ showMsg, songId: cur.id });
  // 左右のノートの行頭に出す音の数（拍）。辞書が大きいので、画面を出してから読み込み始める
  setTimeout(() => {
    if (moraState() === 'idle') showMsg('読みの辞書を読み込んでいます…');
    initMora(onMoraUpdate);
  }, 300);
  if (isNarrow()) setTab(mainTab());

  $('appVersion').textContent = APP_VERSION;

  // オフラインでも開けるようにする（https か localhost のときだけ使える）
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // 新しい版が届いたら、作業内容を保存してから読み込み直す（初めて開いたときは除く）
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      persist();
      location.reload();
    });
    // ホーム画面のアプリは閉じても裏で残っていて、開き直しても読み込み直されない。
    // 画面に戻ってきたときに新しい版が出ていないか確かめる
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
      }
    });
  }
}

start();
