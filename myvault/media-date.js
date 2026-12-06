// 撮影日時の読み取り（写真: EXIF / 動画: QuickTime・MP4メタデータ）
// 返り値: { stamp: 'YYYYMMDD_HHMMSS', source: 'exif'|'quicktime'|'mvhd'|'file', estimated: bool }
'use strict';
(function (global) {
  const HEAD = 512 * 1024;

  const pad = n => String(n).padStart(2, '0');
  function stampFromParts(y, mo, d, h, mi, s) {
    return `${y}${pad(mo)}${pad(d)}_${pad(h)}${pad(mi)}${pad(s)}`;
  }
  function stampFromDate(dt) {
    return stampFromParts(dt.getFullYear(), dt.getMonth() + 1, dt.getDate(), dt.getHours(), dt.getMinutes(), dt.getSeconds());
  }
  function validParts(y, mo, d, h, mi, s) {
    return y >= 1980 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && s <= 60;
  }
  async function readSlice(file, start, end) {
    return new Uint8Array(await file.slice(Math.max(0, start), Math.min(file.size, end)).arrayBuffer());
  }

  // ---------- EXIF（JPEG / HEIC / その他TIFF埋め込み） ----------
  function findExifTiff(b) {
    // "Exif\0\0" の直後が TIFF ヘッダ（II*\0 / MM\0*）
    for (let i = 0; i + 10 < b.length; i++) {
      if (b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0) {
        const t = i + 6;
        if ((b[t] === 0x49 && b[t + 1] === 0x49 && b[t + 2] === 0x2a && b[t + 3] === 0) ||
            (b[t] === 0x4d && b[t + 1] === 0x4d && b[t + 2] === 0 && b[t + 3] === 0x2a)) return t;
      }
    }
    return -1;
  }
  function parseTiffDate(b, t) {
    const le = b[t] === 0x49;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const u16 = o => dv.getUint16(t + o, le);
    const u32 = o => dv.getUint32(t + o, le);
    const inRange = o => t + o >= 0 && t + o + 12 <= b.length;
    function readIfd(off) {
      const tags = {};
      if (!inRange(off)) return tags;
      const n = u16(off);
      for (let k = 0; k < n && k < 512; k++) {
        const e = off + 2 + k * 12;
        if (!inRange(e)) break;
        const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
        if (type === 2) { // ASCII
          const vo = cnt <= 4 ? e + 8 : u32(e + 8);
          if (t + vo + cnt <= b.length) {
            let s = '';
            for (let j = 0; j < cnt; j++) { const c = b[t + vo + j]; if (!c) break; s += String.fromCharCode(c); }
            tags[tag] = s;
          }
        } else if (type === 4 || type === 13) tags[tag] = u32(e + 8);
      }
      return tags;
    }
    const ifd0 = readIfd(u32(4));
    let exif = {};
    if (ifd0[0x8769]) exif = readIfd(ifd0[0x8769]);
    const s = exif[0x9003] || exif[0x9004] || ifd0[0x0132]; // 撮影日時 > デジタル化日時 > 更新日時
    const m = s && /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s);
    if (!m) return null;
    const p = m.slice(1).map(Number);
    return validParts(...p) ? stampFromParts(...p) : null;
  }
  async function exifStamp(file) {
    for (const [a, z] of [[0, HEAD], [file.size - HEAD, file.size]]) {
      if (a >= file.size && a !== 0) continue;
      const b = await readSlice(file, a, z);
      const t = findExifTiff(b);
      if (t >= 0) { const st = parseTiffDate(b, t); if (st) return st; }
      if (file.size <= HEAD) break;
    }
    return null;
  }

  // ---------- 動画（MP4 / MOV） ----------
  async function findTopBox(file, type) {
    let off = 0;
    for (let guard = 0; off + 8 <= file.size && guard < 1000; guard++) {
      const h = await readSlice(file, off, off + 16);
      const dv = new DataView(h.buffer);
      let size = dv.getUint32(0);
      const name = String.fromCharCode(h[4], h[5], h[6], h[7]);
      if (size === 1) size = Number(dv.getBigUint64(8));
      else if (size === 0) size = file.size - off;
      if (size < 8) return null;
      if (name === type) return { off, size };
      off += size;
    }
    return null;
  }
  async function videoStamp(file) {
    const moov = await findTopBox(file, 'moov');
    if (!moov || moov.size > 64 * 1024 * 1024) return null;
    const b = await readSlice(file, moov.off, moov.off + moov.size);
    // 1) Apple の com.apple.quicktime.creationdate（撮影地の現地時刻＋時差付き）
    let txt = '';
    for (let i = 0; i < b.length; i++) txt += String.fromCharCode(b[i]);
    if (txt.includes('com.apple.quicktime.creationdate') || txt.includes('creationdate')) {
      const m = /(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:[+-]\d{2}:?\d{2}|Z)?/.exec(txt.slice(txt.indexOf('creationdate')));
      if (m) { const p = m.slice(1).map(Number); if (validParts(...p)) return { stamp: stampFromParts(...p), source: 'quicktime' }; }
    }
    // 2) mvhd の creation_time（1904年起点のUTC秒）→ 端末の時刻帯へ
    const i = txt.indexOf('mvhd');
    if (i >= 4) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const ver = b[i + 4];
      const secs = ver === 1 ? Number(dv.getBigUint64(i + 8)) : dv.getUint32(i + 8);
      if (secs > 0) {
        const dt = new Date((secs - 2082844800) * 1000);
        if (dt.getFullYear() >= 1980 && dt.getFullYear() <= 2100) return { stamp: stampFromDate(dt), source: 'mvhd' };
      }
    }
    return null;
  }

  // opts.trustFileTime: iPhone/iPad では Safari が写真を変換して撮影情報(EXIF)を削るが、
  // ファイルの日時には撮影日時が残る（実機で確認済み）。そのため撮影日時として扱う。
  async function captureStamp(file, opts = {}) {
    const type = (file.type || '').toLowerCase();
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    try {
      if (type.startsWith('video/') || ['mp4', 'mov', 'm4v', '3gp'].includes(ext)) {
        const v = await videoStamp(file);
        if (v) return { ...v, estimated: false };
      } else {
        const st = await exifStamp(file);
        if (st) return { stamp: st, source: 'exif', estimated: false };
      }
    } catch (e) { /* 読めない場合は更新日時へ */ }
    const lm = file.lastModified || 0;
    // 選んだ瞬間の時刻が入っている（＝本当の日時が無い）場合は推定扱いのまま
    if (opts.trustFileTime && lm && Date.now() - lm > 2 * 60 * 1000) {
      return { stamp: stampFromDate(new Date(lm)), source: 'file-ios', estimated: false };
    }
    return { stamp: stampFromDate(new Date(lm || Date.now())), source: 'file', estimated: true };
  }

  function normalizeExt(file) {
    let ext = (file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase();
    if (ext === 'jpeg') ext = 'jpg';
    if (!ext) {
      const t = (file.type || '').split('/')[1] || 'bin';
      ext = { jpeg: 'jpg', quicktime: 'mov', 'x-m4v': 'm4v' }[t] || t;
    }
    return ext;
  }

  global.MediaDate = { captureStamp, normalizeExt, stampFromDate, _findExifTiff: findExifTiff, _parseTiffDate: parseTiffDate };
})(typeof window !== 'undefined' ? window : globalThis);
