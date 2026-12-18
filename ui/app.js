(() => {
  'use strict';

  const SAMPLE_SEC = 1 / 48000; // Premiere Pro Audio Time Units: 1 sample @ 48kHz (~20.833us)
  const MIN_ZOOM = 10;
  const MAX_ZOOM = 240000;      // Zoom all the way down to sub-millisecond / 48kHz sample ticks!

  const state = {
    mode: 'editor',           // 'editor' | 'compressor'
    health: null,
    media: new Map(),         // mediaId -> MediaItem
    peaks: new Map(),         // mediaId -> float[]
    clips: [],                // TimelineClip[]
    batchJobs: [],            // { jobId, mediaId, state, progress, speed, etaSeconds, inputSizeBytes, outputSizeBytes, savingsPercent, outputPath, error }
    batchCfg: {
      preset: 'balanced',     // 'maximum' | 'balanced' | 'smallest'
      audioFormat: 'auto',    // 'auto' | 'mp3' | 'm4a' | 'opus' | 'flac'
      videoFormat: 'mp4_h264',// 'mp4_h264' | 'mp4_h265' | 'mkv_h264' | 'mkv_h265'
      outputDir: ''           // '' = Same as source
    },
    activeBatchId: null,
    videoTrackCount: 2,       // Default V2, V1 (expandable upward to V8)
    audioTrackCount: 2,       // Default A1, A2 (expandable downward to A8)
    hiddenTracks: new Set(),  // Hidden video layers (Eye off)
    mutedTracks: new Set(),   // Muted tracks (M)
    soloTracks: new Set(),    // Soloed audio tracks (S)
    lockedTracks: new Set(),  // Locked tracks (Lock icon)
    markers: [],              // { id, time, label } sequence markers
    rangeIn: null,            // Export In point (s)
    rangeOut: null,           // Export Out point (s)
    showThumbs: true,         // Filmstrip video thumbnails in timeline clips
    trackRowHeight: 40,       // Adjustable track height (34..68px)
    mediaSearch: '',
    mediaFilter: 'all',       // all | video | image | audio
    mediaView: 'list',        // list | grid
    clipboardClip: null,
    selectedClipId: null,
    selectedGap: null,        // { track, start, end }
    tool: 'select',           // select | track-select | ripple | roll | rate-stretch | razor | slip | crop | hand | zoom
    snap: true,
    ripple: false,
    stepUnitSec: 0.001,       // 1ms default (switchable to 1 smp = 20.83us, 10ms, 1f)
    draggingMediaId: null,
    zoomPxPerSec: 42,
    playhead: 0,
    isPlaying: false,
    showCropOverlay: false,
    undoStack: [],
    redoStack: [],
    exportCfg: {
      socialProfile: 'custom', // custom | youtube_4k | youtube_1080p | instagram_reels_4k | instagram_reels_1080p | instagram_feed_4x5
      scaleMode: 'fit',        // fit | fill
      rangeMode: 'full',       // full | inout
      codec: 'hevc',
      preset: 'max_quality',
      customCrf: 22,
      resolution: 'source',
      fps: 'source',
      container: 'mp4',
      useHardware: true,
      outputDir: '',
      outputPath: ''
    },
    activeExportJobId: null,
    lastCompletedPath: ''
  };

  const $ = (id) => document.getElementById(id);
  const exportDialog = $('export-dialog');

  // Reusable multi-layer playback pools (zero DOM recreation during 60fps playback!)
  const videoLayerPool = new Map(); // track -> { video, img, activeClipId }
  const audioLayerPool = new Map(); // track -> { audio, activeClipId }

  let rafId = null;
  let lastRafTs = 0;
  let estimateTimer = null;
  let exportPollTimer = null;
  let batchPollTimer = null;

  // ---------- Track & Math Helpers ----------
  function uid(prefix) {
    return prefix + '_' + Math.random().toString(36).slice(2, 9);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function isAudioTrack(track) {
    return typeof track === 'string' && /^a\d+$/i.test(track);
  }

  function isVideoTrack(track) {
    return typeof track === 'string' && /^v\d+$/i.test(track);
  }

  function trackNum(track) {
    const n = parseInt(String(track || 'v1').slice(1), 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function getOrderedTracks() {
    const tracks = [];
    for (let i = state.videoTrackCount; i >= 1; i--) tracks.push('v' + i);
    for (let i = 1; i <= state.audioTrackCount; i++) tracks.push('a' + i);
    return tracks;
  }

  function getEffectiveMutedTracks() {
    const out = new Set(state.mutedTracks);
    if (state.soloTracks.size > 0) {
      for (let i = 1; i <= state.audioTrackCount; i++) {
        const t = 'a' + i;
        if (!state.soloTracks.has(t)) out.add(t);
      }
    }
    return out;
  }

  function dbToGain(db) {
    if (db <= -47.5) return 0;
    return Math.pow(10, db / 20);
  }

  function gainToDb(gain) {
    if (!gain || gain <= 0.003) return -48;
    return clamp(20 * Math.log10(gain), -48, 12);
  }

  function getClipVolumeDb(c) {
    if (c.hasVolumeDb || typeof c.volumeDb === 'number') return clamp(c.volumeDb, -48, 12);
    return gainToDb(typeof c.volume === 'number' ? c.volume : 1.0);
  }

  function fmtDb(db, muted) {
    if (muted) return 'Muted';
    if (db <= -47.5) return '-∞ dB';
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  }

  // Piecewise vertical position for Premiere-style volume rubber-band line (bottom half of clip so top stays freely draggable!)
  function dbToLineTopPct(db) {
    if (db >= 0) {
      // +12 dB -> 50%, 0 dB -> 68%
      return 68 - (clamp(db, 0, 12) / 12) * 18;
    }
    // 0 dB -> 68%, -48 dB -> 92%
    return 68 + (clamp(-db, 0, 48) / 48) * 24;
  }

  function lineTopPctToDb(pct) {
    const p = clamp(pct, 50, 92);
    let db;
    if (p <= 68) db = ((68 - p) / 18) * 12;
    else db = -((p - 68) / 24) * 48;
    return Number((Math.round(db * 2) / 2).toFixed(1));
  }

  function isAudioTimeUnits() {
    return state.stepUnitSec < 0.0001;
  }

  function fmtTimecode(sec) {
    const sVal = Math.max(0, sec || 0);
    if (isAudioTimeUnits()) {
      const totalSamples = Math.round(sVal * 48000);
      const wholeSec = Math.floor(totalSamples / 48000);
      const remSamples = totalSamples % 48000;
      const h = Math.floor(wholeSec / 3600);
      const m = Math.floor((wholeSec % 3600) / 60);
      const s = wholeSec % 60;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(remSamples).padStart(5, '0')}`;
    }
    const totalMs = Math.round(sVal * 1000);
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  function fmtShortTime(sec) {
    const sVal = Math.max(0, sec || 0);
    const totalMs = Math.round(sVal * 1000);
    const m = Math.floor(totalMs / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  function fmtBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i >= 2 ? 2 : 1)} ${units[i]}`;
  }

  function toast(msg, isErr = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (isErr ? ' error' : '');
    el.textContent = msg;
    $('toast-host').appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function syncSliderVisual(input) {
    if (!input) return;
    input.style.setProperty('--attr-min', input.min || '0');
    input.style.setProperty('--attr-max', input.max || '100');
    input.style.setProperty('--control-value', input.value);
  }

  function createDefaultClip(media, track, timelineStart) {
    return {
      id: uid('c'),
      mediaId: media.id,
      track,
      timelineStart: Number(timelineStart.toFixed(6)),
      trimStart: 0,
      trimEnd: Number(media.duration.toFixed(6)),
      volume: 1.0,
      volumeDb: 0.0,
      hasVolumeDb: true,
      muted: false,
      disabled: false,
      labelColor: 'default',
      fadeIn: 0,
      fadeOut: 0,
      speed: 1.0,
      cropX: 0,
      cropY: 0,
      cropW: 1,
      cropH: 1,
      posX: 0,
      posY: 0,
      scale: 100,
      rotation: 0,
      opacity: 100,
      keyframes: [],
      transitionIn: 'none',
      transitionDur: 0.5
    };
  }

  function ensureClipDefaults(c) {
    if (typeof c.speed !== 'number' || c.speed <= 0.05) c.speed = 1.0;
    if (typeof c.volumeDb !== 'number') c.volumeDb = gainToDb(typeof c.volume === 'number' ? c.volume : 1.0);
    c.hasVolumeDb = true;
    if (typeof c.posX !== 'number') c.posX = 0;
    if (typeof c.posY !== 'number') c.posY = 0;
    if (typeof c.scale !== 'number') c.scale = 100;
    if (typeof c.rotation !== 'number') c.rotation = 0;
    if (typeof c.opacity !== 'number') c.opacity = 100;
    if (!Array.isArray(c.keyframes)) c.keyframes = [];
    if (!c.transitionIn) c.transitionIn = 'none';
    if (typeof c.transitionDur !== 'number' || c.transitionDur < 0.05) c.transitionDur = 0.5;
    return c;
  }

  // ---------- Pointer Specular Sheen (Liquid Glass) ----------
  function initGlassSheen() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let pending = false;
    window.addEventListener('pointermove', (e) => {
      if (pending) return;
      const target = e.target.closest('.glass-sheen');
      if (!target) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        const r = target.getBoundingClientRect();
        target.style.setProperty('--mx', (e.clientX - r.left) + 'px');
        target.style.setProperty('--my', (e.clientY - r.top) + 'px');
      });
    }, { passive: true });
  }

  // ---------- History (Undo / Redo) ----------
  function snapshotState() {
    return JSON.stringify({
      clips: state.clips,
      videoTrackCount: state.videoTrackCount,
      audioTrackCount: state.audioTrackCount
    });
  }

  function restoreSnapshot(raw) {
    const snap = JSON.parse(raw);
    if (Array.isArray(snap)) {
      state.clips = snap.map(ensureClipDefaults);
    } else {
      state.clips = (snap.clips || []).map(ensureClipDefaults);
      state.videoTrackCount = Math.max(2, snap.videoTrackCount || 2);
      state.audioTrackCount = Math.max(2, snap.audioTrackCount || 2);
    }
    if (!state.clips.some(c => c.id === state.selectedClipId)) state.selectedClipId = null;
    state.selectedGap = null;
  }

  function pushHistory() {
    state.undoStack.push(snapshotState());
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
    updateHistoryButtons();
  }

  function undo() {
    if (state.undoStack.length === 0) return;
    state.redoStack.push(snapshotState());
    restoreSnapshot(state.undoStack.pop());
    updateHistoryButtons();
    renderAll();
    syncPreviewToPlayhead(true);
    toast('Undid last action');
  }

  function redo() {
    if (state.redoStack.length === 0) return;
    state.undoStack.push(snapshotState());
    restoreSnapshot(state.redoStack.pop());
    updateHistoryButtons();
    renderAll();
    syncPreviewToPlayhead(true);
    toast('Redid action');
  }

  function updateHistoryButtons() {
    $('btn-undo').disabled = state.undoStack.length === 0;
    $('btn-redo').disabled = state.redoStack.length === 0;
  }

  // ---------- Timeline Math ----------
  function clipDuration(c) {
    const spd = (c.speed && c.speed > 0.05) ? c.speed : 1.0;
    return Math.max(0.01, (c.trimEnd - c.trimStart) / spd);
  }

  function getTotalDuration() {
    let max = 0;
    for (const c of state.clips) {
      max = Math.max(max, c.timelineStart + clipDuration(c));
    }
    return max;
  }

  function getSequenceSpan() {
    return Math.max(8, getTotalDuration() + 4);
  }

  function getTrackClips(track) {
    return state.clips
      .filter(c => c.track === track)
      .sort((a, b) => a.timelineStart - b.timelineStart);
  }

  function packTrackRipple(track) {
    if (!state.ripple) return;
    const list = getTrackClips(track);
    let cursor = 0;
    for (const c of list) {
      c.timelineStart = Number(cursor.toFixed(6));
      cursor += clipDuration(c);
    }
  }

  function getSelectedClip() {
    return state.clips.find(c => c.id === state.selectedClipId) || null;
  }

  // ---------- Transform Keyframe Interpolation (Matches FFmpeg Export Exactly) ----------
  function evalClipTransform(clip, localT) {
    ensureClipDefaults(clip);
    const kfs = clip.keyframes;
    if (!kfs || kfs.length === 0) {
      return {
        posX: clip.posX,
        posY: clip.posY,
        scale: clip.scale,
        rotation: clip.rotation,
        opacity: clip.opacity
      };
    }
    const sorted = [...kfs].sort((a, b) => a.time - b.time);
    if (localT <= sorted[0].time) return { ...sorted[0] };
    const last = sorted[sorted.length - 1];
    if (localT >= last.time) return { ...last };

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (localT >= a.time && localT <= b.time) {
        const span = Math.max(0.0001, b.time - a.time);
        const p = clamp((localT - a.time) / span, 0, 1);
        const e = a.easing === 'ease' ? 0.5 * (1 - Math.cos(Math.PI * p)) : p;
        return {
          posX: a.posX + (b.posX - a.posX) * e,
          posY: a.posY + (b.posY - a.posY) * e,
          scale: a.scale + (b.scale - a.scale) * e,
          rotation: a.rotation + (b.rotation - a.rotation) * e,
          opacity: a.opacity + (b.opacity - a.opacity) * e
        };
      }
    }
    return { ...last };
  }

  function getKeyframeNear(clip, localT, tolSec = 0.04) {
    if (!clip || !Array.isArray(clip.keyframes)) return null;
    for (const kf of clip.keyframes) {
      if (Math.abs(kf.time - localT) <= tolSec) return kf;
    }
    return null;
  }

  function upsertKeyframeAtPlayhead(clip, overrides = null) {
    if (!clip || !isVideoTrack(clip.track)) return;
    ensureClipDefaults(clip);
    const dur = clipDuration(clip);
    const localT = Number(clamp(state.playhead - clip.timelineStart, 0, dur).toFixed(4));
    const cur = evalClipTransform(clip, localT);
    const nextVals = {
      time: localT,
      posX: Math.round(overrides && typeof overrides.posX === 'number' ? overrides.posX : cur.posX),
      posY: Math.round(overrides && typeof overrides.posY === 'number' ? overrides.posY : cur.posY),
      scale: Math.round(overrides && typeof overrides.scale === 'number' ? overrides.scale : cur.scale),
      rotation: Math.round(overrides && typeof overrides.rotation === 'number' ? overrides.rotation : cur.rotation),
      opacity: Math.round(overrides && typeof overrides.opacity === 'number' ? overrides.opacity : cur.opacity),
      easing: (overrides && overrides.easing) || (clip.keyframes[0] && clip.keyframes[0].easing) || 'ease'
    };
    const existing = getKeyframeNear(clip, localT);
    if (existing) {
      Object.assign(existing, nextVals);
    } else {
      clip.keyframes.push(nextVals);
      clip.keyframes.sort((a, b) => a.time - b.time);
    }
    clip.posX = nextVals.posX;
    clip.posY = nextVals.posY;
    clip.scale = nextVals.scale;
    clip.rotation = nextVals.rotation;
    clip.opacity = nextVals.opacity;
  }

  function applyTransformFieldChange(clip, patch) {
    if (!clip) return;
    ensureClipDefaults(clip);
    if (clip.keyframes.length > 0) {
      upsertKeyframeAtPlayhead(clip, patch);
      const badge = $('insp-kf-count');
      if (badge) badge.textContent = `${clip.keyframes.length} KF${clip.keyframes.length === 1 ? '' : 's'}`;
    } else {
      Object.assign(clip, patch);
    }
  }

  // ---------- API & Media Import ----------
  async function loadHealth() {
    try {
      const r = await fetch('/api/health');
      state.health = await r.json();
      renderHardwareBadges();
      if (state.health.defaultExportDir) {
        state.exportCfg.outputDir = state.health.defaultExportDir;
        if (!state.exportCfg.outputPath) {
          state.exportCfg.outputPath = state.health.defaultExportDir + '\\PishDada_Export.mp4';
        }
        $('welcome-save-dir').value = state.health.defaultExportDir;
      }
      const hwList = (state.health.encoders || []).filter(e => e.isHardware && e.available);
      $('editor-hw-hint').textContent = hwList.length > 0
        ? `Hardware Ready: ${hwList.map(e => e.name).slice(0, 2).join(' · ')}`
        : 'Software CPU Encoding Ready';
    } catch {
      toast('Backend connection failed', true);
    }
  }

  async function triggerImport() {
    if (state.health && state.health.desktopMode) {
      try {
        const r = await fetch('/api/dialog/open', { method: 'POST' });
        const items = await r.json();
        if (Array.isArray(items) && items.length > 0) addImportedMedia(items, true);
      } catch (e) {
        toast('Import failed: ' + e.message, true);
      }
    } else {
      $('file-input-fallback').click();
    }
  }

  async function triggerImportFolder() {
    if (state.health && state.health.desktopMode) {
      try {
        const r = await fetch('/api/dialog/open-folder', { method: 'POST' });
        const items = await r.json();
        if (Array.isArray(items) && items.length > 0) addImportedMedia(items, true);
        else toast('No supported media files found in folder');
      } catch (e) {
        toast('Folder import failed: ' + e.message, true);
      }
    } else {
      $('folder-input-fallback').click();
    }
  }

  async function uploadBrowserFiles(fileList) {
    const imported = [];
    for (const file of fileList) {
      try {
        const r = await fetch('/api/media/import-upload', {
          method: 'POST',
          headers: { 'X-Filename': encodeURIComponent(file.name) },
          body: file
        });
        if (!r.ok) throw new Error('Upload failed');
        const item = await r.json();
        imported.push(item);
      } catch {
        toast(`Failed to import ${file.name}`, true);
      }
    }
    if (imported.length > 0) addImportedMedia(imported, true);
  }

  async function addImportedMedia(items, autoAppendIfEmpty = false) {
    if (state.mode === 'compressor') {
      let addedCount = 0;
      let skippedImg = 0;
      let skippedDup = 0;
      for (const item of items) {
        state.media.set(item.id, item);
        if (item.isImage || (!item.hasAudio && !item.hasVideo)) {
          skippedImg++;
          continue;
        }
        const already = state.batchJobs.some(j => {
          const jm = state.media.get(j.mediaId);
          return jm && jm.path && item.path && jm.path.toLowerCase() === item.path.toLowerCase();
        });
        if (already) {
          skippedDup++;
          continue;
        }
        state.batchJobs.push({
          jobId: uid('bj'),
          mediaId: item.id,
          state: 'queued',
          progress: 0,
          speed: '',
          etaSeconds: -1,
          inputSizeBytes: item.sizeBytes || 0,
          outputSizeBytes: 0,
          savingsPercent: 0,
          outputPath: '',
          error: ''
        });
        addedCount++;
      }
      renderMediaBin();
      renderBatchCompressor();
      if (addedCount > 0) toast(`Queued ${addedCount} file${addedCount > 1 ? 's' : ''} for batch compression`);
      if (skippedImg > 0) toast(`Skipped ${skippedImg} image file${skippedImg > 1 ? 's' : ''} (use Video Editor for images)`);
      if (skippedDup > 0) toast(`Skipped ${skippedDup} duplicate file${skippedDup > 1 ? 's' : ''} already in queue`);
      return;
    }

    for (const item of items) {
      state.media.set(item.id, item);
      fetchPeaks(item.id);
    }
    renderMediaBin();
    if (autoAppendIfEmpty && state.clips.length === 0) {
      for (const item of items) appendMediaToTimeline(item.id, false);
    }
    renderAll();
    toast(`Added ${items.length} file${items.length > 1 ? 's' : ''}`);
  }

  async function fetchPeaks(mediaId) {
    if (state.peaks.has(mediaId)) return;
    try {
      const r = await fetch(`/api/media/${mediaId}/peaks`);
      const arr = await r.json();
      state.peaks.set(mediaId, arr);
      renderTimeline();
    } catch {}
  }

  function appendMediaToTimeline(mediaId, recordHistory = true, targetTrack = null) {
    const m = state.media.get(mediaId);
    if (!m) return;
    if (recordHistory) pushHistory();

    const track = targetTrack || (m.hasVideo ? 'v1' : 'a1');
    const existing = getTrackClips(track);
    let endPos = 0;
    for (const c of existing) {
      endPos = Math.max(endPos, c.timelineStart + clipDuration(c));
    }

    const clip = createDefaultClip(m, track, endPos);
    state.clips.push(clip);
    state.selectedClipId = clip.id;
    state.selectedGap = null;
    renderAll();
    syncPreviewToPlayhead(true);
  }

  function clearProject() {
    if (state.isPlaying) togglePlay();
    state.media.clear();
    state.peaks.clear();
    state.clips = [];
    state.videoTrackCount = 2;
    state.audioTrackCount = 2;
    state.hiddenTracks.clear();
    state.mutedTracks.clear();
    state.soloTracks.clear();
    state.lockedTracks.clear();
    state.markers = [];
    state.rangeIn = null;
    state.rangeOut = null;
    state.selectedClipId = null;
    state.selectedGap = null;
    state.undoStack = [];
    state.redoStack = [];
    state.playhead = 0;

    for (const entry of videoLayerPool.values()) {
      entry.video.pause();
      entry.video.removeAttribute('src');
      entry.img.removeAttribute('src');
      entry.video.hidden = true;
      entry.img.hidden = true;
      entry.activeClipId = null;
    }
    for (const entry of audioLayerPool.values()) {
      entry.audio.pause();
      entry.audio.removeAttribute('src');
      entry.activeClipId = null;
    }
    updateHistoryButtons();
    renderMediaBin();
    renderAll();
    toast('Cleared project');
  }

  // ---------- Editing Operations (Split, Nudge, Gap Delete, Dissolve, Detach, Edit-Point Jump) ----------
  function splitClipAtTime(clipId, timelineTime, splitAllTracks = false) {
    const doSplitOne = (tClip) => {
      const idx = state.clips.findIndex(x => x.id === tClip.id);
      if (idx < 0) return null;
      const spd = (tClip.speed && tClip.speed > 0.05) ? tClip.speed : 1.0;
      const localOffset = timelineTime - tClip.timelineStart;
      const splitMediaTime = Number((tClip.trimStart + localOffset * spd).toFixed(6));
      const rightClip = JSON.parse(JSON.stringify(tClip));
      rightClip.id = uid('c');
      rightClip.timelineStart = Number(timelineTime.toFixed(6));
      rightClip.trimStart = splitMediaTime;
      rightClip.fadeIn = 0;
      rightClip.transitionIn = 'none';
      // Partition keyframes cleanly across split point
      if (Array.isArray(tClip.keyframes) && tClip.keyframes.length > 0) {
        rightClip.keyframes = tClip.keyframes
          .filter(k => k.time >= localOffset)
          .map(k => ({ ...k, time: Number((k.time - localOffset).toFixed(4)) }));
        tClip.keyframes = tClip.keyframes.filter(k => k.time <= localOffset);
      }
      tClip.trimEnd = splitMediaTime;
      tClip.fadeOut = 0;
      state.clips.splice(idx + 1, 0, rightClip);
      return rightClip;
    };

    if (splitAllTracks) {
      const targets = state.clips.filter(c => timelineTime > c.timelineStart + 0.01 && timelineTime < c.timelineStart + clipDuration(c) - 0.01);
      if (targets.length === 0) return false;
      pushHistory();
      for (const tClip of targets) doSplitOne(tClip);
      renderAll();
      toast(`Split ${targets.length} track${targets.length > 1 ? 's' : ''} at ${fmtShortTime(timelineTime)}`);
      return true;
    }

    const c = state.clips.find(x => x.id === clipId);
    if (!c) return false;
    const dur = clipDuration(c);
    const localOffset = timelineTime - c.timelineStart;
    if (localOffset <= 0.01 || localOffset >= dur - 0.01) {
      toast('Move playhead inside the clip to split', true);
      return false;
    }

    pushHistory();
    const rightClip = doSplitOne(c);
    if (rightClip) state.selectedClipId = rightClip.id;
    renderAll();
    toast(`Split at ${fmtShortTime(timelineTime)}`);
    return true;
  }

  function splitAtPlayhead() {
    const t = state.playhead;
    let target = getSelectedClip();
    if (!target || t <= target.timelineStart + 0.01 || t >= target.timelineStart + clipDuration(target) - 0.01) {
      target = state.clips.find(c => t > c.timelineStart + 0.01 && t < c.timelineStart + clipDuration(c) - 0.01);
    }
    if (!target) {
      toast('Position playhead inside a clip to split', true);
      return;
    }
    splitClipAtTime(target.id, t);
  }

  function nudgeSelectedClip(deltaSec) {
    const c = getSelectedClip();
    if (!c) {
      toast('Select a clip to nudge', true);
      return;
    }
    pushHistory();
    c.timelineStart = Number(Math.max(0, c.timelineStart + deltaSec).toFixed(6));
    resolveTrackPlacement(c);
    renderTimeline();
    renderInspector();
    syncPreviewToPlayhead(true);
    const label = isAudioTimeUnits()
      ? `${deltaSec > 0 ? '+' : ''}${Math.round(deltaSec * 48000)} smp`
      : `${deltaSec > 0 ? '+' : ''}${(deltaSec * 1000).toFixed(1)}ms`;
    toast(`Nudged clip ${label} → ${fmtTimecode(c.timelineStart)}`);
  }

  function closeSelectedOrTrackGap(closeAllOnTrack = false) {
    if (state.selectedGap && !closeAllOnTrack) {
      const { track, start, end } = state.selectedGap;
      const shift = end - start;
      if (shift <= 0.005) { state.selectedGap = null; return; }
      pushHistory();
      for (const c of state.clips) {
        if (c.track === track && c.timelineStart >= end - 0.005) {
          c.timelineStart = Number(Math.max(0, c.timelineStart - shift).toFixed(6));
        }
      }
      state.selectedGap = null;
      renderAll();
      syncPreviewToPlayhead(true);
      toast(`Closed ${shift.toFixed(2)}s gap on ${track.toUpperCase()}`);
      return;
    }

    // Otherwise close all gaps on the active clip's track (or v1)
    const sel = getSelectedClip();
    const track = sel ? sel.track : 'v1';
    const list = getTrackClips(track);
    if (list.length === 0) return;

    let hadGap = false;
    let cursor = 0;
    for (const c of list) {
      if (c.timelineStart > cursor + 0.01) hadGap = true;
      cursor = c.timelineStart + clipDuration(c);
    }
    if (!hadGap) {
      toast(`No gaps on ${track.toUpperCase()} to close`);
      return;
    }
    pushHistory();
    cursor = 0;
    for (const c of list) {
      c.timelineStart = Number(cursor.toFixed(6));
      cursor += clipDuration(c);
    }
    state.selectedGap = null;
    renderAll();
    syncPreviewToPlayhead(true);
    toast(`Closed all gaps on ${track.toUpperCase()}`);
  }

  function deleteSelectedClipOrGap() {
    if (state.selectedGap) {
      closeSelectedOrTrackGap(false);
      return;
    }
    const c = getSelectedClip();
    if (!c) return;
    if (isTrackLocked(c.track)) { toast(`Track ${c.track.toUpperCase()} is locked`, true); return; }
    pushHistory();
    const track = c.track;
    state.clips = state.clips.filter(x => x.id !== c.id);
    state.selectedClipId = null;
    packTrackRipple(track);
    state.playhead = clamp(state.playhead, 0, getTotalDuration());
    renderAll();
    syncPreviewToPlayhead(true);
    toast('Deleted clip');
  }

  function applyCrossDissolveToSelected() {
    const c = getSelectedClip();
    if (!c || !isVideoTrack(c.track)) {
      toast('Select a video or image clip to apply Cross Dissolve', true);
      return;
    }
    pushHistory();
    if (c.transitionIn === 'cross_dissolve') {
      c.transitionIn = 'none';
      toast('Removed Cross Dissolve');
    } else {
      c.transitionIn = 'cross_dissolve';
      c.transitionDur = clamp(c.transitionDur || 0.5, 0.1, Math.min(3.0, clipDuration(c) * 0.5));
      toast(`Applied ${c.transitionDur.toFixed(1)}s Cross Dissolve`);
    }
    renderAll();
    syncPreviewToPlayhead(false);
  }

  function detachAudioFromSelected() {
    const c = getSelectedClip();
    if (!c || !isVideoTrack(c.track)) return;
    const m = state.media.get(c.mediaId);
    if (!m || !m.hasAudio) {
      toast('Selected video clip has no audio stream', true);
      return;
    }

    pushHistory();
    const audioClip = createDefaultClip(m, 'a1', c.timelineStart);
    audioClip.trimStart = c.trimStart;
    audioClip.trimEnd = c.trimEnd;
    audioClip.speed = c.speed || 1.0;
    audioClip.volumeDb = getClipVolumeDb(c);
    audioClip.volume = dbToGain(audioClip.volumeDb);
    audioClip.fadeIn = c.fadeIn;
    audioClip.fadeOut = c.fadeOut;
    c.muted = true;

    // Pick first open audio lane if a1 collides at this time
    let targetAudio = 'a1';
    for (let i = 1; i <= state.audioTrackCount; i++) {
      const cand = 'a' + i;
      const overlaps = getTrackClips(cand).some(x =>
        x.timelineStart < audioClip.timelineStart + clipDuration(audioClip) - 0.01 &&
        x.timelineStart + clipDuration(x) > audioClip.timelineStart + 0.01
      );
      if (!overlaps) { targetAudio = cand; break; }
    }
    audioClip.track = targetAudio;
    state.clips.push(audioClip);
    state.selectedClipId = audioClip.id;
    renderAll();
    toast(`Detached audio to Track ${targetAudio.toUpperCase()}`);
  }

  function jumpToAdjacentEdit(direction) {
    const pts = new Set([0]);
    for (const c of state.clips) {
      pts.add(Number(c.timelineStart.toFixed(4)));
      pts.add(Number((c.timelineStart + clipDuration(c)).toFixed(4)));
    }
    for (const mk of state.markers) pts.add(Number(mk.time.toFixed(4)));
    const sorted = Array.from(pts).sort((a, b) => a - b);
    const t = state.playhead;
    if (direction > 0) {
      const next = sorted.find(p => p > t + 0.002);
      if (next !== undefined) scrubTo(next);
    } else {
      for (let i = sorted.length - 1; i >= 0; i--) {
        if (sorted[i] < t - 0.002) { scrubTo(sorted[i]); return; }
      }
      scrubTo(0);
    }
  }

  // ---------- Premiere Pro Fast-Cut Commands (Q / W / Ripple Delete / Enable / Copy-Paste / Markers / In-Out) ----------
  function isTrackLocked(track) {
    return state.lockedTracks.has(track);
  }

  function rippleTrimStartToPlayhead() {
    const t = state.playhead;
    let target = getSelectedClip();
    if (!target || t <= target.timelineStart + 0.02 || t >= target.timelineStart + clipDuration(target) - 0.02) {
      target = state.clips.find(c => !isTrackLocked(c.track) && t > c.timelineStart + 0.02 && t < c.timelineStart + clipDuration(c) - 0.02);
    }
    if (!target) { toast('Move playhead inside a clip to Ripple Trim Start (Q)', true); return; }
    if (isTrackLocked(target.track)) { toast(`Track ${target.track.toUpperCase()} is locked`, true); return; }

    pushHistory();
    const cutAmt = t - target.timelineStart;
    const spd = (target.speed && target.speed > 0.05) ? target.speed : 1.0;
    const m = state.media.get(target.mediaId);
    if (m && m.isImage) {
      target.trimEnd = Number(Math.max(0.05, target.trimEnd - cutAmt * spd).toFixed(6));
    } else {
      target.trimStart = Number(clamp(target.trimStart + cutAmt * spd, 0, target.trimEnd - 0.05).toFixed(6));
    }
    // Ripple target & all downstream clips on this track left by cutAmt
    for (const c of state.clips) {
      if (c.track === target.track && c.id !== target.id && c.timelineStart > target.timelineStart) {
        c.timelineStart = Number(Math.max(0, c.timelineStart - cutAmt).toFixed(6));
      }
    }
    state.playhead = target.timelineStart;
    renderAll();
    syncPreviewToPlayhead(true);
    toast(`Ripple Trimmed Left ${cutAmt.toFixed(2)}s (Q)`);
  }

  function rippleTrimEndToPlayhead() {
    const t = state.playhead;
    let target = getSelectedClip();
    if (!target || t <= target.timelineStart + 0.02 || t >= target.timelineStart + clipDuration(target) - 0.02) {
      target = state.clips.find(c => !isTrackLocked(c.track) && t > c.timelineStart + 0.02 && t < c.timelineStart + clipDuration(c) - 0.02);
    }
    if (!target) { toast('Move playhead inside a clip to Ripple Trim End (W)', true); return; }
    if (isTrackLocked(target.track)) { toast(`Track ${target.track.toUpperCase()} is locked`, true); return; }

    pushHistory();
    const oldEnd = target.timelineStart + clipDuration(target);
    const removedAmt = oldEnd - t;
    const spd = (target.speed && target.speed > 0.05) ? target.speed : 1.0;
    target.trimEnd = Number(Math.max(target.trimStart + 0.02, target.trimStart + (t - target.timelineStart) * spd).toFixed(6));
    for (const c of state.clips) {
      if (c.track === target.track && c.id !== target.id && c.timelineStart >= oldEnd - 0.02) {
        c.timelineStart = Number(Math.max(0, c.timelineStart - removedAmt).toFixed(6));
      }
    }
    renderAll();
    syncPreviewToPlayhead(true);
    toast(`Ripple Trimmed Right ${removedAmt.toFixed(2)}s (W)`);
  }

  function rippleDeleteSelectedClip() {
    const c = getSelectedClip();
    if (!c) { deleteSelectedClipOrGap(); return; }
    if (isTrackLocked(c.track)) { toast(`Track ${c.track.toUpperCase()} is locked`, true); return; }
    pushHistory();
    const track = c.track;
    const shift = clipDuration(c);
    const oldEnd = c.timelineStart + shift;
    state.clips = state.clips.filter(x => x.id !== c.id);
    for (const other of state.clips) {
      if (other.track === track && other.timelineStart >= oldEnd - 0.02) {
        other.timelineStart = Number(Math.max(0, other.timelineStart - shift).toFixed(6));
      }
    }
    state.selectedClipId = null;
    state.playhead = clamp(state.playhead, 0, getTotalDuration());
    renderAll();
    syncPreviewToPlayhead(true);
    toast(`Ripple Deleted clip (-${shift.toFixed(2)}s)`);
  }

  function toggleDisableSelectedClip() {
    const c = getSelectedClip();
    if (!c) return;
    if (isTrackLocked(c.track)) { toast(`Track ${c.track.toUpperCase()} is locked`, true); return; }
    pushHistory();
    c.disabled = !c.disabled;
    renderAll();
    syncPreviewToPlayhead(false);
    toast(c.disabled ? 'Disabled clip (Shift+E to re-enable)' : 'Enabled clip');
  }

  function duplicateClipObj(srcClip, newStart, newTrack) {
    const clone = JSON.parse(JSON.stringify(srcClip));
    clone.id = uid('c');
    clone.timelineStart = Number(Math.max(0, newStart).toFixed(6));
    clone.track = newTrack || srcClip.track;
    return clone;
  }

  function copySelectedClip() {
    const c = getSelectedClip();
    if (!c) return;
    state.clipboardClip = JSON.parse(JSON.stringify(c));
    toast('Copied clip to clipboard (Ctrl+V to paste at playhead)');
  }

  function pasteClipAtPlayhead() {
    if (!state.clipboardClip) { toast('Nothing copied — press Ctrl+C on a clip first', true); return; }
    if (isTrackLocked(state.clipboardClip.track)) { toast(`Track ${state.clipboardClip.track.toUpperCase()} is locked`, true); return; }
    pushHistory();
    const pasted = duplicateClipObj(state.clipboardClip, state.playhead, state.clipboardClip.track);
    state.clips.push(pasted);
    state.selectedClipId = pasted.id;
    resolveTrackPlacement(pasted);
    renderAll();
    syncPreviewToPlayhead(true);
    toast(`Pasted clip at ${fmtShortTime(pasted.timelineStart)}`);
  }

  function setRangeIn(t) {
    const total = Math.max(0.1, getTotalDuration());
    state.rangeIn = Number(clamp(t, 0, total).toFixed(4));
    if (state.rangeOut === null || state.rangeOut <= state.rangeIn + 0.05) state.rangeOut = Number(total.toFixed(4));
    renderTimelineExtras();
    toast(`Export In set at ${fmtShortTime(state.rangeIn)}`);
  }

  function setRangeOut(t) {
    const total = Math.max(0.1, getTotalDuration());
    state.rangeOut = Number(clamp(t, 0.05, total).toFixed(4));
    if (state.rangeIn === null || state.rangeIn >= state.rangeOut - 0.05) state.rangeIn = 0;
    renderTimelineExtras();
    toast(`Export Out set at ${fmtShortTime(state.rangeOut)}`);
  }

  function clearRangeInOut() {
    state.rangeIn = null;
    state.rangeOut = null;
    state.exportCfg.rangeMode = 'full';
    renderTimelineExtras();
    toast('Cleared In/Out export range');
  }

  function addSequenceMarkerAtPlayhead() {
    const t = Number(state.playhead.toFixed(4));
    const existing = state.markers.find(m => Math.abs(m.time - t) < 0.05);
    if (existing) {
      state.markers = state.markers.filter(m => m.id !== existing.id);
      renderTimelineExtras();
      toast('Removed sequence marker');
      return;
    }
    state.markers.push({ id: uid('mk'), time: t, label: `Marker ${state.markers.length + 1} (${fmtShortTime(t)})` });
    state.markers.sort((a, b) => a.time - b.time);
    renderTimelineExtras();
    toast(`Added Marker at ${fmtShortTime(t)}`);
  }

  function renderTimelineExtras() {
    const ioBar = $('timeline-io-bar');
    const clearBtn = $('btn-clear-io');
    const pxPerSec = state.zoomPxPerSec;
    if (ioBar) {
      const hasRange = state.rangeIn !== null && state.rangeOut !== null && state.rangeOut > state.rangeIn + 0.02;
      ioBar.hidden = !hasRange;
      if (clearBtn) clearBtn.hidden = !hasRange;
      if (hasRange) {
        ioBar.style.left = (state.rangeIn * pxPerSec) + 'px';
        ioBar.style.width = Math.max(6, (state.rangeOut - state.rangeIn) * pxPerSec) + 'px';
      }
    }
    const mkLayer = $('timeline-markers-layer');
    if (mkLayer) {
      mkLayer.innerHTML = '';
      for (const mk of state.markers) {
        const flag = document.createElement('div');
        flag.className = 'tl-marker-flag';
        flag.style.left = (mk.time * pxPerSec) + 'px';
        flag.title = `${mk.label} — Click to jump, Right-click to remove`;
        flag.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          scrubTo(mk.time);
        });
        flag.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          state.markers = state.markers.filter(x => x.id !== mk.id);
          renderTimelineExtras();
          toast('Removed marker');
        });
        mkLayer.appendChild(flag);
      }
    }
  }

  function updateVuMeter() {
    const lEl = $('vu-fill-l');
    const rEl = $('vu-fill-r');
    if (!lEl || !rEl) return;
    if (!state.isPlaying) {
      lEl.style.height = '0%';
      rEl.style.height = '0%';
      return;
    }
    const t = state.playhead;
    const effectiveMuted = getEffectiveMutedTracks();
    let peakSum = 0;
    for (const c of state.clips) {
      if (c.disabled || c.muted || effectiveMuted.has(c.track)) continue;
      const dur = clipDuration(c);
      if (t < c.timelineStart || t > c.timelineStart + dur) continue;
      const m = state.media.get(c.mediaId);
      if (!m || !m.hasAudio) continue;
      const peaks = state.peaks.get(c.mediaId);
      const gain = dbToGain(getClipVolumeDb(c));
      if (peaks && peaks.length > 0 && m.duration > 0) {
        const spd = (c.speed && c.speed > 0.05) ? c.speed : 1.0;
        const mTime = c.trimStart + (t - c.timelineStart) * spd;
        const idx = clamp(Math.floor((mTime / m.duration) * peaks.length), 0, peaks.length - 1);
        peakSum += peaks[idx] * gain;
      } else {
        peakSum += 0.35 * gain;
      }
    }
    const basePct = clamp(Math.round(peakSum * 86), 0, 100);
    const jitter = basePct > 2 ? ((Math.sin(t * 47) * 5) | 0) : 0;
    lEl.style.height = clamp(basePct + jitter, 0, 100) + '%';
    rEl.style.height = clamp(basePct - jitter, 0, 100) + '%';
  }

  // ---------- Premiere Right-Click Clip Context Menu ----------
  let contextMenuClipId = null;
  function openClipContextMenu(clip, clientX, clientY) {
    selectClipInPlace(clip.id);
    contextMenuClipId = clip.id;
    const menu = $('clip-context-menu');
    menu.hidden = false;
    const mw = 232, mh = 340;
    const x = Math.min(window.innerWidth - mw - 8, Math.max(8, clientX));
    const y = Math.min(window.innerHeight - mh - 8, Math.max(8, clientY));
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }

  function closeClipContextMenu() {
    const menu = $('clip-context-menu');
    if (menu) menu.hidden = true;
    contextMenuClipId = null;
  }

  // ---------- Workspace Mode Switching (Video Editor vs Batch Compressor) ----------
  function setAppMode(mode) {
    if (mode !== 'editor' && mode !== 'compressor') return;
    if (mode === 'compressor' && state.isPlaying) togglePlay();
    state.mode = mode;

    $('mode-btn-editor').classList.toggle('active', mode === 'editor');
    $('mode-btn-editor').setAttribute('aria-selected', String(mode === 'editor'));
    $('mode-btn-compressor').classList.toggle('active', mode === 'compressor');
    $('mode-btn-compressor').setAttribute('aria-selected', String(mode === 'compressor'));

    syncWorkspaceMode();
    if (mode === 'compressor') {
      renderBatchCompressor();
    } else {
      renderTimeline();
      drawTimeRuler();
      syncMoveZoomBar();
    }
  }

  function syncWorkspaceMode() {
    const isComp = (state.mode === 'compressor');
    const hasMedia = state.media.size > 0 || state.clips.length > 0;

    $('compressor-view').hidden = !isComp;
    $('welcome-view').hidden = isComp || hasMedia;
    $('editor-workspace').hidden = isComp || !hasMedia;
    $('topbar-editor-controls').hidden = isComp || !hasMedia;
    $('btn-open-export').hidden = isComp || !hasMedia;
    $('btn-welcome-clear').disabled = !hasMedia;
    $('btn-welcome-export').disabled = state.clips.length === 0;

    const navBadge = $('batch-nav-count');
    if (navBadge) {
      navBadge.hidden = state.batchJobs.length === 0;
      navBadge.textContent = String(state.batchJobs.length);
    }
    updateBatchTopSummary(isComp);
  }

  // ---------- Batch Media Compressor (Merged SlimMedia Feature) ----------
  function resolveBatchTargetLabel(m) {
    if (!m) return '';
    if (m.hasVideo) {
      const ext = (state.batchCfg.videoFormat === 'mkv_h264' || state.batchCfg.videoFormat === 'mkv_h265') ? 'MKV' : 'MP4';
      const codec = state.batchCfg.videoFormat.includes('h265') ? 'H.265' : 'H.264';
      return `${ext} (${codec})`;
    }
    const fmt = state.batchCfg.audioFormat;
    if (fmt === 'auto') {
      const dot = m.name.lastIndexOf('.');
      const ext = dot >= 0 ? m.name.slice(dot).toLowerCase() : '';
      if (ext === '.m4a' || ext === '.aac') return 'M4A';
      if (ext === '.ogg' || ext === '.opus') return 'OPUS';
      return 'MP3';
    }
    return fmt.toUpperCase();
  }

  function fmtMinSec(sec) {
    if (!sec || sec < 0) return '—';
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function updateBatchTopSummary(isCompVisible) {
    const pill = $('topbar-batch-summary');
    if (!pill) return;
    const doneJobs = state.batchJobs.filter(j => j.state === 'done');
    if (!isCompVisible || doneJobs.length === 0) {
      pill.hidden = true;
      return;
    }
    let inTotal = 0, outTotal = 0;
    for (const j of doneJobs) {
      inTotal += j.inputSizeBytes || 0;
      outTotal += j.outputSizeBytes || 0;
    }
    const saved = Math.max(0, inTotal - outTotal);
    const pct = inTotal > 0 ? ((inTotal - outTotal) / inTotal) * 100 : 0;
    pill.hidden = false;
    pill.textContent = `${doneJobs.length}/${state.batchJobs.length} done · Saved ${fmtBytes(saved)} (${pct >= 0 ? '-' : '+'}${Math.abs(pct).toFixed(1)}%)`;
  }

  function renderBatchCompressor() {
    const hasJobs = state.batchJobs.length > 0;
    const isRunning = !!state.activeBatchId;

    $('batch-drop-zone').hidden = hasJobs;
    $('batch-queue-stage').hidden = !hasJobs;

    const presetHints = {
      maximum: 'Visually/audibly transparent (MP3 V0 ~245k · Video CRF 18/22)',
      balanced: 'Great quality & big savings (MP3 V2 ~190k · Video CRF 23/26)',
      smallest: 'Maximum size reduction (MP3 V5 ~130k · Video CRF 28/31)'
    };
    $('batch-preset-pills').querySelectorAll('[data-batch-preset]').forEach(p => {
      p.classList.toggle('active', p.dataset.batchPreset === state.batchCfg.preset);
      p.disabled = isRunning;
    });
    $('batch-preset-hint').textContent = presetHints[state.batchCfg.preset] || presetHints.balanced;
    $('batch-audio-fmt').value = state.batchCfg.audioFormat;
    $('batch-audio-fmt').disabled = isRunning;
    $('batch-video-fmt').value = state.batchCfg.videoFormat;
    $('batch-video-fmt').disabled = isRunning;
    $('batch-save-dir').value = state.batchCfg.outputDir || 'Same as source';
    $('btn-batch-folder').disabled = isRunning;
    $('btn-batch-folder-reset').hidden = !state.batchCfg.outputDir;
    $('btn-batch-folder-reset').disabled = isRunning;

    const list = $('batch-job-list');
    list.innerHTML = '';

    let queuedCount = 0, doneCount = 0, errCount = 0;
    let progressSum = 0;

    for (const job of state.batchJobs) {
      const m = state.media.get(job.mediaId);
      if (!m) continue;
      if (job.state === 'queued') queuedCount++;
      if (job.state === 'done') doneCount++;
      if (job.state === 'error') errCount++;
      progressSum += job.state === 'done' ? 100 : Math.max(0, job.progress || 0);

      const card = document.createElement('div');
      card.className = 'batch-card';
      card.dataset.jobId = job.jobId;

      const left = document.createElement('div');
      left.className = 'batch-card-left';

      const titleRow = document.createElement('div');
      titleRow.className = 'batch-card-title-row';

      const badge = document.createElement('span');
      badge.className = 'batch-kind-badge ' + (job.state === 'error' ? 'error' : (m.hasVideo ? 'video' : 'audio'));
      badge.textContent = m.hasVideo ? 'VIDEO' : 'AUDIO';

      const nameEl = document.createElement('span');
      nameEl.className = 'batch-card-name';
      nameEl.textContent = m.name;
      nameEl.title = m.path || m.name;

      titleRow.append(badge, nameEl);

      const metaEl = document.createElement('div');
      metaEl.className = 'batch-card-meta';
      const parts = [];
      const dot = m.name.lastIndexOf('.');
      if (dot >= 0) parts.push(m.name.slice(dot + 1).toUpperCase());
      if (m.hasVideo) {
        if (m.width && m.height) parts.push(`${m.width}×${m.height}`);
      } else {
        if (m.sampleRate) parts.push(`${(m.sampleRate / 1000).toFixed(1)} kHz`);
        const kbps = m.audioBitrateKbps || (m.bitrate ? Math.round(m.bitrate / 1000) : 0);
        if (kbps > 0) parts.push(`${kbps} kbps`);
      }
      if (m.duration) parts.push(fmtMinSec(m.duration));
      metaEl.textContent = `${parts.join(' · ')}  →  ${resolveBatchTargetLabel(m)}`;

      const prog = document.createElement('progress');
      prog.className = 'batch-card-progress' + (job.state === 'done' ? ' done' : (job.state === 'error' ? ' error' : ''));
      prog.max = 100;
      prog.value = job.state === 'done' || job.state === 'error' ? 100 : Math.max(0, job.progress || 0);

      left.append(titleRow, metaEl, prog);

      const right = document.createElement('div');
      right.className = 'batch-card-right';

      const sizeRow = document.createElement('div');
      sizeRow.className = 'batch-size-row';
      const sizeText = document.createElement('span');
      if (job.state === 'done' && job.outputSizeBytes > 0) {
        sizeText.textContent = `${fmtBytes(job.inputSizeBytes)} → ${fmtBytes(job.outputSizeBytes)}`;
        sizeRow.appendChild(sizeText);
        const savPill = document.createElement('span');
        const pct = job.savingsPercent || 0;
        savPill.className = 'batch-savings-pill' + (pct < 0 ? ' neutral' : '');
        savPill.textContent = pct >= 0 ? `-${pct.toFixed(1)}%` : `+${Math.abs(pct).toFixed(1)}% (optimal)`;
        sizeRow.appendChild(savPill);
      } else {
        sizeText.textContent = fmtBytes(job.inputSizeBytes || m.sizeBytes);
        sizeRow.appendChild(sizeText);
      }

      const actionsRow = document.createElement('div');
      actionsRow.className = 'batch-actions-row';

      const stSpan = document.createElement('span');
      stSpan.className = 'batch-job-status ' + job.state;
      if (job.state === 'queued') stSpan.textContent = 'Queued';
      else if (job.state === 'running') {
        const sp = [job.progress >= 0 ? `${Math.round(job.progress)}%` : 'Compressing…'];
        if (job.speed) sp.push(job.speed);
        if (job.etaSeconds >= 0) sp.push(`${fmtMinSec(job.etaSeconds)} left`);
        stSpan.textContent = sp.join(' · ');
      } else if (job.state === 'done') stSpan.textContent = 'Done';
      else if (job.state === 'cancelled') stSpan.textContent = 'Cancelled';
      else if (job.state === 'error') {
        stSpan.textContent = (job.error && job.error.length > 38) ? job.error.slice(0, 35) + '…' : (job.error || 'Failed');
        stSpan.title = job.error || 'Compression failed';
      }
      actionsRow.appendChild(stSpan);

      if (job.state === 'done' && job.outputPath) {
        const showBtn = document.createElement('button');
        showBtn.type = 'button';
        showBtn.className = 'btn btn-glass btn-xs';
        showBtn.textContent = 'Show File';
        showBtn.addEventListener('click', () => {
          fetch('/api/reveal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: job.outputPath })
          }).catch(() => {});
        });
        actionsRow.appendChild(showBtn);
      }

      if (job.state === 'error' || job.state === 'cancelled') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-glass btn-xs';
        retryBtn.textContent = 'Retry';
        retryBtn.disabled = isRunning;
        retryBtn.addEventListener('click', () => {
          job.state = 'queued';
          job.progress = 0;
          job.error = '';
          renderBatchCompressor();
        });
        actionsRow.appendChild(retryBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-ghost btn-xs';
      editBtn.textContent = 'Edit in Studio';
      editBtn.title = 'Open this file in the Video Editor timeline';
      editBtn.addEventListener('click', () => {
        fetchPeaks(m.id);
        setAppMode('editor');
        appendMediaToTimeline(m.id, true);
        toast(`Opened ${m.name} in Video Editor`);
      });
      actionsRow.appendChild(editBtn);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost btn-xs';
      rmBtn.textContent = '✕';
      rmBtn.title = 'Remove from queue';
      rmBtn.disabled = (job.state === 'running');
      rmBtn.addEventListener('click', () => {
        state.batchJobs = state.batchJobs.filter(x => x.jobId !== job.jobId);
        renderBatchCompressor();
        syncWorkspaceMode();
      });
      actionsRow.appendChild(rmBtn);

      right.append(sizeRow, actionsRow);
      card.append(left, right);
      list.appendChild(card);
    }

    // Footer status & buttons
    const overallBar = $('batch-overall-progress');
    overallBar.hidden = !isRunning;
    if (isRunning && state.batchJobs.length > 0) {
      overallBar.value = Math.round(progressSum / state.batchJobs.length);
    }

    if (isRunning) {
      $('batch-status-text').textContent = `Compressing… (${doneCount}/${state.batchJobs.length} finished)`;
    } else if (!hasJobs) {
      $('batch-status-text').textContent = 'Ready — Drop files to compress';
    } else if (doneCount === state.batchJobs.length) {
      $('batch-status-text').textContent = `All ${doneCount} file${doneCount > 1 ? 's' : ''} compressed cleanly`;
    } else {
      $('batch-status-text').textContent = `${queuedCount} queued · ${doneCount} done${errCount > 0 ? ` · ${errCount} failed` : ''}`;
    }

    $('btn-batch-clear-done').disabled = isRunning || doneCount === 0;
    $('btn-batch-clear-all').disabled = isRunning || !hasJobs;

    const compBtn = $('btn-batch-compress');
    if (isRunning) {
      compBtn.disabled = false;
      compBtn.textContent = 'Cancel';
      compBtn.classList.remove('btn-primary');
      compBtn.classList.add('btn-danger-glass');
    } else {
      compBtn.disabled = queuedCount === 0;
      compBtn.textContent = queuedCount > 1 ? `Compress ${queuedCount} Files` : 'Compress Files';
      compBtn.classList.add('btn-primary');
      compBtn.classList.remove('btn-danger-glass');
    }

    const navBadge = $('batch-nav-count');
    if (navBadge) {
      navBadge.hidden = !hasJobs;
      navBadge.textContent = String(state.batchJobs.length);
    }
    updateBatchTopSummary(state.mode === 'compressor');
  }

  async function startOrCancelBatch() {
    if (state.activeBatchId) {
      const id = state.activeBatchId;
      try {
        await fetch(`/api/batch/${id}/cancel`, { method: 'POST' });
        toast('Cancelling batch compression…');
      } catch {}
      return;
    }

    const pending = state.batchJobs.filter(j => j.state === 'queued');
    if (pending.length === 0) return;

    try {
      const r = await fetch('/api/batch/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: pending.map(j => ({ jobId: j.jobId, mediaId: j.mediaId })),
          preset: state.batchCfg.preset,
          audioFormat: state.batchCfg.audioFormat,
          videoFormat: state.batchCfg.videoFormat,
          outputDir: state.batchCfg.outputDir || ''
        })
      });
      const res = await r.json();
      if (!r.ok) throw new Error(res.error || 'Failed to start batch');
      state.activeBatchId = res.batchId;
      renderBatchCompressor();
      pollBatchStatus();
    } catch (e) {
      toast('Batch start error: ' + e.message, true);
    }
  }

  function pollBatchStatus() {
    clearTimeout(batchPollTimer);
    if (!state.activeBatchId) return;

    batchPollTimer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/batch/${state.activeBatchId}`);
        const st = await r.json();
        if (Array.isArray(st.jobs)) {
          for (const upd of st.jobs) {
            const local = state.batchJobs.find(x => x.jobId === upd.jobId);
            if (local) {
              local.state = upd.state;
              local.progress = upd.progress;
              local.speed = upd.speed || '';
              local.etaSeconds = upd.etaSeconds;
              local.inputSizeBytes = upd.inputSizeBytes || local.inputSizeBytes;
              local.outputSizeBytes = upd.outputSizeBytes || 0;
              local.savingsPercent = upd.savingsPercent || 0;
              local.outputPath = upd.outputPath || '';
              local.error = upd.error || '';
            }
          }
        }
        if (st.state === 'running') {
          renderBatchCompressor();
          pollBatchStatus();
          return;
        }
        state.activeBatchId = null;
        renderBatchCompressor();
        if (st.state === 'cancelled') {
          toast('Batch compression cancelled');
        } else if (st.doneCount > 0) {
          const saved = Math.max(0, (st.totalInputBytes || 0) - (st.totalOutputBytes || 0));
          toast(`Compressed ${st.doneCount} file${st.doneCount > 1 ? 's' : ''} — Saved ${fmtBytes(saved)} (${st.totalSavingsPercent}%)!`);
        } else if (st.errorCount > 0) {
          toast(`Batch finished with ${st.errorCount} error(s)`, true);
        }
      } catch (e) {
        state.activeBatchId = null;
        renderBatchCompressor();
        toast('Batch status error: ' + e.message, true);
      }
    }, 260);
  }

  // ---------- Rendering: Upgraded Project Assets / Media Bin ----------
  function renderMediaBin() {
    const list = $('media-list');
    list.innerHTML = '';
    list.classList.toggle('grid-view', state.mediaView === 'grid');
    $('media-count').textContent = String(state.media.size);

    const q = (state.mediaSearch || '').trim().toLowerCase();
    for (const m of state.media.values()) {
      if (state.mediaFilter === 'video' && (!m.hasVideo || m.isImage)) continue;
      if (state.mediaFilter === 'image' && !m.isImage) continue;
      if (state.mediaFilter === 'audio' && m.hasVideo) continue;
      if (q && !m.name.toLowerCase().includes(q)) continue;

      const card = document.createElement('div');
      card.className = 'media-card glass-sheen';
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        state.draggingMediaId = m.id;
        e.dataTransfer.setData('text/media-id', m.id);
      });
      card.addEventListener('dragend', () => {
        state.draggingMediaId = null;
        clearBinDragGhost();
      });
      card.addEventListener('dblclick', () => appendMediaToTimeline(m.id));

      const thumb = m.hasVideo
        ? Object.assign(document.createElement('img'), { className: 'media-thumb', src: m.thumbUrl, alt: m.name })
        : Object.assign(document.createElement('div'), { className: 'media-thumb', textContent: 'AUDIO' });

      const info = document.createElement('div');
      info.className = 'media-info';

      const name = document.createElement('div');
      name.className = 'media-name';
      name.textContent = m.name;
      name.title = m.name;

      const meta = document.createElement('div');
      meta.className = 'media-meta';
      const resLabel = m.isImage ? 'IMG · ' : (m.hasVideo ? `${m.height >= 2160 ? '4K' : m.height + 'p'} · ` : '');
      meta.textContent = `${resLabel}${fmtShortTime(m.duration)} · ${fmtBytes(m.sizeBytes)}`;

      const actions = document.createElement('div');
      actions.className = 'media-card-actions';
      const btnWrap = document.createElement('div');
      btnWrap.className = 'media-card-btns';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-glass btn-xs';
      addBtn.textContent = m.hasVideo ? '+V1' : '+A1';
      addBtn.title = m.hasVideo ? 'Append to main track V1' : 'Append to audio track A1';
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        appendMediaToTimeline(m.id, true, m.hasVideo ? 'v1' : 'a1');
      });
      btnWrap.appendChild(addBtn);

      if (m.hasVideo) {
        const addV2Btn = document.createElement('button');
        addV2Btn.type = 'button';
        addV2Btn.className = 'btn btn-glass btn-xs';
        addV2Btn.textContent = '+V2';
        addV2Btn.title = 'Insert on overlay layer V2 at playhead';
        addV2Btn.addEventListener('click', (e) => {
          e.stopPropagation();
          pushHistory();
          const clip = createDefaultClip(m, 'v2', state.playhead);
          state.clips.push(clip);
          state.selectedClipId = clip.id;
          resolveTrackPlacement(clip);
          renderAll();
          syncPreviewToPlayhead(true);
          toast(`Added ${m.name} on V2 overlay at ${fmtShortTime(clip.timelineStart)}`);
        });
        btnWrap.appendChild(addV2Btn);
      }

      const codecSpan = document.createElement('span');
      codecSpan.className = 'media-meta';
      codecSpan.textContent = (m.videoCodec || m.audioCodec || '').toUpperCase();

      actions.append(btnWrap, codecSpan);
      info.append(name, meta, actions);
      card.append(thumb, info);
      list.appendChild(card);
    }
  }

  // ---------- Virtualized HiDPI Precision Ruler (Down to 48kHz Audio Samples / 1ms!) ----------
  function drawTimeRuler() {
    const scroll = $('timeline-scroll');
    const canvas = $('time-ruler-canvas');
    if (!scroll || !canvas || $('editor-workspace').hidden) return;

    const viewW = Math.max(200, scroll.clientWidth);
    const viewH = 26;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(viewW * dpr) || canvas.height !== Math.round(viewH * dpr)) {
      canvas.width = Math.round(viewW * dpr);
      canvas.height = Math.round(viewH * dpr);
      canvas.style.width = viewW + 'px';
      canvas.style.height = viewH + 'px';
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewW, viewH);

    const pxPerSec = state.zoomPxPerSec;
    const scrollLeft = scroll.scrollLeft;

    let minorSec, majorSec, scaleText;
    if (pxPerSec >= 100000)    { minorSec = 0.0001; majorSec = 0.001; scaleText = '100µs'; }
    else if (pxPerSec >= 30000){ minorSec = 0.0005; majorSec = 0.005; scaleText = '0.5ms'; }
    else if (pxPerSec >= 8000) { minorSec = 0.001;  majorSec = 0.010; scaleText = '1ms'; }
    else if (pxPerSec >= 2500) { minorSec = 0.002;  majorSec = 0.030; scaleText = '2ms'; }
    else if (pxPerSec >= 800)  { minorSec = 0.010;  majorSec = 0.100; scaleText = '10ms'; }
    else if (pxPerSec >= 250)  { minorSec = 0.050;  majorSec = 0.500; scaleText = '50ms'; }
    else if (pxPerSec >= 80)   { minorSec = 0.200;  majorSec = 1.000; scaleText = '0.2s'; }
    else if (pxPerSec >= 28)   { minorSec = 0.500;  majorSec = 2.000; scaleText = '0.5s'; }
    else                       { minorSec = 1.000;  majorSec = 5.000; scaleText = '1s'; }

    const badge = $('ruler-scale-badge');
    if (badge) badge.textContent = isAudioTimeUnits() ? '48kHz' : scaleText;

    const startSec = Math.max(0, scrollLeft / pxPerSec);
    const endSec = (scrollLeft + viewW) / pxPerSec;
    const firstTick = Math.floor(startSec / minorSec) * minorSec;

    ctx.font = '600 10px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'top';

    const ratio = Math.round(majorSec / minorSec);
    let stepIdx = Math.round(firstTick / minorSec);
    let guard = 0;
    for (let t = firstTick; t <= endSec + minorSec && guard < 2000; t = (++stepIdx) * minorSec, guard++) {
      const x = Math.round(t * pxPerSec - scrollLeft) + 0.5;
      if (x < -10 || x > viewW + 10) continue;
      const isMajor = (stepIdx % ratio === 0);

      ctx.beginPath();
      ctx.strokeStyle = isMajor ? 'rgba(120, 106, 92, 0.72)' : 'rgba(155, 143, 130, 0.36)';
      ctx.moveTo(x, isMajor ? 12 : 20);
      ctx.lineTo(x, viewH);
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = '#5f564d';
        let lbl;
        if (isAudioTimeUnits() && pxPerSec >= 8000) {
          lbl = `${Math.floor(t)}s:${String(Math.round((t % 1) * 48000)).padStart(5, '0')}`;
        } else if (pxPerSec >= 250) {
          lbl = fmtShortTime(t);
        } else {
          lbl = t < 60 ? t.toFixed(0) + 's' : fmtShortTime(t).slice(0, 5);
        }
        ctx.fillText(lbl, x + 3, 2);
      }
    }
  }

  // ---------- Premiere Pro Bottom Horizontal Move & Zoom Bar ----------
  function syncMoveZoomBar() {
    const trackEl = $('timeline-move-bar');
    const thumbEl = $('zoom-bar-thumb');
    const scroll = $('timeline-scroll');
    if (!trackEl || !thumbEl || !scroll || $('editor-workspace').hidden) return;

    const span = getSequenceSpan();
    const seqLbl = $('sequence-len-label');
    if (seqLbl) seqLbl.textContent = `Seq ${fmtShortTime(getTotalDuration()).slice(0, 8)}`;

    const totalW = Math.max(scroll.clientWidth, Math.ceil(span * state.zoomPxPerSec));
    const viewW = Math.max(1, scroll.clientWidth);
    const barW = Math.max(40, trackEl.clientWidth);

    const visibleFrac = clamp(viewW / totalW, 0.04, 1);
    const thumbW = clamp(barW * visibleFrac, 28, barW);
    const maxScroll = Math.max(1, totalW - viewW);
    const scrollFrac = totalW > viewW ? clamp(scroll.scrollLeft / maxScroll, 0, 1) : 0;
    const thumbLeft = scrollFrac * (barW - thumbW);

    thumbEl.style.left = thumbLeft + 'px';
    thumbEl.style.width = thumbW + 'px';
  }

  function wireMoveZoomBar() {
    const trackEl = $('timeline-move-bar');
    const thumbEl = $('zoom-bar-thumb');
    const handleL = $('zoom-handle-l');
    const handleR = $('zoom-handle-r');
    const scroll = $('timeline-scroll');

    // Drag left/right circular zoom handles (exact Premiere Move/Zoom bar physics!)
    const startHandleZoom = (side, e) => {
      e.stopPropagation();
      e.preventDefault();
      const span = getSequenceSpan();
      const viewW = Math.max(100, scroll.clientWidth);
      const barW = Math.max(40, trackEl.clientWidth);
      const totalW0 = Math.max(viewW, Math.ceil(span * state.zoomPxPerSec));
      const visStart0 = (scroll.scrollLeft / totalW0) * span;
      const visEnd0 = ((scroll.scrollLeft + viewW) / totalW0) * span;
      const startX = e.clientX;

      const onMove = (ev) => {
        const dtSec = ((ev.clientX - startX) / barW) * span;
        let newStart = visStart0;
        let newEnd = visEnd0;
        const minVisDur = viewW / MAX_ZOOM;
        if (side === 'left') {
          newStart = clamp(visStart0 + dtSec, 0, visEnd0 - minVisDur);
        } else {
          newEnd = clamp(visEnd0 + dtSec, visStart0 + minVisDur, span);
        }
        const newVisDur = Math.max(minVisDur, newEnd - newStart);
        const newPxPerSec = clamp(viewW / newVisDur, MIN_ZOOM, MAX_ZOOM);
        state.zoomPxPerSec = newPxPerSec;
        renderTimeline();
        scroll.scrollLeft = Math.max(0, newStart * newPxPerSec);
        drawTimeRuler();
        syncMoveZoomBar();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };

    handleL.addEventListener('pointerdown', (e) => startHandleZoom('left', e));
    handleR.addEventListener('pointerdown', (e) => startHandleZoom('right', e));

    // Drag center thumb to pan smoothly across sequence
    thumbEl.addEventListener('pointerdown', (e) => {
      if (e.target === handleL || e.target === handleR) return;
      e.stopPropagation();
      e.preventDefault();
      const barW = Math.max(40, trackEl.clientWidth);
      const thumbW = thumbEl.offsetWidth;
      const avail = Math.max(1, barW - thumbW);
      const startX = e.clientX;
      const origLeft = parseFloat(thumbEl.style.left) || 0;
      const totalW = Math.max(scroll.clientWidth, Math.ceil(getSequenceSpan() * state.zoomPxPerSec));
      const maxScroll = Math.max(0, totalW - scroll.clientWidth);

      const onMove = (ev) => {
        const nextLeft = clamp(origLeft + (ev.clientX - startX), 0, avail);
        scroll.scrollLeft = (nextLeft / avail) * maxScroll;
        drawTimeRuler();
        syncMoveZoomBar();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // Click Move Bar track to jump viewport there
    trackEl.addEventListener('pointerdown', (e) => {
      if (e.target !== trackEl) return;
      const r = trackEl.getBoundingClientRect();
      const frac = clamp((e.clientX - r.left) / r.width, 0, 1);
      const totalW = Math.max(scroll.clientWidth, Math.ceil(getSequenceSpan() * state.zoomPxPerSec));
      scroll.scrollLeft = Math.max(0, frac * totalW - scroll.clientWidth * 0.5);
      drawTimeRuler();
      syncMoveZoomBar();
    });
  }

  function zoomAtClientX(newPxPerSec, clientX) {
    const scroll = $('timeline-scroll');
    const oldPx = state.zoomPxPerSec;
    const clamped = clamp(newPxPerSec, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(clamped - oldPx) < 0.01) return;

    const scrollRect = scroll.getBoundingClientRect();
    const offsetX = clientX !== null && clientX !== undefined
      ? clamp(clientX - scrollRect.left, 0, scrollRect.width)
      : scrollRect.width * 0.5;
    const anchorTime = (scroll.scrollLeft + offsetX) / oldPx;

    state.zoomPxPerSec = clamped;
    renderTimeline();
    scroll.scrollLeft = Math.max(0, anchorTime * clamped - offsetX);
    drawTimeRuler();
    syncMoveZoomBar();
  }

  // ---------- Rendering: Dynamic Multi-Layer Timeline ----------
  function renderTimeline() {
    if ($('editor-workspace').hidden) return;
    const span = getSequenceSpan();
    const pxPerSec = state.zoomPxPerSec;
    const scroll = $('timeline-scroll');
    const widthPx = Math.max(scroll.clientWidth - 4, Math.ceil(span * pxPerSec));

    $('timeline-canvas').style.width = widthPx + 'px';
    const zoomPct = Math.round((pxPerSec / 42) * 100);
    $('zoom-label').textContent = pxPerSec >= 80000
      ? 'smp'
      : (pxPerSec >= 8000 ? '1ms' : (zoomPct >= 1000 ? (zoomPct / 1000).toFixed(1) + 'k%' : zoomPct + '%'));

    const headersList = $('track-headers-list');
    const lanesList = $('track-lanes-list');
    headersList.innerHTML = '';
    lanesList.innerHTML = '';

    const effectiveMuted = getEffectiveMutedTracks();
    const tracks = getOrderedTracks();

    for (let idx = 0; idx < tracks.length; idx++) {
      const tr = tracks[idx];
      const isVid = isVideoTrack(tr);

      // Divider between Video layers (V2, V1) and Audio layers (A1, A2)
      if (idx > 0 && isVideoTrack(tracks[idx - 1]) && isAudioTrack(tr)) {
        const hDiv = document.createElement('div');
        hDiv.className = 'track-divider';
        headersList.appendChild(hDiv);
        const lDiv = document.createElement('div');
        lDiv.className = 'track-divider';
        lanesList.appendChild(lDiv);
      }

      // Track Header with Lock / Eye / Mute / Solo controls
      const hdr = document.createElement('div');
      hdr.className = 'track-header' +
        (state.hiddenTracks.has(tr) ? ' track-hidden' : '') +
        (effectiveMuted.has(tr) ? ' track-muted' : '');

      const badge = document.createElement('span');
      badge.className = 'track-badge ' + (isVid ? 'video-badge' : 'audio-badge');
      badge.textContent = tr.toUpperCase();

      const ctrls = document.createElement('div');
      ctrls.className = 'track-header-controls';

      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      const locked = isTrackLocked(tr);
      lockBtn.className = 'track-ctrl-btn' + (locked ? ' active-lock' : '');
      lockBtn.title = locked ? `Unlock ${tr.toUpperCase()}` : `Lock ${tr.toUpperCase()} against edits`;
      lockBtn.textContent = locked ? 'L' : '·';
      lockBtn.addEventListener('click', () => {
        if (state.lockedTracks.has(tr)) state.lockedTracks.delete(tr);
        else state.lockedTracks.add(tr);
        renderTimeline();
        toast(`${tr.toUpperCase()} ${state.lockedTracks.has(tr) ? 'locked' : 'unlocked'}`);
      });
      ctrls.appendChild(lockBtn);

      if (isVid) {
        const eyeBtn = document.createElement('button');
        eyeBtn.type = 'button';
        eyeBtn.className = 'track-ctrl-btn' + (state.hiddenTracks.has(tr) ? ' active-hide' : '');
        eyeBtn.title = `Toggle ${tr.toUpperCase()} visibility`;
        eyeBtn.textContent = state.hiddenTracks.has(tr) ? '○' : '●';
        eyeBtn.addEventListener('click', () => {
          if (state.hiddenTracks.has(tr)) state.hiddenTracks.delete(tr);
          else state.hiddenTracks.add(tr);
          renderTimeline();
          syncPreviewToPlayhead(false);
        });
        const mBtn = document.createElement('button');
        mBtn.type = 'button';
        mBtn.className = 'track-ctrl-btn' + (state.mutedTracks.has(tr) ? ' active-mute' : '');
        mBtn.title = `Mute ${tr.toUpperCase()} audio`;
        mBtn.textContent = 'M';
        mBtn.addEventListener('click', () => {
          if (state.mutedTracks.has(tr)) state.mutedTracks.delete(tr);
          else state.mutedTracks.add(tr);
          renderTimeline();
          syncPreviewToPlayhead(false);
        });
        ctrls.append(eyeBtn, mBtn);
      } else {
        const mBtn = document.createElement('button');
        mBtn.type = 'button';
        mBtn.className = 'track-ctrl-btn' + (state.mutedTracks.has(tr) ? ' active-mute' : '');
        mBtn.title = `Mute ${tr.toUpperCase()}`;
        mBtn.textContent = 'M';
        mBtn.addEventListener('click', () => {
          if (state.mutedTracks.has(tr)) state.mutedTracks.delete(tr);
          else state.mutedTracks.add(tr);
          renderTimeline();
          syncPreviewToPlayhead(false);
        });
        const sBtn = document.createElement('button');
        sBtn.type = 'button';
        sBtn.className = 'track-ctrl-btn' + (state.soloTracks.has(tr) ? ' active-solo' : '');
        sBtn.title = `Solo ${tr.toUpperCase()}`;
        sBtn.textContent = 'S';
        sBtn.addEventListener('click', () => {
          if (state.soloTracks.has(tr)) state.soloTracks.delete(tr);
          else state.soloTracks.add(tr);
          renderTimeline();
          syncPreviewToPlayhead(false);
        });
        ctrls.append(mBtn, sBtn);
      }

      hdr.append(badge, ctrls);
      headersList.appendChild(hdr);

      // Track Lane
      const lane = document.createElement('div');
      lane.className = 'track-lane' + (locked ? ' track-locked' : '');
      lane.id = 'track-' + tr;
      lane.dataset.track = tr;
      lane.addEventListener('pointerdown', (e) => {
        if (state.tool === 'hand' || state.tool === 'zoom') return;
        if (e.target !== lane) return;
        state.selectedGap = null;
        const rect = $('timeline-canvas').getBoundingClientRect();
        scrubTo((e.clientX - rect.left) / state.zoomPxPerSec);
        document.querySelectorAll('.tl-gap-block.selected').forEach(g => g.classList.remove('selected'));
      });

      // Render Clickable Gap Blocks (Premiere Pro Gap Selection + Ripple Delete Gap)
      const tClips = getTrackClips(tr);
      let cursor = 0;
      for (const tc of tClips) {
        if (tc.timelineStart > cursor + 0.015) {
          const gapStart = cursor;
          const gapEnd = tc.timelineStart;
          const gapEl = document.createElement('div');
          const isSelGap = state.selectedGap &&
            state.selectedGap.track === tr &&
            Math.abs(state.selectedGap.start - gapStart) < 0.02 &&
            Math.abs(state.selectedGap.end - gapEnd) < 0.02;
          gapEl.className = 'tl-gap-block' + (isSelGap ? ' selected' : '');
          gapEl.style.left = (gapStart * pxPerSec) + 'px';
          gapEl.style.width = Math.max(8, (gapEnd - gapStart) * pxPerSec) + 'px';
          gapEl.title = `Empty gap (${(gapEnd - gapStart).toFixed(2)}s) — Click & press Delete to Close Gap`;
          gapEl.dataset.gapTrack = tr;
          gapEl.dataset.gapStart = String(gapStart);
          gapEl.dataset.gapEnd = String(gapEnd);
          gapEl.addEventListener('pointerdown', (e) => {
            if (state.tool === 'hand' || state.tool === 'zoom') return;
            e.stopPropagation();
            state.selectedGap = { track: tr, start: gapStart, end: gapEnd };
            state.selectedClipId = null;
            renderTimeline();
            renderInspector();
            toast(`Selected ${(gapEnd - gapStart).toFixed(2)}s gap on ${tr.toUpperCase()} — Press Delete or Close Gap`);
          });
          lane.appendChild(gapEl);
        }
        cursor = Math.max(cursor, tc.timelineStart + clipDuration(tc));
      }

      // Render Clips on this Lane
      for (const c of tClips) {
        ensureClipDefaults(c);
        const m = state.media.get(c.mediaId);
        if (!m) continue;
        const dur = clipDuration(c);
        const leftPx = c.timelineStart * pxPerSec;
        const wPx = Math.max(18, dur * pxPerSec);

        const el = document.createElement('div');
        const lblCls = (c.labelColor && c.labelColor !== 'default') ? ` label-${c.labelColor}` : '';
        el.className = `tl-clip ${isAudioTrack(c.track) ? 'track-audio' : 'track-video'}${m.isImage ? ' is-image' : ''}${lblCls}${c.disabled ? ' disabled' : ''}${c.id === state.selectedClipId ? ' selected' : ''}${c.muted || effectiveMuted.has(c.track) ? ' muted' : ''}`;
        el.style.left = leftPx + 'px';
        el.style.width = wPx + 'px';
        el.dataset.clipId = c.id;

        // Premiere Video Filmstrip Thumbnails inside clips
        if (state.showThumbs && m.hasVideo && m.thumbUrl && wPx >= 36) {
          const strip = document.createElement('div');
          strip.className = 'clip-filmstrip';
          strip.style.backgroundImage = `url("${m.thumbUrl}")`;
          el.appendChild(strip);
        }

        // Visual Freeze-Hold zone when video is extended past its original duration
        const extraHold = (!m.isImage && c.trimEnd > m.duration + 0.04) ? (c.trimEnd - m.duration) : 0;
        if (extraHold > 0.04) {
          const holdZone = document.createElement('div');
          holdZone.className = 'clip-hold-zone';
          holdZone.style.width = Math.min(wPx - 4, extraHold * pxPerSec) + 'px';
          el.appendChild(holdZone);
        }

        // Transition-In visual wedge (Cross Dissolve / Dip to Black)
        if (c.transitionIn && c.transitionIn !== 'none' && c.transitionDur > 0.04) {
          const tb = document.createElement('div');
          tb.className = 'clip-transition-badge' + (c.transitionIn === 'dip_black' ? ' dip' : '');
          tb.style.width = Math.max(10, Math.min(wPx * 0.48, c.transitionDur * pxPerSec)) + 'px';
          el.appendChild(tb);
        }

        if (c.fadeIn > 0.02) {
          const fi = document.createElement('div');
          fi.className = 'fade-indicator in';
          fi.style.width = Math.min(wPx * 0.48, c.fadeIn * pxPerSec) + 'px';
          el.appendChild(fi);
        }
        if (c.fadeOut > 0.02) {
          const fo = document.createElement('div');
          fo.className = 'fade-indicator out';
          fo.style.width = Math.min(wPx * 0.48, c.fadeOut * pxPerSec) + 'px';
          el.appendChild(fo);
        }

        const topRow = document.createElement('div');
        topRow.className = 'clip-top-row';
        const title = document.createElement('span');
        title.className = 'clip-title';
        title.textContent = m.name;

        const badges = document.createElement('div');
        badges.className = 'clip-badges';
        if (m.isImage) addChip(badges, 'IMG');
        if (extraHold > 0.04) addChip(badges, 'HOLD');
        if (c.muted) addChip(badges, 'MUTE');
        if (c.transitionIn === 'cross_dissolve') addChip(badges, 'X-DIS');
        else if (c.transitionIn === 'dip_black') addChip(badges, 'DIP');
        if (c.keyframes.length > 0) addChip(badges, `◆${c.keyframes.length}`);
        if (c.cropW < 0.999 || c.cropH < 0.999) addChip(badges, 'CROP');
        if (c.speed && Math.abs(c.speed - 1.0) > 0.01) addChip(badges, `${c.speed.toFixed(2)}x`);
        const volDb = getClipVolumeDb(c);
        if (m.hasAudio && Math.abs(volDb) >= 0.5 && !c.muted) addChip(badges, `${volDb > 0 ? '+' : ''}${volDb.toFixed(0)}dB`);
        const durChip = addChip(badges, dur.toFixed(1) + 's');
        durChip.classList.add('clip-dur-chip');

        topRow.append(title, badges);
        el.appendChild(topRow);

        // Audio Waveform Bars
        const peaks = state.peaks.get(c.mediaId);
        if (peaks && m.hasAudio && !c.muted) {
          const wf = document.createElement('div');
          wf.className = 'clip-waveform';
          const barCount = Math.max(8, Math.min(48, Math.floor(wPx / 5)));
          const startRatio = c.trimStart / Math.max(0.01, m.duration);
          const endRatio = c.trimEnd / Math.max(0.01, m.duration);
          const gainScale = clamp(dbToGain(volDb), 0.12, 1.8);
          for (let i = 0; i < barCount; i++) {
            const r = startRatio + ((i + 0.5) / barCount) * (endRatio - startRatio);
            const pIdx = clamp(Math.floor(r * peaks.length), 0, peaks.length - 1);
            const bar = document.createElement('div');
            bar.className = 'wf-bar';
            bar.style.height = Math.max(10, Math.min(100, Math.round(peaks[pIdx] * 90 * gainScale))) + '%';
            wf.appendChild(bar);
          }
          el.appendChild(wf);
        }

        // Draggable Premiere Volume Rubber-Band Line (on all clips containing audio!)
        if (m.hasAudio && !c.muted && wPx >= 34) {
          const volLine = document.createElement('div');
          volLine.className = 'clip-vol-line';
          volLine.style.top = dbToLineTopPct(volDb) + '%';
          volLine.title = `Volume ${fmtDb(volDb, false)} — Drag up/down to adjust dB`;
          attachVolumeLineDrag(volLine, el, c);
          el.appendChild(volLine);
        }

        // Keyframe Diamond Markers along bottom of video/image clips
        if (c.keyframes && c.keyframes.length > 0) {
          for (const kf of c.keyframes) {
            const frac = clamp(kf.time / Math.max(0.01, dur), 0.02, 0.98);
            const dia = document.createElement('div');
            dia.className = 'clip-kf-diamond';
            dia.style.left = (frac * 100) + '%';
            el.appendChild(dia);
          }
        }

        const leftH = document.createElement('div');
        leftH.className = 'trim-handle left';
        const rightH = document.createElement('div');
        rightH.className = 'trim-handle right';
        el.append(leftH, rightH);

        attachClipInteractions(el, leftH, rightH, c);
        lane.appendChild(el);
      }

      lanesList.appendChild(lane);
    }

    applyLaneToolClasses();
    updatePlayheadVisual();
    drawTimeRuler();
    renderTimelineExtras();
    syncMoveZoomBar();
    document.documentElement.style.setProperty('--track-row-h', state.trackRowHeight + 'px');
    $('timeline-summary').textContent = `${fmtShortTime(getTotalDuration())} · ${state.clips.length} clip${state.clips.length === 1 ? '' : 's'}`;
  }

  function addChip(parent, text) {
    const chip = document.createElement('span');
    chip.className = 'clip-chip';
    chip.textContent = text;
    parent.appendChild(chip);
    return chip;
  }

  function attachVolumeLineDrag(volLine, clipEl, clip) {
    volLine.addEventListener('pointerdown', (e) => {
      if (state.tool === 'razor' || state.tool === 'hand' || state.tool === 'zoom') return;
      e.stopPropagation();
      e.preventDefault();
      selectClipInPlace(clip.id);
      volLine.classList.add('active');
      try { volLine.setPointerCapture(e.pointerId); } catch {}
      pushHistory();

      const clipRect = clipEl.getBoundingClientRect();
      const onMove = (ev) => {
        const relPct = ((ev.clientY - clipRect.top) / Math.max(10, clipRect.height)) * 100;
        const nextDb = lineTopPctToDb(relPct);
        clip.volumeDb = nextDb;
        clip.hasVolumeDb = true;
        clip.volume = Number(dbToGain(nextDb).toFixed(4));
        volLine.style.top = dbToLineTopPct(nextDb) + '%';
        const centerX = (clip.timelineStart + clipDuration(clip) * 0.5) * state.zoomPxPerSec;
        showDragTooltip(centerX, `Vol ${fmtDb(nextDb, false)}`);
        renderInspector();
        syncPreviewToPlayhead(false);
      };
      const onUp = () => {
        volLine.classList.remove('active');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        showDragTooltip(0, '');
        renderTimeline();
        renderInspector();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  // ---------- Premiere-Style Snap, Ghost, Vertical Layer Detection & Placement ----------
  function selectClipInPlace(clipId) {
    state.selectedClipId = clipId;
    state.selectedGap = null;
    document.querySelectorAll('.tl-clip').forEach(node => {
      node.classList.toggle('selected', node.dataset.clipId === clipId);
    });
    document.querySelectorAll('.tl-gap-block.selected').forEach(node => node.classList.remove('selected'));
    renderInspector();
    renderCropOverlay();
    syncPreviewToPlayhead(false);
  }

  function showSnapGuide(timeSec) {
    const guide = $('snap-guide');
    if (timeSec === null || timeSec === undefined) {
      guide.hidden = true;
      return;
    }
    guide.hidden = false;
    guide.style.left = (timeSec * state.zoomPxPerSec) + 'px';
  }

  function showDragTooltip(xPx, text) {
    const tip = $('drag-tooltip');
    if (!text) {
      tip.hidden = true;
      return;
    }
    tip.hidden = false;
    tip.style.left = Math.max(46, xPx) + 'px';
    tip.textContent = text;
  }

  function ensureCanvasFits(endSec) {
    const needed = Math.ceil((endSec + 4) * state.zoomPxPerSec);
    const cur = parseFloat($('timeline-canvas').style.width) || 0;
    if (needed > cur) $('timeline-canvas').style.width = needed + 'px';
  }

  function getSnapTargets(ignoreClipId) {
    const targets = [0, state.playhead];
    for (const c of state.clips) {
      if (c.id === ignoreClipId) continue;
      targets.push(c.timelineStart);
      targets.push(c.timelineStart + clipDuration(c));
    }
    return targets;
  }

  function snapMovePosition(rawStart, dur, ignoreClipId) {
    if (!state.snap) {
      showSnapGuide(null);
      return Math.max(0, rawStart);
    }
    const threshSec = 10 / state.zoomPxPerSec;
    const targets = getSnapTargets(ignoreClipId);
    let bestStart = Math.max(0, rawStart);
    let bestDist = threshSec;
    let snapLine = null;

    for (const t of targets) {
      const dStart = Math.abs(rawStart - t);
      if (dStart < bestDist) {
        bestDist = dStart;
        bestStart = Math.max(0, t);
        snapLine = t;
      }
      const dEnd = Math.abs((rawStart + dur) - t);
      if (dEnd < bestDist && t - dur >= 0) {
        bestDist = dEnd;
        bestStart = Math.max(0, t - dur);
        snapLine = t;
      }
    }
    showSnapGuide(snapLine);
    return Number(bestStart.toFixed(6));
  }

  function snapEdgeTime(rawEdge, ignoreClipId, extraTargets = []) {
    if (!state.snap) {
      showSnapGuide(null);
      return Math.max(0, rawEdge);
    }
    const threshSec = 10 / state.zoomPxPerSec;
    const targets = getSnapTargets(ignoreClipId).concat(extraTargets);
    let best = Math.max(0, rawEdge);
    let bestDist = threshSec;
    let snapLine = null;
    for (const t of targets) {
      const d = Math.abs(rawEdge - t);
      if (d < bestDist) {
        bestDist = d;
        best = Math.max(0, t);
        snapLine = t;
      }
    }
    showSnapGuide(snapLine);
    return Number(best.toFixed(6));
  }

  function resolveTrackPlacement(movedClip) {
    if (state.ripple) {
      packTrackRipple(movedClip.track);
      return;
    }
    const trackClips = getTrackClips(movedClip.track);
    for (let i = 1; i < trackClips.length; i++) {
      const prev = trackClips[i - 1];
      const cur = trackClips[i];
      const prevEnd = prev.timelineStart + clipDuration(prev);
      if (cur.timelineStart < prevEnd - 0.005) {
        cur.timelineStart = Number(prevEnd.toFixed(6));
      }
    }
  }

  function detectCompatibleTargetTrack(clientY, isAudio, fallbackTrack) {
    const lanes = Array.from(document.querySelectorAll('.track-lane'))
      .filter(l => isAudio ? isAudioTrack(l.dataset.track) : isVideoTrack(l.dataset.track));
    if (lanes.length === 0) return { track: fallbackTrack, createNew: false, laneEl: null };

    // Auto-create new layer above highest video track or below lowest audio track
    const firstRect = lanes[0].getBoundingClientRect();
    const lastRect = lanes[lanes.length - 1].getBoundingClientRect();
    if (!isAudio && clientY < firstRect.top - 10 && state.videoTrackCount < 8) {
      return { track: 'v' + (state.videoTrackCount + 1), createNew: true, laneEl: lanes[0] };
    }
    if (isAudio && clientY > lastRect.bottom + 10 && state.audioTrackCount < 8) {
      return { track: 'a' + (state.audioTrackCount + 1), createNew: true, laneEl: lanes[lanes.length - 1] };
    }

    let bestLane = lanes[0];
    let bestDist = Infinity;
    for (const l of lanes) {
      const r = l.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) {
        return { track: l.dataset.track, createNew: false, laneEl: l };
      }
      const center = (r.top + r.bottom) * 0.5;
      const d = Math.abs(clientY - center);
      if (d < bestDist) {
        bestDist = d;
        bestLane = l;
      }
    }
    return { track: bestLane.dataset.track, createNew: false, laneEl: bestLane };
  }

  function clearLaneHighlights() {
    document.querySelectorAll('.track-lane.drop-target-hover').forEach(l => l.classList.remove('drop-target-hover'));
  }

  function createGhostElement(track, isImage, titleText, durText, leftPx, widthPx) {
    const ghost = document.createElement('div');
    ghost.className = `tl-clip-ghost ${isAudioTrack(track) ? 'track-audio' : 'track-video'}${isImage ? ' is-image' : ''}`;
    ghost.style.left = leftPx + 'px';
    ghost.style.width = Math.max(18, widthPx) + 'px';

    const row = document.createElement('div');
    row.className = 'clip-top-row';
    const t = document.createElement('span');
    t.className = 'clip-title';
    t.textContent = titleText;
    const d = document.createElement('span');
    d.className = 'clip-chip';
    d.textContent = durText;
    row.append(t, d);
    ghost.appendChild(row);
    return ghost;
  }

  let binGhostEl = null;
  function clearBinDragGhost() {
    if (binGhostEl) { binGhostEl.remove(); binGhostEl = null; }
    clearLaneHighlights();
    showSnapGuide(null);
    showDragTooltip(0, '');
  }

  function attachClipInteractions(el, leftH, rightH, clip) {
    // 1. Left Edge Trim / Extend
    leftH.addEventListener('pointerdown', (e) => {
      if (state.tool === 'razor' || state.tool === 'hand' || state.tool === 'zoom') return;
      e.stopPropagation();
      selectClipInPlace(clip.id);
      leftH.classList.add('active');
      try { leftH.setPointerCapture(e.pointerId); } catch {}
      pushHistory();

      const m = state.media.get(clip.mediaId);
      const isImg = !!(m && m.isImage);
      const startX = e.clientX;
      const origTrimStart = clip.trimStart;
      const origTrimEnd = clip.trimEnd;
      const origTlStart = clip.timelineStart;
      const origEndOnTl = origTlStart + clipDuration(clip);
      const spd = (clip.speed && clip.speed > 0.05) ? clip.speed : 1.0;
      const pxPerSec = state.zoomPxPerSec;
      const durChip = el.querySelector('.clip-dur-chip');

      const onMove = (ev) => {
        const rawDelta = (ev.clientX - startX) / pxPerSec;
        const snappedLeft = snapEdgeTime(Math.max(0, origTlStart + rawDelta), clip.id);
        const newTlStart = Math.min(origEndOnTl - 0.05, snappedLeft);

        if (isImg) {
          const newDur = Math.max(0.05, origEndOnTl - newTlStart);
          clip.timelineStart = Number(newTlStart.toFixed(6));
          clip.trimStart = 0;
          clip.trimEnd = Number((newDur * spd).toFixed(6));
        } else {
          const applied = newTlStart - origTlStart;
          const newTrimStart = clamp(origTrimStart + applied * spd, 0, clip.trimEnd - 0.05);
          const actualDelta = (newTrimStart - origTrimStart) / spd;
          clip.trimStart = Number(newTrimStart.toFixed(6));
          clip.timelineStart = Number(Math.max(0, origTlStart + actualDelta).toFixed(6));
        }

        const newDur = clipDuration(clip);
        el.style.left = (clip.timelineStart * pxPerSec) + 'px';
        el.style.width = Math.max(18, newDur * pxPerSec) + 'px';
        if (durChip) durChip.textContent = newDur.toFixed(1) + 's';
        showDragTooltip(clip.timelineStart * pxPerSec, `Start ${fmtShortTime(clip.timelineStart)} · Dur ${newDur.toFixed(3)}s`);
        renderInspector();
      };

      const onUp = () => {
        leftH.classList.remove('active');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        showSnapGuide(null);
        showDragTooltip(0, '');
        resolveTrackPlacement(clip);
        renderTimeline();
        renderInspector();
        syncPreviewToPlayhead(true);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // 2. Right Edge Trim / Extend / Ripple / Roll / Rate Stretch
    rightH.addEventListener('pointerdown', (e) => {
      if (state.tool === 'razor' || state.tool === 'hand' || state.tool === 'zoom') return;
      e.stopPropagation();
      selectClipInPlace(clip.id);
      rightH.classList.add('active');
      try { rightH.setPointerCapture(e.pointerId); } catch {}
      pushHistory();

      const m = state.media.get(clip.mediaId);
      const isImg = !!(m && m.isImage);
      const srcDur = m ? m.duration : clip.trimEnd;
      const startX = e.clientX;
      const origTrimEnd = clip.trimEnd;
      const origSpeed = (clip.speed && clip.speed > 0.05) ? clip.speed : 1.0;
      const origPlayDur = clipDuration(clip);
      const origEndOnTl = clip.timelineStart + origPlayDur;
      const pxPerSec = state.zoomPxPerSec;
      const durChip = el.querySelector('.clip-dur-chip');
      const maxEnd = isImg ? (clip.trimStart + 3600) : (srcDur + 600);
      const naturalEndOnTl = clip.timelineStart + Math.max(0.05, (srcDur - clip.trimStart) / origSpeed);

      const trackClips = getTrackClips(clip.track);
      const downstream = trackClips
        .filter(x => x.id !== clip.id && x.timelineStart >= origEndOnTl - 0.02)
        .map(x => ({ clip: x, origStart: x.timelineStart }));
      const adjRight = trackClips.find(x => x.id !== clip.id && Math.abs(x.timelineStart - origEndOnTl) < 0.06) || null;
      const adjRightOrigStart = adjRight ? adjRight.timelineStart : 0;
      const adjRightOrigTrimStart = adjRight ? adjRight.trimStart : 0;

      const onMove = (ev) => {
        const dt = (ev.clientX - startX) / pxPerSec;
        const rawEndOnTl = origEndOnTl + dt;
        const snappedEnd = snapEdgeTime(rawEndOnTl, clip.id, isImg ? [] : [naturalEndOnTl]);
        const desiredPlayDur = Math.max(0.02, snappedEnd - clip.timelineStart);

        if (state.tool === 'rate-stretch') {
          const rawSpan = Math.max(0.05, origTrimEnd - clip.trimStart);
          const newSpd = clamp(rawSpan / desiredPlayDur, 0.25, 4.0);
          clip.speed = Number(newSpd.toFixed(2));
          const newDur = clipDuration(clip);
          el.style.width = Math.max(18, newDur * pxPerSec) + 'px';
          ensureCanvasFits(clip.timelineStart + newDur);
          if (durChip) durChip.textContent = newDur.toFixed(1) + 's';
          showDragTooltip((clip.timelineStart + newDur) * pxPerSec, `Speed ${clip.speed.toFixed(2)}x · Dur ${newDur.toFixed(3)}s`);
          renderInspector();
          return;
        }

        const desiredMediaEnd = clip.trimStart + desiredPlayDur * origSpeed;
        clip.trimEnd = Number(clamp(desiredMediaEnd, clip.trimStart + 0.02, maxEnd).toFixed(6));
        const newDur = clipDuration(clip);
        const deltaDur = newDur - origPlayDur;

        if (state.tool === 'ripple') {
          for (const d of downstream) {
            d.clip.timelineStart = Number(Math.max(0, d.origStart + deltaDur).toFixed(6));
            const dEl = document.querySelector(`.tl-clip[data-clip-id="${d.clip.id}"]`);
            if (dEl) dEl.style.left = (d.clip.timelineStart * pxPerSec) + 'px';
          }
        } else if (state.tool === 'roll' && adjRight) {
          const adjSpd = (adjRight.speed && adjRight.speed > 0.05) ? adjRight.speed : 1.0;
          const newAdjTrimStart = clamp(adjRightOrigTrimStart + deltaDur * adjSpd, 0, adjRight.trimEnd - 0.05);
          const adjDeltaPlay = (newAdjTrimStart - adjRightOrigTrimStart) / adjSpd;
          adjRight.trimStart = Number(newAdjTrimStart.toFixed(6));
          adjRight.timelineStart = Number(Math.max(0, adjRightOrigStart + adjDeltaPlay).toFixed(6));
          const aEl = document.querySelector(`.tl-clip[data-clip-id="${adjRight.id}"]`);
          if (aEl) {
            aEl.style.left = (adjRight.timelineStart * pxPerSec) + 'px';
            aEl.style.width = Math.max(18, clipDuration(adjRight) * pxPerSec) + 'px';
          }
        }

        el.style.width = Math.max(18, newDur * pxPerSec) + 'px';
        ensureCanvasFits(clip.timelineStart + newDur);
        if (durChip) durChip.textContent = newDur.toFixed(1) + 's';

        const holdExtra = (!isImg && clip.trimEnd > srcDur + 0.04) ? (clip.trimEnd - srcDur) : 0;
        const prefix = state.tool === 'ripple' ? 'Ripple · ' : (state.tool === 'roll' ? 'Roll · ' : '');
        const tipText = holdExtra > 0.04
          ? `${prefix}Dur ${newDur.toFixed(3)}s (Hold +${holdExtra.toFixed(2)}s)`
          : `${prefix}Dur ${newDur.toFixed(3)}s`;
        showDragTooltip((clip.timelineStart + newDur) * pxPerSec, tipText);
        renderInspector();
      };

      const onUp = () => {
        rightH.classList.remove('active');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        showSnapGuide(null);
        showDragTooltip(0, '');
        if (state.tool !== 'ripple' && state.tool !== 'roll') resolveTrackPlacement(clip);
        renderTimeline();
        renderInspector();
        syncPreviewToPlayhead(true);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // 3. Clip Body Interactions (Right-Click Context Menu, Alt+Drag Duplicate, Vertical Multi-Layer Ghost Drag, Track Select Forward, Razor, Slip)
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openClipContextMenu(clip, e.clientX, e.clientY);
    });

    el.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      if (e.target.classList.contains('trim-handle') || e.target.classList.contains('clip-vol-line')) return;
      if (state.tool === 'hand' || state.tool === 'zoom') return;
      e.stopPropagation();
      closeClipContextMenu();

      if (isTrackLocked(clip.track)) {
        selectClipInPlace(clip.id);
        toast(`Track ${clip.track.toUpperCase()} is locked — click L in header to unlock`);
        return;
      }

      if (state.tool === 'razor') {
        const rect = $('timeline-canvas').getBoundingClientRect();
        const clickTime = (e.clientX - rect.left) / state.zoomPxPerSec;
        splitClipAtTime(clip.id, clickTime, e.shiftKey);
        return;
      }

      selectClipInPlace(clip.id);
      try { el.setPointerCapture(e.pointerId); } catch {}
      const isAltDuplicate = !!e.altKey;

      const m = state.media.get(clip.mediaId);
      const isImg = !!(m && m.isImage);
      const clipIsAudio = isAudioTrack(clip.track);
      const dur = clipDuration(clip);
      const pxPerSec = state.zoomPxPerSec;
      const startX = e.clientX;
      const startY = e.clientY;
      const origStart = clip.timelineStart;
      const origTrack = clip.track;
      const origTrimStart = clip.trimStart;
      const origTrimEnd = clip.trimEnd;

      // Slip Tool (Y)
      if (state.tool === 'slip' && !isImg && m) {
        pushHistory();
        const span = origTrimEnd - origTrimStart;
        const onMove = (ev) => {
          const dt = (ev.clientX - startX) / pxPerSec;
          const newIn = clamp(origTrimStart + dt, 0, Math.max(0, m.duration - span));
          clip.trimStart = Number(newIn.toFixed(6));
          clip.trimEnd = Number((newIn + span).toFixed(6));
          showDragTooltip((clip.timelineStart + dur / 2) * pxPerSec, `Slip In ${clip.trimStart.toFixed(3)}s · Out ${clip.trimEnd.toFixed(3)}s`);
          renderInspector();
          syncPreviewToPlayhead(true);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          showDragTooltip(0, '');
          renderTimeline();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return;
      }

      // Selection (V) or Track Select Forward (A) with Translucent Ghost + Vertical Layer Switching!
      const isTrackFwd = (state.tool === 'track-select');
      const movingGroup = isTrackFwd
        ? getTrackClips(clip.track).filter(x => x.timelineStart >= origStart - 0.005)
        : [clip];
      const origStarts = movingGroup.map(x => x.timelineStart);

      let moved = false;
      let ghosts = [];
      let appliedDelta = 0;
      let targetTrackInfo = { track: origTrack, createNew: false, laneEl: el.parentElement };

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        if (!moved) {
          moved = true;
          pushHistory();
          for (const mc of movingGroup) {
            const mEl = document.querySelector(`.tl-clip[data-clip-id="${mc.id}"]`);
            if (mEl) mEl.classList.add('dragging-origin');
            const mm = state.media.get(mc.mediaId);
            const g = createGhostElement(
              mc.track,
              !!(mm && mm.isImage),
              mm ? mm.name : 'Clip',
              clipDuration(mc).toFixed(1) + 's',
              mc.timelineStart * pxPerSec,
              clipDuration(mc) * pxPerSec
            );
            el.parentElement.appendChild(g);
            ghosts.push({ el: g, clip: mc });
          }
        }

        // Detect target vertical layer when moving a single clip
        clearLaneHighlights();
        if (!isTrackFwd) {
          targetTrackInfo = detectCompatibleTargetTrack(ev.clientY, clipIsAudio, origTrack);
          if (targetTrackInfo.laneEl) {
            targetTrackInfo.laneEl.classList.add('drop-target-hover');
            if (ghosts[0] && ghosts[0].el.parentElement !== targetTrackInfo.laneEl) {
              targetTrackInfo.laneEl.appendChild(ghosts[0].el);
            }
          }
        }

        const rawStart = Math.max(0, origStart + dx / pxPerSec);
        const snappedLead = snapMovePosition(rawStart, dur, clip.id);
        appliedDelta = snappedLead - origStart;

        for (let i = 0; i < ghosts.length; i++) {
          const newStart = Math.max(0, origStarts[i] + appliedDelta);
          ghosts[i].el.style.left = (newStart * pxPerSec) + 'px';
          ensureCanvasFits(newStart + clipDuration(ghosts[i].clip));
        }

        const leadPx = Math.max(0, origStart + appliedDelta) * pxPerSec;
        const trackTag = targetTrackInfo.createNew
          ? `+ New ${targetTrackInfo.track.toUpperCase()}`
          : targetTrackInfo.track.toUpperCase();
        const labelPrefix = isAltDuplicate ? `Duplicate → ${trackTag} · ` : (isTrackFwd ? `Track (${movingGroup.length}) → ` : `${trackTag} · `);
        showDragTooltip(leadPx + (dur * pxPerSec) / 2, `${labelPrefix}${fmtShortTime(Math.max(0, origStart + appliedDelta))}`);
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        clearLaneHighlights();
        for (const mc of movingGroup) {
          const mEl = document.querySelector(`.tl-clip[data-clip-id="${mc.id}"]`);
          if (mEl) mEl.classList.remove('dragging-origin');
        }
        for (const g of ghosts) g.el.remove();
        showSnapGuide(null);
        showDragTooltip(0, '');

        if (moved) {
          if (!isTrackFwd && isTrackLocked(targetTrackInfo.track)) {
            toast(`Track ${targetTrackInfo.track.toUpperCase()} is locked`, true);
            renderTimeline();
            return;
          }
          if (!isTrackFwd && targetTrackInfo.createNew) {
            if (isVideoTrack(targetTrackInfo.track)) state.videoTrackCount = Math.max(state.videoTrackCount, trackNum(targetTrackInfo.track));
            if (isAudioTrack(targetTrackInfo.track)) state.audioTrackCount = Math.max(state.audioTrackCount, trackNum(targetTrackInfo.track));
          }
          if (isAltDuplicate && !isTrackFwd) {
            const dup = duplicateClipObj(clip, Math.max(0, origStart + appliedDelta), targetTrackInfo.track);
            state.clips.push(dup);
            state.selectedClipId = dup.id;
            resolveTrackPlacement(dup);
            toast(`Duplicated clip onto ${dup.track.toUpperCase()}`);
          } else {
            for (let i = 0; i < movingGroup.length; i++) {
              movingGroup[i].timelineStart = Number(Math.max(0, origStarts[i] + appliedDelta).toFixed(6));
              if (!isTrackFwd) movingGroup[i].track = targetTrackInfo.track;
            }
            resolveTrackPlacement(clip);
          }
          renderTimeline();
          renderInspector();
          syncPreviewToPlayhead(true);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  // ---------- Rendering: Inspector & Crop Overlay ----------
  function renderInspector() {
    const c = getSelectedClip();
    if (!c) {
      $('inspector-empty').hidden = false;
      $('inspector-body').hidden = true;
      $('inspector-track-badge').hidden = true;
      return;
    }

    ensureClipDefaults(c);
    const m = state.media.get(c.mediaId);
    const isVid = isVideoTrack(c.track);
    $('inspector-empty').hidden = true;
    $('inspector-body').hidden = false;
    $('inspector-track-badge').hidden = false;
    $('inspector-track-badge').textContent = c.track.toUpperCase();
    $('inspector-track-badge').className = 'badge-track ' + (isVid ? 'video' : 'audio');

    $('insp-name').textContent = m ? m.name : 'Clip';
    $('insp-meta').textContent = m
      ? (m.hasVideo ? `${m.width}×${m.height} · ${m.fps} fps · ${m.videoCodec}` : `Audio · ${m.audioCodec}`)
      : '';

    $('insp-in').value = c.trimStart.toFixed(3);
    $('insp-out').value = c.trimEnd.toFixed(3);
    $('insp-dur').value = clipDuration(c).toFixed(3);

    const spd = (c.speed && c.speed > 0.05) ? c.speed : 1.0;
    $('insp-speed').value = String(Math.round(spd * 100));
    $('insp-speed-val').textContent = `${spd.toFixed(2)}x`;
    syncSliderVisual($('insp-speed'));

    // Motion / Transform + Keyframes
    $('insp-motion-section').hidden = !isVid;
    if (isVid) {
      const localT = clamp(state.playhead - c.timelineStart, 0, clipDuration(c));
      const tr = evalClipTransform(c, localT);
      const nearKf = getKeyframeNear(c, localT);

      $('insp-pos-x').value = String(Math.round(tr.posX));
      $('insp-pos-y').value = String(Math.round(tr.posY));
      $('insp-scale').value = String(Math.round(tr.scale));
      $('insp-scale-val').textContent = `${Math.round(tr.scale)}%`;
      syncSliderVisual($('insp-scale'));

      $('insp-rot').value = String(Math.round(tr.rotation));
      $('insp-rot-val').textContent = `${Math.round(tr.rotation)}°`;
      syncSliderVisual($('insp-rot'));

      $('insp-opacity').value = String(Math.round(tr.opacity));
      $('insp-opacity-val').textContent = `${Math.round(tr.opacity)}%`;
      syncSliderVisual($('insp-opacity'));

      $('btn-kf-toggle').classList.toggle('has-kf', !!nearKf);
      $('btn-kf-toggle').textContent = nearKf ? '◆ Keyframed' : '◆ + Keyframe';
      const easeActive = (nearKf ? nearKf.easing : (c.keyframes[0] ? c.keyframes[0].easing : 'ease')) === 'ease';
      $('btn-kf-ease').classList.toggle('active', easeActive);
      $('btn-kf-ease').textContent = easeActive ? 'Ease' : 'Linear';
      $('insp-kf-count').textContent = `${c.keyframes.length} KF${c.keyframes.length === 1 ? '' : 's'}`;
    }

    // Audio dB Volume
    const volDb = getClipVolumeDb(c);
    $('insp-vol-db').value = String(volDb);
    $('insp-vol-val').textContent = fmtDb(volDb, c.muted);
    syncSliderVisual($('insp-vol-db'));

    $('btn-insp-mute').textContent = c.muted ? 'Unmute' : 'Mute';
    $('btn-detach-audio').hidden = !(isVid && m && m.hasAudio);

    // Transitions & Fades
    $('insp-trans-row').hidden = !isVid;
    if (isVid) {
      $('insp-trans-type').value = c.transitionIn || 'none';
      $('insp-trans-dur').value = Number(c.transitionDur || 0.5).toFixed(1);
    }

    $('insp-fadein').value = c.fadeIn.toFixed(1);
    $('insp-fadein-val').textContent = c.fadeIn.toFixed(1) + 's';
    syncSliderVisual($('insp-fadein'));

    $('insp-fadeout').value = c.fadeOut.toFixed(1);
    $('insp-fadeout-val').textContent = c.fadeOut.toFixed(1) + 's';
    syncSliderVisual($('insp-fadeout'));

    $('insp-crop-section').hidden = !isVid;
    $('insp-crop-x').value = String(Math.round(c.cropX * 100));
    $('insp-crop-y').value = String(Math.round(c.cropY * 100));
    $('insp-crop-w').value = String(Math.round(c.cropW * 100));
    $('insp-crop-h').value = String(Math.round(c.cropH * 100));
  }

  function renderCropOverlay() {
    const c = getSelectedClip();
    const overlay = $('crop-overlay');
    const btn = $('btn-toggle-crop-overlay');
    btn.classList.toggle('active', state.showCropOverlay);

    if (!state.showCropOverlay || !c || !isVideoTrack(c.track)) {
      overlay.hidden = true;
      return;
    }

    overlay.hidden = false;
    const box = $('crop-box');
    box.style.left = (c.cropX * 100) + '%';
    box.style.top = (c.cropY * 100) + '%';
    box.style.width = (c.cropW * 100) + '%';
    box.style.height = (c.cropH * 100) + '%';

    const m = state.media.get(c.mediaId);
    if (m && m.width > 0) {
      const cw = Math.round(m.width * c.cropW);
      const ch = Math.round(m.height * c.cropH);
      $('crop-dim-label').textContent = `${cw}×${ch}`;
    } else {
      $('crop-dim-label').textContent = `${Math.round(c.cropW * 100)}%×${Math.round(c.cropH * 100)}%`;
    }
  }

  function renderAll() {
    syncWorkspaceMode();
    renderTimeline();
    renderInspector();
    renderCropOverlay();
    updatePreviewEmptyState();
    const layers = new Set(state.clips.map(c => c.track.toUpperCase()));
    $('editor-status-text').textContent = state.clips.length > 0
      ? `Ready · ${state.clips.length} clip${state.clips.length > 1 ? 's' : ''} across ${Array.from(layers).sort().join(', ')}`
      : 'Ready · Drag clips up to V2 to overlay or down to A2 to mix audio';
  }

  function updatePreviewEmptyState() {
    const hasClips = state.clips.length > 0;
    $('preview-empty').hidden = hasClips;
    $('preview-frame-wrap').hidden = !hasClips;
  }

  // ---------- Multi-Layer 60fps Composited Preview & Simultaneous Multi-Track Audio ----------
  function findClipAt(track, t) {
    return state.clips.find(c => !c.disabled && c.track === track && t >= c.timelineStart && t < c.timelineStart + clipDuration(c)) || null;
  }

  function getSequenceResolution() {
    for (let i = 1; i <= state.videoTrackCount; i++) {
      for (const c of state.clips) {
        if (c.track === 'v' + i) {
          const m = state.media.get(c.mediaId);
          if (m && m.width > 0 && m.height > 0) return { w: m.width, h: m.height };
        }
      }
    }
    return { w: 1920, h: 1080 };
  }

  function getOrCreateVideoLayer(track) {
    if (videoLayerPool.has(track)) return videoLayerPool.get(track);
    const stage = $('preview-layers');
    const z = trackNum(track);

    const video = document.createElement('video');
    video.className = 'preview-layer-el';
    video.playsInline = true;
    video.preload = 'auto';
    video.hidden = true;
    video.style.zIndex = String(z);
    video.dataset.track = track;
    video.addEventListener('error', () => {
      const c = findClipAt(track, state.playhead);
      if (!c) return;
      const m = state.media.get(c.mediaId);
      if (m && !video.src.includes('proxy=1')) video.src = m.streamUrl + '?proxy=1';
    });

    const img = document.createElement('img');
    img.className = 'preview-layer-el';
    img.alt = track.toUpperCase() + ' layer';
    img.hidden = true;
    img.style.zIndex = String(z);
    img.dataset.track = track;

    stage.append(video, img);
    const entry = { video, img, activeClipId: null };
    videoLayerPool.set(track, entry);
    return entry;
  }

  function getOrCreateAudioLayer(track) {
    if (audioLayerPool.has(track)) return audioLayerPool.get(track);
    const audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.dataset.track = track;
    $('preview-audio-pool').appendChild(audio);
    const entry = { audio, activeClipId: null };
    audioLayerPool.set(track, entry);
    return entry;
  }

  function updatePlayheadVisual() {
    $('playhead').style.left = (state.playhead * state.zoomPxPerSec) + 'px';
    $('timecode-display').textContent = `${fmtTimecode(state.playhead)} / ${fmtTimecode(getTotalDuration())}`;
  }

  function syncPreviewToPlayhead(forceSeek = false) {
    const t = state.playhead;
    const seqRes = getSequenceResolution();
    const stage = $('preview-layers');
    if (stage) stage.style.aspectRatio = `${seqRes.w} / ${seqRes.h}`;

    const effectiveMuted = getEffectiveMutedTracks();
    let activeVideoLayers = 0;

    // 1. Composite ALL Video Layers V1..VN simultaneously (bottom to top!)
    for (let i = 1; i <= state.videoTrackCount; i++) {
      const track = 'v' + i;
      const entry = getOrCreateVideoLayer(track);
      const vClip = state.hiddenTracks.has(track) ? null : findClipAt(track, t);

      if (vClip) {
        const m = state.media.get(vClip.mediaId);
        if (m) {
          activeVideoLayers++;
          const localT = t - vClip.timelineStart;
          const dur = clipDuration(vClip);
          const tr = evalClipTransform(vClip, localT);

          let alpha = clamp(tr.opacity / 100, 0, 1);
          if (vClip.transitionIn && vClip.transitionIn !== 'none' && vClip.transitionDur > 0.02 && localT < vClip.transitionDur) {
            alpha *= clamp(localT / vClip.transitionDur, 0, 1);
          }
          if (vClip.fadeIn > 0.02 && localT < vClip.fadeIn) alpha *= clamp(localT / vClip.fadeIn, 0, 1);
          if (vClip.fadeOut > 0.02 && dur - localT < vClip.fadeOut) alpha *= clamp((dur - localT) / vClip.fadeOut, 0, 1);

          const txPct = (tr.posX / Math.max(1, seqRes.w)) * 100;
          const tyPct = (tr.posY / Math.max(1, seqRes.h)) * 100;
          const sc = clamp(tr.scale / 100, 0.05, 5.0);
          const transformCss = `translate(${txPct.toFixed(3)}%, ${tyPct.toFixed(3)}%) scale(${sc.toFixed(4)}) rotate(${tr.rotation.toFixed(2)}deg)`;

          let clipPathCss = 'none';
          if (!state.showCropOverlay && (vClip.cropW < 0.999 || vClip.cropH < 0.999 || vClip.cropX > 0.001 || vClip.cropY > 0.001)) {
            const top = (vClip.cropY * 100).toFixed(2);
            const right = ((1 - vClip.cropX - vClip.cropW) * 100).toFixed(2);
            const bottom = ((1 - vClip.cropY - vClip.cropH) * 100).toFixed(2);
            const left = (vClip.cropX * 100).toFixed(2);
            clipPathCss = `inset(${top}% ${right}% ${bottom}% ${left}%)`;
          }

          if (m.isImage) {
            if (!entry.video.paused) entry.video.pause();
            entry.video.hidden = true;
            entry.img.hidden = false;
            if (!entry.img.src.endsWith(m.streamUrl)) entry.img.src = m.streamUrl;
            entry.img.style.opacity = String(clamp(alpha, 0, 1));
            entry.img.style.transform = transformCss;
            entry.img.style.clipPath = clipPathCss;
            entry.activeClipId = vClip.id;
          } else {
            entry.img.hidden = true;
            entry.video.hidden = false;
            if (entry.activeClipId !== vClip.id) {
              entry.activeClipId = vClip.id;
              if (!entry.video.src.endsWith(m.streamUrl)) entry.video.src = m.streamUrl;
              forceSeek = true;
            }
            const spd = (vClip.speed && vClip.speed > 0.05) ? vClip.speed : 1.0;
            const mediaTime = vClip.trimStart + localT * spd;
            const inHoldZone = mediaTime >= m.duration - 0.05;
            const clampedTime = inHoldZone ? Math.max(0, m.duration - 0.04) : mediaTime;

            if (Math.abs(entry.video.playbackRate - spd) > 0.02) {
              try { entry.video.playbackRate = clamp(spd, 0.25, 4.0); } catch {}
            }
            if (forceSeek || Math.abs(entry.video.currentTime - clampedTime) > 0.25) {
              try { entry.video.currentTime = clampedTime; } catch {}
            }

            entry.video.style.opacity = String(clamp(alpha, 0, 1));
            entry.video.style.transform = transformCss;
            entry.video.style.clipPath = clipPathCss;

            const gain = dbToGain(getClipVolumeDb(vClip));
            entry.video.muted = vClip.muted || effectiveMuted.has(track) || inHoldZone;
            entry.video.volume = clamp(gain * alpha, 0, 1);

            if (state.isPlaying && !inHoldZone && entry.video.paused) entry.video.play().catch(() => {});
            else if ((!state.isPlaying || inHoldZone) && !entry.video.paused) entry.video.pause();
          }
          continue;
        }
      }

      // No active clip on this video layer at playhead
      entry.activeClipId = null;
      if (!entry.video.paused) entry.video.pause();
      entry.video.hidden = true;
      entry.img.hidden = true;
    }

    // Hide any pooled video layers beyond videoTrackCount
    for (const [track, entry] of videoLayerPool.entries()) {
      if (trackNum(track) > state.videoTrackCount) {
        if (!entry.video.paused) entry.video.pause();
        entry.video.hidden = true;
        entry.img.hidden = true;
      }
    }

    $('preview-res-badge').textContent = activeVideoLayers > 0
      ? `${seqRes.w}×${seqRes.h}${activeVideoLayers > 1 ? ` · ${activeVideoLayers}L` : ''}`
      : (state.clips.length > 0 ? 'Gap' : '—');

    // 2. Mix ALL Audio Layers A1..AM simultaneously!
    for (let i = 1; i <= state.audioTrackCount; i++) {
      const track = 'a' + i;
      const entry = getOrCreateAudioLayer(track);
      const aClip = findClipAt(track, t);
      if (aClip) {
        const am = state.media.get(aClip.mediaId);
        if (am) {
          if (entry.activeClipId !== aClip.id) {
            entry.activeClipId = aClip.id;
            if (!entry.audio.src.endsWith(am.streamUrl)) entry.audio.src = am.streamUrl;
            forceSeek = true;
          }
          const spd = (aClip.speed && aClip.speed > 0.05) ? aClip.speed : 1.0;
          const localT = t - aClip.timelineStart;
          const dur = clipDuration(aClip);
          const aMediaTime = aClip.trimStart + localT * spd;
          if (Math.abs(entry.audio.playbackRate - spd) > 0.02) {
            try { entry.audio.playbackRate = clamp(spd, 0.25, 4.0); } catch {}
          }
          if (forceSeek || Math.abs(entry.audio.currentTime - aMediaTime) > 0.25) {
            try { entry.audio.currentTime = clamp(aMediaTime, 0, Math.max(0, am.duration - 0.02)); } catch {}
          }
          let fadeMul = 1.0;
          if (aClip.fadeIn > 0.02 && localT < aClip.fadeIn) fadeMul *= clamp(localT / aClip.fadeIn, 0, 1);
          if (aClip.fadeOut > 0.02 && dur - localT < aClip.fadeOut) fadeMul *= clamp((dur - localT) / aClip.fadeOut, 0, 1);

          entry.audio.muted = aClip.muted || effectiveMuted.has(track);
          entry.audio.volume = clamp(dbToGain(getClipVolumeDb(aClip)) * fadeMul, 0, 1);
          if (state.isPlaying && entry.audio.paused) entry.audio.play().catch(() => {});
          else if (!state.isPlaying && !entry.audio.paused) entry.audio.pause();
          continue;
        }
      }
      entry.activeClipId = null;
      if (!entry.audio.paused) entry.audio.pause();
    }
    updateVuMeter();
  }

  function wirePreviewMotionDrag() {
    const stage = $('preview-layers');
    const hud = $('preview-motion-hud');
    stage.addEventListener('pointerdown', (e) => {
      if (state.showCropOverlay) return;
      const c = getSelectedClip();
      if (!c || !isVideoTrack(c.track)) return;
      e.preventDefault();
      pushHistory();

      const seqRes = getSequenceResolution();
      const stageRect = stage.getBoundingClientRect();
      const localT = clamp(state.playhead - c.timelineStart, 0, clipDuration(c));
      const startTr = evalClipTransform(c, localT);
      const startX = e.clientX;
      const startY = e.clientY;

      const onMove = (ev) => {
        const dxSeq = ((ev.clientX - startX) / Math.max(1, stageRect.width)) * seqRes.w;
        const dySeq = ((ev.clientY - startY) / Math.max(1, stageRect.height)) * seqRes.h;
        const nextX = Math.round(startTr.posX + dxSeq);
        const nextY = Math.round(startTr.posY + dySeq);
        applyTransformFieldChange(c, { posX: nextX, posY: nextY });
        hud.hidden = false;
        hud.textContent = `Pos: ${nextX >= 0 ? '+' : ''}${nextX}, ${nextY >= 0 ? '+' : ''}${nextY}`;
        syncPreviewToPlayhead(false);
        renderInspector();
      };
      const onUp = () => {
        hud.hidden = true;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        renderTimeline();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  function togglePlay() {
    const total = getTotalDuration();
    if (total <= 0) return;
    if (state.isPlaying) {
      state.isPlaying = false;
      $('btn-play-pause').textContent = 'Play';
      cancelAnimationFrame(rafId);
      syncPreviewToPlayhead(false);
      return;
    }

    if (state.playhead >= total - 0.05) state.playhead = 0;
    state.isPlaying = true;
    $('btn-play-pause').textContent = 'Pause';
    lastRafTs = performance.now();
    syncPreviewToPlayhead(true);

    const tick = (now) => {
      if (!state.isPlaying) return;
      const dt = (now - lastRafTs) / 1000;
      lastRafTs = now;
      state.playhead += dt;
      if (state.playhead >= getTotalDuration()) {
        state.playhead = getTotalDuration();
        state.isPlaying = false;
        $('btn-play-pause').textContent = 'Play';
        updatePlayheadVisual();
        syncPreviewToPlayhead(false);
        return;
      }
      updatePlayheadVisual();
      syncPreviewToPlayhead(false);
      const sel = getSelectedClip();
      if (sel && sel.keyframes && sel.keyframes.length > 0) renderInspector();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function scrubTo(timeSec) {
    state.playhead = clamp(timeSec, 0, Math.max(0, getTotalDuration()));
    updatePlayheadVisual();
    syncPreviewToPlayhead(true);
    const sel = getSelectedClip();
    if (sel && sel.keyframes && sel.keyframes.length > 0) renderInspector();
  }

  function updateStepButtonsLabel() {
    const u = state.stepUnitSec;
    let s1 = '1ms', s10 = '10ms';
    if (u < 0.0001) { s1 = '1smp'; s10 = '10smp'; }
    else if (u >= 0.02) { s1 = '1f'; s10 = '10f'; }
    else if (u >= 0.009) { s1 = '10ms'; s10 = '100ms'; }

    $('btn-step-back-1').textContent = '-' + s1;
    $('btn-step-fwd-1').textContent = '+' + s1;
    $('btn-step-back-10').textContent = '-' + s10;
    $('btn-step-fwd-10').textContent = '+' + s10;
    $('btn-nudge-left').textContent = '-' + s1;
    $('btn-nudge-right').textContent = '+' + s1;
    updatePlayheadVisual();
    drawTimeRuler();
  }

  // ---------- One-Click YouTube & Instagram 4K Social Media Export Profiles ----------
  const SOCIAL_PROFILES = {
    youtube_4k: {
      codec: 'hevc', preset: 'max_quality', resolution: '2160p', scaleMode: 'fit', fps: 'source', container: 'mp4',
      suffix: 'YouTube_4K'
    },
    youtube_1080p: {
      codec: 'hevc', preset: 'max_quality', resolution: '1080p', scaleMode: 'fit', fps: 'source', container: 'mp4',
      suffix: 'YouTube_1080p'
    },
    instagram_reels_4k: {
      codec: 'hevc', preset: 'max_quality', resolution: 'vertical_2160p', scaleMode: 'fill', fps: 'source', container: 'mp4',
      suffix: 'Instagram_Reels_4K'
    },
    instagram_reels_1080p: {
      codec: 'h264', preset: 'max_quality', resolution: 'vertical_1080p', scaleMode: 'fill', fps: '30', container: 'mp4',
      suffix: 'Instagram_Reels_HD'
    },
    instagram_feed_4x5: {
      codec: 'h264', preset: 'max_quality', resolution: 'portrait_4x5', scaleMode: 'fill', fps: '30', container: 'mp4',
      suffix: 'Instagram_Feed_4x5'
    }
  };

  function applySocialProfile(profileId) {
    state.exportCfg.socialProfile = profileId;
    const p = SOCIAL_PROFILES[profileId];
    if (p) {
      state.exportCfg.codec = p.codec;
      state.exportCfg.preset = p.preset;
      state.exportCfg.resolution = p.resolution;
      state.exportCfg.scaleMode = p.scaleMode;
      state.exportCfg.fps = p.fps;
      state.exportCfg.container = p.container;
      const baseDir = state.exportCfg.outputDir || (state.health && state.health.defaultExportDir) || '';
      state.exportCfg.outputPath = (baseDir ? baseDir + '\\' : '') + 'PishDada_' + p.suffix + '.' + p.container;
    }
    syncWelcomeToModal();
    $('export-output-path').value = state.exportCfg.outputPath;
    requestEstimate();
  }

  function syncWelcomeToModal() {
    const presetHints = {
      max_quality: 'Visually lossless · HEVC CRF 23 / AV1 26',
      balanced: 'Great quality & big savings · HEVC CRF 26 / AV1 31',
      ultra_compact: 'Smallest file size · HEVC CRF 30 / AV1 36'
    };
    $('welcome-preset-pills').querySelectorAll('.seg-pill').forEach(p => {
      p.classList.toggle('active', p.dataset.preset === state.exportCfg.preset);
    });
    $('welcome-preset-hint').textContent = presetHints[state.exportCfg.preset] || 'Custom CRF';
    $('welcome-codec').value = state.exportCfg.codec;
    if ($('welcome-res').querySelector(`option[value="${state.exportCfg.resolution}"]`)) {
      $('welcome-res').value = state.exportCfg.resolution;
    }

    $('social-profile-cards').querySelectorAll('.social-card').forEach(c => {
      c.classList.toggle('active', c.dataset.social === state.exportCfg.socialProfile);
    });
    $('codec-cards').querySelectorAll('.codec-card').forEach(c => {
      c.classList.toggle('active', c.dataset.codec === state.exportCfg.codec);
    });
    $('export-preset-pills').querySelectorAll('.pill').forEach(p => {
      p.classList.toggle('active', p.dataset.preset === state.exportCfg.preset);
    });
    $('preset-block').hidden = (state.exportCfg.codec === 'copy');
    $('custom-crf-row').hidden = (state.exportCfg.preset !== 'custom');
    $('export-res').value = state.exportCfg.resolution;
    $('export-scale-mode').value = state.exportCfg.scaleMode || 'fit';
    $('export-fps').value = state.exportCfg.fps;
    $('export-container').value = state.exportCfg.container;

    const hasRange = state.rangeIn !== null && state.rangeOut !== null && state.rangeOut > state.rangeIn + 0.05;
    if (!hasRange) state.exportCfg.rangeMode = 'full';
    $('export-range-mode').value = state.exportCfg.rangeMode;
    $('export-range-badge').textContent = (hasRange && state.exportCfg.rangeMode === 'inout')
      ? `In→Out ${fmtShortTime(state.rangeIn)}–${fmtShortTime(state.rangeOut)}`
      : 'Full Timeline';
  }

  // ---------- Export Modal ----------
  function renderHardwareBadges() {
    const host = $('hw-badges');
    host.innerHTML = '';
    if (!state.health || !state.health.encoders) return;
    const hw = state.health.encoders.filter(e => e.isHardware && e.available);
    if (hw.length === 0) {
      const pill = document.createElement('span');
      pill.className = 'hw-pill off';
      pill.textContent = 'Software CPU Fallback Ready';
      host.appendChild(pill);
      return;
    }
    for (const e of hw) {
      const pill = document.createElement('span');
      pill.className = 'hw-pill';
      pill.textContent = e.name;
      host.appendChild(pill);
    }
  }

  function openExportDialog() {
    if (state.clips.length === 0) {
      toast('Add at least one clip to the timeline before exporting', true);
      return;
    }
    if (state.isPlaying) togglePlay();

    syncWelcomeToModal();
    $('export-config-view').hidden = false;
    $('export-progress-view').hidden = true;
    $('export-done-view').hidden = true;

    updateOutputPathExtension();
    $('export-output-path').value = state.exportCfg.outputPath;
    exportDialog.showModal();
    requestEstimate();
  }

  function updateOutputPathExtension() {
    const ext = '.' + state.exportCfg.container;
    const baseDir = state.exportCfg.outputDir || (state.health && state.health.defaultExportDir) || '';
    let p = state.exportCfg.outputPath || (baseDir ? baseDir + '\\PishDada_Export' + ext : 'PishDada_Export' + ext);
    p = p.replace(/\.(mp4|mkv|webm)$/i, '') + ext;
    state.exportCfg.outputPath = p;
    $('export-output-path').value = p;
  }

  function buildExportPayload(outputPath) {
    const useInOut = state.exportCfg.rangeMode === 'inout' &&
      state.rangeIn !== null && state.rangeOut !== null && state.rangeOut > state.rangeIn + 0.05;
    return {
      clips: state.clips,
      hiddenTracks: Array.from(state.hiddenTracks),
      mutedTracks: Array.from(getEffectiveMutedTracks()),
      outputPath,
      socialProfile: state.exportCfg.socialProfile || 'custom',
      scaleMode: state.exportCfg.scaleMode || 'fit',
      rangeIn: useInOut ? state.rangeIn : 0,
      rangeOut: useInOut ? state.rangeOut : 0,
      codec: state.exportCfg.codec,
      preset: state.exportCfg.preset,
      customCrf: state.exportCfg.customCrf,
      resolution: state.exportCfg.resolution,
      fps: state.exportCfg.fps,
      container: state.exportCfg.container,
      useHardware: state.exportCfg.useHardware
    };
  }

  function requestEstimate() {
    clearTimeout(estimateTimer);
    estimateTimer = setTimeout(async () => {
      try {
        const r = await fetch('/api/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildExportPayload($('export-output-path').value))
        });
        const est = await r.json();
        $('est-source-size').textContent = fmtBytes(est.sourceSizeBytes);
        $('est-output-size').textContent = fmtBytes(est.estimatedSizeBytes);

        const sav = est.savingsPercent || 0;
        $('est-savings-pill').textContent = sav > 0 ? `↓ ${sav}% smaller` : 'Bit-exact copy';
        const ratio = est.sourceSizeBytes > 0 ? clamp((est.estimatedSizeBytes / est.sourceSizeBytes) * 100, 5, 100) : 50;
        $('est-out-bar').style.width = ratio + '%';

        $('est-quality').textContent = `${est.qualityLabel} (${est.ssimEstimate})`;
        $('est-target-res').textContent = est.targetWidth > 0
          ? `${est.targetWidth}×${est.targetHeight} · ${est.totalDuration.toFixed(1)}s`
          : `Audio · ${est.totalDuration.toFixed(1)}s`;
        $('est-encoder').textContent = est.selectedEncoder + (est.selectedIsHardware ? ' (HW)' : '');
        $('est-copy-status').textContent = est.streamCopyEligible ? 'Eligible (Instant)' : est.streamCopyReason;

        const copyCard = document.querySelector('#codec-cards [data-codec="copy"]');
        if (copyCard) {
          copyCard.classList.toggle('ineligible', !est.streamCopyEligible);
          copyCard.title = est.streamCopyEligible ? 'Bit-exact copy with zero re-encoding' : est.streamCopyReason;
        }
      } catch {}
    }, 120);
  }

  async function startExport() {
    const outPath = $('export-output-path').value.trim();
    state.exportCfg.outputPath = outPath;

    $('export-config-view').hidden = true;
    $('export-progress-view').hidden = false;
    $('export-done-view').hidden = true;
    $('exp-progress-bar').value = 0;
    $('exp-prog-pct').textContent = '0%';
    $('exp-fallback-notice').hidden = true;

    try {
      const r = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildExportPayload(outPath))
      });
      const res = await r.json();
      if (!r.ok) throw new Error(res.error || 'Failed to start export');
      state.activeExportJobId = res.jobId;
      state.lastCompletedPath = res.outputPath;
      pollExportStatus();
    } catch (e) {
      toast('Export error: ' + e.message, true);
      $('export-config-view').hidden = false;
      $('export-progress-view').hidden = true;
    }
  }

  function pollExportStatus() {
    clearTimeout(exportPollTimer);
    if (!state.activeExportJobId) return;

    exportPollTimer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/export/${state.activeExportJobId}`);
        const st = await r.json();
        $('exp-progress-bar').value = st.progress || 0;
        $('exp-prog-pct').textContent = `${(st.progress || 0).toFixed(1)}%`;
        $('exp-prog-speed').textContent = st.speed || '0x';
        $('exp-prog-eta').textContent = st.etaSeconds > 0 ? `${st.etaSeconds.toFixed(0)}s` : '—';
        $('exp-prog-enc').textContent = st.encoderUsed || '—';

        if (st.fallbackNotice) {
          $('exp-fallback-notice').hidden = false;
          $('exp-fallback-notice').textContent = st.fallbackNotice;
        }

        if (st.state === 'running') {
          pollExportStatus();
          return;
        }
        if (st.state === 'done') {
          state.lastCompletedPath = st.outputPath;
          $('export-progress-view').hidden = true;
          $('export-done-view').hidden = false;
          $('exp-done-savings').textContent = st.savingsPercent > 0
            ? `Saved ${st.savingsPercent}% file size!`
            : 'Exported cleanly!';
          $('exp-done-path').textContent = st.outputPath;
          $('exp-done-src').textContent = fmtBytes(st.sourceSizeBytes);
          $('exp-done-out').textContent = fmtBytes(st.outputSizeBytes);
          $('exp-done-time').textContent = `${st.elapsedSeconds.toFixed(1)}s`;
          $('exp-done-enc').textContent = st.encoderUsed || '—';
          toast('Export complete!');
          return;
        }
        if (st.state === 'cancelled') {
          $('export-progress-view').hidden = true;
          $('export-config-view').hidden = false;
          toast('Export cancelled');
          return;
        }
        throw new Error(st.error || 'Export failed');
      } catch (e) {
        toast(e.message, true);
        $('export-progress-view').hidden = true;
        $('export-config-view').hidden = false;
      }
    }, 300);
  }

  // ---------- Event Wiring ----------
  function wireEvents() {
    // Top Header Mode Switcher (Video Editor <-> Batch Compressor)
    $('app-mode-switch').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      setAppMode(btn.dataset.mode);
    });

    // Batch Compressor Drag & Drop and Controls
    $('btn-batch-browse').addEventListener('click', (e) => { e.stopPropagation(); triggerImport(); });
    $('batch-drop-zone').addEventListener('click', triggerImport);
    $('batch-compact-drop').addEventListener('click', triggerImport);
    $('btn-batch-add-more').addEventListener('click', (e) => { e.stopPropagation(); triggerImport(); });

    for (const dropEl of [$('batch-drop-zone'), $('batch-compact-drop'), $('batch-queue-stage')]) {
      dropEl.addEventListener('dragover', (e) => { e.preventDefault(); dropEl.classList.add('drag-over'); });
      dropEl.addEventListener('dragleave', () => dropEl.classList.remove('drag-over'));
      dropEl.addEventListener('drop', (e) => {
        e.preventDefault();
        dropEl.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) uploadBrowserFiles(Array.from(e.dataTransfer.files));
      });
    }

    $('batch-preset-pills').addEventListener('click', (e) => {
      const pill = e.target.closest('[data-batch-preset]');
      if (!pill || state.activeBatchId) return;
      state.batchCfg.preset = pill.dataset.batchPreset;
      renderBatchCompressor();
    });
    $('batch-audio-fmt').addEventListener('change', (e) => {
      state.batchCfg.audioFormat = e.target.value;
      renderBatchCompressor();
    });
    $('batch-video-fmt').addEventListener('change', (e) => {
      state.batchCfg.videoFormat = e.target.value;
      renderBatchCompressor();
    });
    $('btn-batch-folder').addEventListener('click', async () => {
      try {
        const r = await fetch('/api/dialog/choose-folder', { method: 'POST' });
        const res = await r.json();
        if (res.path) {
          state.batchCfg.outputDir = res.path;
          renderBatchCompressor();
        }
      } catch {}
    });
    $('btn-batch-folder-reset').addEventListener('click', () => {
      state.batchCfg.outputDir = '';
      renderBatchCompressor();
    });
    $('btn-batch-clear-done').addEventListener('click', () => {
      state.batchJobs = state.batchJobs.filter(j => j.state !== 'done');
      renderBatchCompressor();
      syncWorkspaceMode();
    });
    $('btn-batch-clear-all').addEventListener('click', () => {
      if (state.activeBatchId) return;
      state.batchJobs = [];
      renderBatchCompressor();
      syncWorkspaceMode();
      toast('Cleared batch compression queue');
    });
    $('btn-batch-compress').addEventListener('click', startOrCancelBatch);

    $('btn-import').addEventListener('click', triggerImport);
    $('btn-welcome-browse').addEventListener('click', (e) => { e.stopPropagation(); triggerImport(); });
    $('welcome-drop-zone').addEventListener('click', triggerImport);
    $('media-drop-zone').addEventListener('click', triggerImport);
    $('btn-add-folder').addEventListener('click', triggerImportFolder);

    $('file-input-fallback').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length > 0) uploadBrowserFiles(files);
    });

    $('folder-input-fallback').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []).filter(f => /\.(mp4|mkv|mov|avi|webm|m4v|ts|wmv|png|jpg|jpeg|webp|bmp|gif|mp3|wav|flac|aac|m4a|ogg|opus)$/i.test(f.name));
      e.target.value = '';
      if (files.length > 0) uploadBrowserFiles(files);
    });

    // Drag & Drop onto Welcome Cat Stage
    const welcomeDrop = $('welcome-drop-zone');
    welcomeDrop.addEventListener('dragover', (e) => { e.preventDefault(); welcomeDrop.classList.add('drag-over'); });
    welcomeDrop.addEventListener('dragleave', () => welcomeDrop.classList.remove('drag-over'));
    welcomeDrop.addEventListener('drop', (e) => {
      e.preventDefault();
      welcomeDrop.classList.remove('drag-over');
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) uploadBrowserFiles(Array.from(e.dataTransfer.files));
    });

    // Drag & Drop onto Media Bin
    const bin = $('media-bin');
    bin.addEventListener('dragover', (e) => { e.preventDefault(); bin.classList.add('drag-over'); });
    bin.addEventListener('dragleave', () => bin.classList.remove('drag-over'));
    bin.addEventListener('drop', (e) => {
      e.preventDefault();
      bin.classList.remove('drag-over');
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) uploadBrowserFiles(Array.from(e.dataTransfer.files));
    });

    // Drop Media onto ANY Compatible Multi-Layer Track with Translucent Ghost!
    const tlScroll = $('timeline-scroll');
    let binDropTime = 0;
    let binDropTrack = 'v1';
    tlScroll.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!state.draggingMediaId) return;
      const m = state.media.get(state.draggingMediaId);
      if (!m) return;
      const info = detectCompatibleTargetTrack(e.clientY, !m.hasVideo, m.hasVideo ? 'v1' : 'a1');
      binDropTrack = info.track;
      const lane = info.laneEl || $('track-' + (m.hasVideo ? 'v1' : 'a1'));
      if (!lane) return;

      clearLaneHighlights();
      lane.classList.add('drop-target-hover');
      const rect = $('timeline-canvas').getBoundingClientRect();
      const rawTime = Math.max(0, (e.clientX - rect.left) / state.zoomPxPerSec);
      binDropTime = snapMovePosition(rawTime, m.duration, null);
      const leftPx = binDropTime * state.zoomPxPerSec;
      const widthPx = m.duration * state.zoomPxPerSec;

      if (!binGhostEl) {
        binGhostEl = createGhostElement(binDropTrack, !!m.isImage, m.name, m.duration.toFixed(1) + 's', leftPx, widthPx);
        lane.appendChild(binGhostEl);
      } else {
        if (binGhostEl.parentElement !== lane) lane.appendChild(binGhostEl);
        binGhostEl.style.left = leftPx + 'px';
      }
      ensureCanvasFits(binDropTime + m.duration);
      showDragTooltip(leftPx + widthPx / 2, `Drop ${binDropTrack.toUpperCase()} → ${fmtShortTime(binDropTime)}`);
    });
    tlScroll.addEventListener('dragleave', (e) => {
      if (!tlScroll.contains(e.relatedTarget)) clearBinDragGhost();
    });
    tlScroll.addEventListener('drop', (e) => {
      e.preventDefault();
      const mediaId = e.dataTransfer.getData('text/media-id') || state.draggingMediaId;
      const dropAt = binDropTime;
      const dropTr = binDropTrack;
      clearBinDragGhost();
      state.draggingMediaId = null;
      if (mediaId) {
        const m = state.media.get(mediaId);
        if (m) {
          pushHistory();
          if (isVideoTrack(dropTr)) state.videoTrackCount = Math.max(state.videoTrackCount, trackNum(dropTr));
          if (isAudioTrack(dropTr)) state.audioTrackCount = Math.max(state.audioTrackCount, trackNum(dropTr));
          const clip = createDefaultClip(m, dropTr, dropAt);
          state.clips.push(clip);
          state.selectedClipId = clip.id;
          resolveTrackPlacement(clip);
          renderAll();
          syncPreviewToPlayhead(true);
        }
      } else if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        uploadBrowserFiles(Array.from(e.dataTransfer.files));
      }
    });

    // Scroll redraws ruler + Move/Zoom Bar + keeps track headers vertically aligned!
    tlScroll.addEventListener('scroll', () => {
      $('track-headers-list').scrollTop = tlScroll.scrollTop;
      drawTimeRuler();
      syncMoveZoomBar();
    }, { passive: true });
    window.addEventListener('resize', () => {
      drawTimeRuler();
      syncMoveZoomBar();
    });

    // Hand (H) Pan & Zoom (Z) Click directly on Timeline Scroll
    tlScroll.addEventListener('pointerdown', (e) => {
      if (state.tool === 'hand') {
        e.preventDefault();
        const startX = e.clientX;
        const origScroll = tlScroll.scrollLeft;
        const onMove = (ev) => {
          tlScroll.scrollLeft = Math.max(0, origScroll - (ev.clientX - startX));
          drawTimeRuler();
          syncMoveZoomBar();
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return;
      }
      if (state.tool === 'zoom') {
        e.preventDefault();
        const factor = e.altKey ? 0.5 : 2.0;
        zoomAtClientX(state.zoomPxPerSec * factor, e.clientX);
      }
    });

    // Direct Mouse-Wheel Zoom-to-Cursor + Shift+Wheel Horizontal Pan
    tlScroll.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        tlScroll.scrollLeft = Math.max(0, tlScroll.scrollLeft + delta);
        drawTimeRuler();
        syncMoveZoomBar();
        return;
      }
      const factor = e.deltaY < 0 ? 1.32 : 1 / 1.32;
      zoomAtClientX(state.zoomPxPerSec * factor, e.clientX);
    }, { passive: false });

    wireMoveZoomBar();
    wirePreviewMotionDrag();

    // Welcome Dock controls
    $('welcome-preset-pills').addEventListener('click', (e) => {
      const pill = e.target.closest('[data-preset]');
      if (!pill) return;
      state.exportCfg.preset = pill.dataset.preset;
      syncWelcomeToModal();
    });
    $('welcome-codec').addEventListener('change', (e) => { state.exportCfg.codec = e.target.value; syncWelcomeToModal(); });
    $('welcome-res').addEventListener('change', (e) => { state.exportCfg.resolution = e.target.value; syncWelcomeToModal(); });
    $('btn-welcome-folder').addEventListener('click', async () => {
      const r = await fetch('/api/dialog/choose-folder', { method: 'POST' });
      const res = await r.json();
      if (res.path) {
        state.exportCfg.outputDir = res.path;
        state.exportCfg.outputPath = res.path + '\\PishDada_Export.' + state.exportCfg.container;
        $('welcome-save-dir').value = res.path;
      }
    });
    $('btn-welcome-clear').addEventListener('click', clearProject);
    $('btn-welcome-export').addEventListener('click', openExportDialog);
    $('btn-clear-project').addEventListener('click', clearProject);

    // Ruler scrubbing
    const ruler = $('time-ruler');
    ruler.addEventListener('pointerdown', (e) => {
      const rect = $('timeline-canvas').getBoundingClientRect();
      scrubTo((e.clientX - rect.left) / state.zoomPxPerSec);
      const onMove = (ev) => scrubTo((ev.clientX - rect.left) / state.zoomPxPerSec);
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // Razor hover guide
    $('timeline-canvas').addEventListener('pointermove', (e) => {
      if (state.tool !== 'razor') {
        $('razor-guide').hidden = true;
        return;
      }
      const rect = $('timeline-canvas').getBoundingClientRect();
      $('razor-guide').hidden = false;
      $('razor-guide').style.left = (e.clientX - rect.left) + 'px';
    });
    $('timeline-canvas').addEventListener('pointerleave', () => { $('razor-guide').hidden = true; });

    // Transport & Precision Stepping (Audio Sample 20.8us / 1ms / 10ms / 1f)
    $('btn-play-pause').addEventListener('click', togglePlay);
    $('btn-jump-start').addEventListener('click', () => scrubTo(0));
    $('btn-jump-end').addEventListener('click', () => scrubTo(getTotalDuration()));
    $('btn-step-back-1').addEventListener('click', () => scrubTo(Number((state.playhead - state.stepUnitSec).toFixed(6))));
    $('btn-step-fwd-1').addEventListener('click', () => scrubTo(Number((state.playhead + state.stepUnitSec).toFixed(6))));
    $('btn-step-back-10').addEventListener('click', () => scrubTo(Number((state.playhead - state.stepUnitSec * 10).toFixed(6))));
    $('btn-step-fwd-10').addEventListener('click', () => scrubTo(Number((state.playhead + state.stepUnitSec * 10).toFixed(6))));
    $('step-unit-select').addEventListener('change', (e) => {
      state.stepUnitSec = parseFloat(e.target.value) || 0.001;
      updateStepButtonsLabel();
      toast(isAudioTimeUnits() ? 'Audio Time Units active (1 sample = 20.8µs @ 48kHz)' : `Step unit: ${e.target.selectedOptions[0].textContent}`);
    });
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);

    // Premiere Pro Left Tool Dock
    $('premiere-tool-dock').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tool]');
      if (!btn) return;
      const t = btn.dataset.tool;
      if (t === 'crop') {
        state.showCropOverlay = !state.showCropOverlay;
        renderCropOverlay();
        syncPreviewToPlayhead(false);
        btn.classList.toggle('active', state.showCropOverlay);
        return;
      }
      setTool(t);
    });

    // Project Assets Search, Type Filter & Grid/List View
    $('media-search').addEventListener('input', (e) => {
      state.mediaSearch = e.target.value;
      renderMediaBin();
    });
    $('media-filter-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mfilter]');
      if (!btn) return;
      state.mediaFilter = btn.dataset.mfilter;
      $('media-filter-pills').querySelectorAll('.m-pill').forEach(p => p.classList.toggle('active', p === btn));
      renderMediaBin();
    });
    $('btn-media-view').addEventListener('click', () => {
      state.mediaView = state.mediaView === 'list' ? 'grid' : 'list';
      $('btn-media-view').textContent = state.mediaView === 'list' ? 'Grid' : 'List';
      renderMediaBin();
    });

    // Premiere Right-Click Clip Context Menu
    window.addEventListener('pointerdown', (e) => {
      const menu = $('clip-context-menu');
      if (menu && !menu.hidden && !menu.contains(e.target)) closeClipContextMenu();
    });
    $('clip-context-menu').addEventListener('click', (e) => {
      const sw = e.target.closest('[data-label]');
      if (sw) {
        const c = state.clips.find(x => x.id === contextMenuClipId);
        if (c) { pushHistory(); c.labelColor = sw.dataset.label; renderTimeline(); }
        closeClipContextMenu();
        return;
      }
      const item = e.target.closest('[data-ctx]');
      if (!item) return;
      const act = item.dataset.ctx;
      const c = state.clips.find(x => x.id === contextMenuClipId);
      closeClipContextMenu();
      if (!c && act !== 'paste') return;
      if (act === 'split') splitAtPlayhead();
      else if (act === 'trim-left') rippleTrimStartToPlayhead();
      else if (act === 'trim-right') rippleTrimEndToPlayhead();
      else if (act === 'duplicate') {
        pushHistory();
        const dup = duplicateClipObj(c, c.timelineStart + clipDuration(c), c.track);
        state.clips.push(dup);
        state.selectedClipId = dup.id;
        resolveTrackPlacement(dup);
        renderAll();
        toast('Duplicated clip');
      }
      else if (act === 'copy') copySelectedClip();
      else if (act === 'paste') pasteClipAtPlayhead();
      else if (act === 'toggle-enable') toggleDisableSelectedClip();
      else if (act === 'dissolve') applyCrossDissolveToSelected();
      else if (act === 'detach') detachAudioFromSelected();
      else if (act === 'ripple-delete') rippleDeleteSelectedClip();
      else if (act === 'delete') deleteSelectedClipOrGap();
    });

    // Timeline Toolbar Buttons
    $('btn-ripple-trim-start').addEventListener('click', rippleTrimStartToPlayhead);
    $('btn-ripple-trim-end').addEventListener('click', rippleTrimEndToPlayhead);
    $('btn-split-playhead').addEventListener('click', splitAtPlayhead);
    $('btn-delete-clip').addEventListener('click', deleteSelectedClipOrGap);
    $('btn-close-gap').addEventListener('click', () => closeSelectedOrTrackGap(false));
    $('btn-apply-dissolve').addEventListener('click', applyCrossDissolveToSelected);
    $('btn-mark-in').addEventListener('click', () => setRangeIn(state.playhead));
    $('btn-mark-out').addEventListener('click', () => setRangeOut(state.playhead));
    $('btn-clear-io').addEventListener('click', clearRangeInOut);
    $('btn-add-marker').addEventListener('click', addSequenceMarkerAtPlayhead);
    $('btn-toggle-thumbs').addEventListener('click', () => {
      state.showThumbs = !state.showThumbs;
      $('btn-toggle-thumbs').classList.toggle('active', state.showThumbs);
      $('btn-toggle-thumbs').classList.toggle('btn-toggle', state.showThumbs);
      $('btn-toggle-thumbs').classList.toggle('btn-glass', !state.showThumbs);
      renderTimeline();
    });
    $('btn-track-h-dec').addEventListener('click', () => {
      state.trackRowHeight = clamp(state.trackRowHeight - 6, 32, 68);
      renderTimeline();
    });
    $('btn-track-h-inc').addEventListener('click', () => {
      state.trackRowHeight = clamp(state.trackRowHeight + 6, 32, 68);
      renderTimeline();
    });
    $('btn-nudge-left').addEventListener('click', () => nudgeSelectedClip(-state.stepUnitSec));
    $('btn-nudge-right').addEventListener('click', () => nudgeSelectedClip(state.stepUnitSec));

    $('btn-add-v-track').addEventListener('click', () => {
      if (state.videoTrackCount >= 8) { toast('Maximum 8 video layers reached'); return; }
      pushHistory();
      state.videoTrackCount++;
      renderTimeline();
      toast(`Added video overlay layer V${state.videoTrackCount}`);
    });
    $('btn-add-a-track').addEventListener('click', () => {
      if (state.audioTrackCount >= 8) { toast('Maximum 8 audio layers reached'); return; }
      pushHistory();
      state.audioTrackCount++;
      renderTimeline();
      toast(`Added simultaneous audio layer A${state.audioTrackCount}`);
    });

    $('btn-snap-toggle').addEventListener('click', () => {
      state.snap = !state.snap;
      $('btn-snap-toggle').classList.toggle('active', state.snap);
      $('btn-snap-toggle').textContent = `Snap: ${state.snap ? 'ON' : 'OFF'}`;
    });
    $('btn-ripple-toggle').addEventListener('click', () => {
      state.ripple = !state.ripple;
      $('btn-ripple-toggle').classList.toggle('btn-toggle', state.ripple);
      $('btn-ripple-toggle').classList.toggle('active', state.ripple);
      $('btn-ripple-toggle').classList.toggle('btn-glass', !state.ripple);
      $('btn-ripple-toggle').textContent = `Ripple: ${state.ripple ? 'ON' : 'OFF'}`;
      if (state.ripple) {
        for (const tr of getOrderedTracks()) packTrackRipple(tr);
        renderTimeline();
      }
    });

    $('btn-zoom-in').addEventListener('click', () => zoomAtClientX(state.zoomPxPerSec * 1.45, null));
    $('btn-zoom-out').addEventListener('click', () => zoomAtClientX(state.zoomPxPerSec / 1.45, null));
    $('btn-zoom-ms').addEventListener('click', () => {
      state.zoomPxPerSec = 10000;
      renderTimeline();
      const scroll = $('timeline-scroll');
      scroll.scrollLeft = Math.max(0, state.playhead * state.zoomPxPerSec - scroll.clientWidth * 0.4);
      drawTimeRuler();
      syncMoveZoomBar();
      toast('Zoomed to 1ms precision view');
    });
    $('btn-zoom-fit').addEventListener('click', () => {
      const dur = Math.max(4, getTotalDuration());
      const w = Math.max(300, $('timeline-scroll').clientWidth - 40);
      state.zoomPxPerSec = clamp(w / dur, MIN_ZOOM, 140);
      renderTimeline();
      $('timeline-scroll').scrollLeft = 0;
      drawTimeRuler();
      syncMoveZoomBar();
    });

    // Inspector: Trim & Speed
    $('insp-in').addEventListener('change', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.trimStart = Number(clamp(parseFloat(e.target.value) || 0, 0, c.trimEnd - 0.01).toFixed(6));
      resolveTrackPlacement(c);
      renderAll();
      syncPreviewToPlayhead(true);
    });
    $('insp-out').addEventListener('change', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const m = state.media.get(c.mediaId);
      const maxOut = (m && m.isImage) ? c.trimStart + 3600 : (m ? m.duration + 600 : 9999);
      pushHistory();
      c.trimEnd = Number(clamp(parseFloat(e.target.value) || c.trimEnd, c.trimStart + 0.01, maxOut).toFixed(6));
      resolveTrackPlacement(c);
      renderAll();
      syncPreviewToPlayhead(true);
    });
    $('insp-dur').addEventListener('change', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const m = state.media.get(c.mediaId);
      const spd = (c.speed && c.speed > 0.05) ? c.speed : 1.0;
      const maxDur = (m && m.isImage) ? 3600 : (m ? ((m.duration - c.trimStart) + 600) / spd : 3600);
      const newDur = clamp(parseFloat(e.target.value) || clipDuration(c), 0.01, maxDur);
      pushHistory();
      c.trimEnd = Number((c.trimStart + newDur * spd).toFixed(6));
      resolveTrackPlacement(c);
      renderAll();
      syncPreviewToPlayhead(true);
    });
    $('insp-speed').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      c.speed = Number((parseFloat(e.target.value) / 100).toFixed(2));
      $('insp-speed-val').textContent = `${c.speed.toFixed(2)}x`;
      syncSliderVisual(e.target);
      renderTimeline();
      renderInspector();
      syncPreviewToPlayhead(false);
    });
    $('btn-speed-reset').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.speed = 1.0;
      resolveTrackPlacement(c);
      renderAll();
      syncPreviewToPlayhead(false);
    });

    // Inspector: Motion / Transform + Keyframes
    $('btn-motion-reset').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.posX = 0; c.posY = 0; c.scale = 100; c.rotation = 0; c.opacity = 100; c.keyframes = [];
      renderAll();
      syncPreviewToPlayhead(false);
      toast('Reset Motion & Transform');
    });
    $('btn-kf-toggle').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c || !isVideoTrack(c.track)) return;
      pushHistory();
      upsertKeyframeAtPlayhead(c);
      renderAll();
      syncPreviewToPlayhead(false);
      toast(`Set Transform Keyframe (${c.keyframes.length} total)`);
    });
    $('btn-kf-prev').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c || !c.keyframes || c.keyframes.length === 0) return;
      const localT = state.playhead - c.timelineStart;
      const sorted = [...c.keyframes].sort((a, b) => a.time - b.time);
      for (let i = sorted.length - 1; i >= 0; i--) {
        if (sorted[i].time < localT - 0.02) { scrubTo(c.timelineStart + sorted[i].time); return; }
      }
      scrubTo(c.timelineStart + sorted[0].time);
    });
    $('btn-kf-next').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c || !c.keyframes || c.keyframes.length === 0) return;
      const localT = state.playhead - c.timelineStart;
      const sorted = [...c.keyframes].sort((a, b) => a.time - b.time);
      const next = sorted.find(k => k.time > localT + 0.02);
      if (next) scrubTo(c.timelineStart + next.time);
      else scrubTo(c.timelineStart + sorted[sorted.length - 1].time);
    });
    $('btn-kf-del').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c || !c.keyframes || c.keyframes.length === 0) return;
      const localT = clamp(state.playhead - c.timelineStart, 0, clipDuration(c));
      const near = getKeyframeNear(c, localT, 0.08);
      if (!near) { toast('Move playhead onto a ◆ keyframe to delete it', true); return; }
      pushHistory();
      c.keyframes = c.keyframes.filter(k => k !== near);
      renderAll();
      syncPreviewToPlayhead(false);
      toast('Deleted keyframe');
    });
    $('btn-kf-ease').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      const curEase = (c.keyframes[0] && c.keyframes[0].easing) || 'ease';
      const nextEase = curEase === 'ease' ? 'linear' : 'ease';
      for (const k of c.keyframes) k.easing = nextEase;
      renderInspector();
      syncPreviewToPlayhead(false);
      toast(`Keyframe easing: ${nextEase === 'ease' ? 'Ease In-Out' : 'Linear'}`);
    });

    $('insp-pos-x').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      applyTransformFieldChange(c, { posX: parseFloat(e.target.value) || 0 });
      syncPreviewToPlayhead(false);
    });
    $('insp-pos-x').addEventListener('change', () => renderTimeline());
    $('insp-pos-y').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      applyTransformFieldChange(c, { posY: parseFloat(e.target.value) || 0 });
      syncPreviewToPlayhead(false);
    });
    $('insp-pos-y').addEventListener('change', () => renderTimeline());

    $('insp-scale').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const v = parseFloat(e.target.value) || 100;
      applyTransformFieldChange(c, { scale: v });
      $('insp-scale-val').textContent = `${Math.round(v)}%`;
      syncSliderVisual(e.target);
      syncPreviewToPlayhead(false);
    });
    $('insp-scale').addEventListener('change', () => renderTimeline());

    $('insp-rot').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const v = parseFloat(e.target.value) || 0;
      applyTransformFieldChange(c, { rotation: v });
      $('insp-rot-val').textContent = `${Math.round(v)}°`;
      syncSliderVisual(e.target);
      syncPreviewToPlayhead(false);
    });
    $('insp-rot').addEventListener('change', () => renderTimeline());

    $('insp-opacity').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const v = parseFloat(e.target.value);
      applyTransformFieldChange(c, { opacity: Number.isFinite(v) ? v : 100 });
      $('insp-opacity-val').textContent = `${Math.round(v)}%`;
      syncSliderVisual(e.target);
      syncPreviewToPlayhead(false);
    });
    $('insp-opacity').addEventListener('change', () => renderTimeline());

    // Inspector: Audio dB Volume
    $('insp-vol-db').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      const db = parseFloat(e.target.value);
      c.volumeDb = Number.isFinite(db) ? db : 0;
      c.hasVolumeDb = true;
      c.volume = Number(dbToGain(c.volumeDb).toFixed(4));
      c.muted = false;
      $('insp-vol-val').textContent = fmtDb(c.volumeDb, false);
      syncSliderVisual(e.target);
      syncPreviewToPlayhead(false);
    });
    $('insp-vol-db').addEventListener('change', () => renderTimeline());

    $('btn-vol-reset').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.volumeDb = 0.0;
      c.hasVolumeDb = true;
      c.volume = 1.0;
      c.muted = false;
      renderAll();
      syncPreviewToPlayhead(false);
    });
    $('btn-insp-mute').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.muted = !c.muted;
      renderAll();
      syncPreviewToPlayhead(false);
    });
    $('btn-detach-audio').addEventListener('click', detachAudioFromSelected);

    // Inspector: Transitions & Fades
    $('insp-trans-type').addEventListener('change', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.transitionIn = e.target.value;
      renderAll();
      syncPreviewToPlayhead(false);
    });
    $('insp-trans-dur').addEventListener('change', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.transitionDur = Number(clamp(parseFloat(e.target.value) || 0.5, 0.1, 3.0).toFixed(2));
      renderAll();
      syncPreviewToPlayhead(false);
    });

    $('insp-fadein').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      c.fadeIn = Number(parseFloat(e.target.value).toFixed(1));
      $('insp-fadein-val').textContent = c.fadeIn.toFixed(1) + 's';
      syncSliderVisual(e.target);
      renderTimeline();
    });
    $('insp-fadeout').addEventListener('input', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      c.fadeOut = Number(parseFloat(e.target.value).toFixed(1));
      $('insp-fadeout-val').textContent = c.fadeOut.toFixed(1) + 's';
      syncSliderVisual(e.target);
      renderTimeline();
    });

    // Crop controls
    $('btn-toggle-crop-overlay').addEventListener('click', () => {
      state.showCropOverlay = !state.showCropOverlay;
      renderCropOverlay();
      syncPreviewToPlayhead(false);
    });
    $('btn-crop-reset').addEventListener('click', () => {
      const c = getSelectedClip();
      if (!c) return;
      pushHistory();
      c.cropX = 0; c.cropY = 0; c.cropW = 1; c.cropH = 1;
      renderAll();
      syncPreviewToPlayhead(false);
    });

    $('crop-aspect-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-aspect]');
      const c = getSelectedClip();
      if (!btn || !c) return;
      const m = state.media.get(c.mediaId);
      if (!m || !m.width || !m.height) return;

      pushHistory();
      $('crop-aspect-pills').querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');

      const aspect = btn.dataset.aspect;
      if (aspect === 'original') {
        c.cropX = 0; c.cropY = 0; c.cropW = 1; c.cropH = 1;
      } else {
        const [aw, ah] = aspect.split(':').map(Number);
        const targetRatio = aw / ah;
        const srcRatio = m.width / m.height;
        if (targetRatio < srcRatio) {
          c.cropH = 1;
          c.cropW = Number((targetRatio / srcRatio).toFixed(4));
          c.cropX = Number(((1 - c.cropW) / 2).toFixed(4));
          c.cropY = 0;
        } else {
          c.cropW = 1;
          c.cropH = Number((srcRatio / targetRatio).toFixed(4));
          c.cropX = 0;
          c.cropY = Number(((1 - c.cropH) / 2).toFixed(4));
        }
      }
      state.showCropOverlay = true;
      renderAll();
      syncPreviewToPlayhead(false);
    });

    for (const key of ['x', 'y', 'w', 'h']) {
      $(`insp-crop-${key}`).addEventListener('change', () => {
        const c = getSelectedClip();
        if (!c) return;
        pushHistory();
        c.cropX = clamp((parseFloat($('insp-crop-x').value) || 0) / 100, 0, 0.9);
        c.cropY = clamp((parseFloat($('insp-crop-y').value) || 0) / 100, 0, 0.9);
        c.cropW = clamp((parseFloat($('insp-crop-w').value) || 100) / 100, 0.1, 1 - c.cropX);
        c.cropH = clamp((parseFloat($('insp-crop-h').value) || 100) / 100, 0.1, 1 - c.cropY);
        renderAll();
        syncPreviewToPlayhead(false);
      });
    }

    wireCropBoxDrag();

    // Export Modal events
    $('btn-open-export').addEventListener('click', openExportDialog);
    $('btn-export-close').addEventListener('click', () => exportDialog.close());
    $('btn-export-cancel-cfg').addEventListener('click', () => exportDialog.close());
    $('btn-export-done-close').addEventListener('click', () => exportDialog.close());
    $('btn-export-another').addEventListener('click', () => {
      $('export-done-view').hidden = true;
      $('export-config-view').hidden = false;
      requestEstimate();
    });

    $('social-profile-cards').addEventListener('click', (e) => {
      const card = e.target.closest('[data-social]');
      if (!card) return;
      applySocialProfile(card.dataset.social);
    });

    $('codec-cards').addEventListener('click', (e) => {
      const card = e.target.closest('[data-codec]');
      if (!card) return;
      state.exportCfg.socialProfile = 'custom';
      state.exportCfg.codec = card.dataset.codec;
      syncWelcomeToModal();
      requestEstimate();
    });

    $('export-preset-pills').addEventListener('click', (e) => {
      const pill = e.target.closest('[data-preset]');
      if (!pill) return;
      state.exportCfg.preset = pill.dataset.preset;
      syncWelcomeToModal();
      syncSliderVisual($('export-crf'));
      requestEstimate();
    });

    $('export-crf').addEventListener('input', (e) => {
      state.exportCfg.customCrf = parseInt(e.target.value, 10);
      $('export-crf-val').textContent = e.target.value;
      syncSliderVisual(e.target);
      requestEstimate();
    });

    $('export-res').addEventListener('change', (e) => {
      state.exportCfg.socialProfile = 'custom';
      state.exportCfg.resolution = e.target.value;
      syncWelcomeToModal();
      requestEstimate();
    });
    $('export-scale-mode').addEventListener('change', (e) => {
      state.exportCfg.scaleMode = e.target.value;
      requestEstimate();
    });
    $('export-range-mode').addEventListener('change', (e) => {
      state.exportCfg.rangeMode = e.target.value;
      syncWelcomeToModal();
      requestEstimate();
    });
    $('export-fps').addEventListener('change', (e) => { state.exportCfg.fps = e.target.value; requestEstimate(); });
    $('export-container').addEventListener('change', (e) => {
      state.exportCfg.container = e.target.value;
      updateOutputPathExtension();
      requestEstimate();
    });
    $('export-hw').addEventListener('change', (e) => { state.exportCfg.useHardware = e.target.checked; requestEstimate(); });

    $('btn-export-browse').addEventListener('click', async () => {
      const r = await fetch('/api/dialog/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggestedName: 'PishDada_Export.' + state.exportCfg.container,
          container: state.exportCfg.container
        })
      });
      const res = await r.json();
      if (res.path) {
        state.exportCfg.outputPath = res.path;
        $('export-output-path').value = res.path;
      }
    });

    $('btn-start-export').addEventListener('click', startExport);
    $('btn-cancel-export').addEventListener('click', async () => {
      if (state.activeExportJobId) await fetch(`/api/export/${state.activeExportJobId}/cancel`, { method: 'POST' });
    });
    $('btn-reveal-export').addEventListener('click', async () => {
      if (state.lastCompletedPath) {
        await fetch('/api/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: state.lastCompletedPath })
        });
      }
    });

    // Keyboard shortcuts (Premiere Pro 2020 mapped + Audio Time Units + Edit-Point Jump + Ctrl+D)
    window.addEventListener('keydown', (e) => {
      if (e.target.matches('input, select, textarea') && e.key !== 'Escape') return;
      if (exportDialog.open) return;
      if (state.mode === 'compressor') {
        if (e.ctrlKey && e.key.toLowerCase() === 'i') { e.preventDefault(); triggerImport(); }
        return;
      }

      const step = state.stepUnitSec * (e.shiftKey ? 10 : 1);
      const k = e.key.toLowerCase();

      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.altKey) nudgeSelectedClip(-step);
        else scrubTo(Number((state.playhead - step).toFixed(6)));
      }
      else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.altKey) nudgeSelectedClip(step);
        else scrubTo(Number((state.playhead + step).toFixed(6)));
      }
      else if (e.key === 'ArrowUp') { e.preventDefault(); jumpToAdjacentEdit(-1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); jumpToAdjacentEdit(1); }
      else if (e.key === 'Home') { e.preventDefault(); scrubTo(0); }
      else if (e.key === 'End') { e.preventDefault(); scrubTo(getTotalDuration()); }
      else if (k === 'j') { e.preventDefault(); scrubTo(Number((state.playhead - 0.1).toFixed(6))); }
      else if (k === 'l') { e.preventDefault(); scrubTo(Number((state.playhead + 0.1).toFixed(6))); }
      else if (k === 'q' && !e.ctrlKey) { e.preventDefault(); rippleTrimStartToPlayhead(); }
      else if (k === 'w' && !e.ctrlKey) { e.preventDefault(); rippleTrimEndToPlayhead(); }
      else if (k === 'i' && !e.ctrlKey) { e.preventDefault(); setRangeIn(state.playhead); }
      else if (k === 'o' && !e.ctrlKey) { e.preventDefault(); setRangeOut(state.playhead); }
      else if (k === 'x' && e.altKey) { e.preventDefault(); clearRangeInOut(); }
      else if (k === 'e' && e.shiftKey && !e.ctrlKey) { e.preventDefault(); toggleDisableSelectedClip(); }
      else if (k === 'm' && e.shiftKey) { e.preventDefault(); addSequenceMarkerAtPlayhead(); }
      else if (k === 'k' && e.ctrlKey) { e.preventDefault(); splitAtPlayhead(); }
      else if (k === 'c' && e.ctrlKey) { e.preventDefault(); copySelectedClip(); }
      else if (k === 'v' && e.ctrlKey) { e.preventDefault(); pasteClipAtPlayhead(); }
      else if (k === 'v') setTool('select');
      else if (k === 'a') setTool('track-select');
      else if (k === 'b') setTool('ripple');
      else if (k === 'n') setTool('roll');
      else if (k === 'r') setTool('rate-stretch');
      else if (k === 'c') setTool('razor');
      else if (k === 'y') setTool('slip');
      else if (k === 'h') setTool('hand');
      else if (k === 'z' && !e.ctrlKey) setTool('zoom');
      else if (k === 'k') {
        state.showCropOverlay = !state.showCropOverlay;
        renderCropOverlay();
        syncPreviewToPlayhead(false);
        const cropBtn = $('tool-crop');
        if (cropBtn) cropBtn.classList.toggle('active', state.showCropOverlay);
      }
      else if (k === 's' && !e.ctrlKey) splitAtPlayhead();
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (e.shiftKey) rippleDeleteSelectedClip();
        else deleteSelectedClipOrGap();
      }
      else if (k === 'm') {
        const c = getSelectedClip();
        if (c && !isTrackLocked(c.track)) { pushHistory(); c.muted = !c.muted; renderAll(); syncPreviewToPlayhead(false); }
      }
      else if (e.key === '=' || e.key === '+') zoomAtClientX(state.zoomPxPerSec * 1.45, null);
      else if (e.key === '-') zoomAtClientX(state.zoomPxPerSec / 1.45, null);
      else if (e.key === '\\') $('btn-zoom-fit').click();
      else if (e.ctrlKey && k === 'd') { e.preventDefault(); applyCrossDissolveToSelected(); }
      else if (e.ctrlKey && k === 'z') { e.preventDefault(); undo(); }
      else if (e.ctrlKey && k === 'y') { e.preventDefault(); redo(); }
      else if (e.ctrlKey && k === 'i') { e.preventDefault(); triggerImport(); }
      else if (e.ctrlKey && k === 'e') { e.preventDefault(); openExportDialog(); }
    });
  }

  const TOOL_LABELS = {
    'select': 'Selection (V)',
    'track-select': 'Track Select (A)',
    'ripple': 'Ripple Edit (B)',
    'roll': 'Rolling Edit (N)',
    'rate-stretch': 'Rate Stretch (R)',
    'razor': 'Razor (C)',
    'slip': 'Slip (Y)',
    'hand': 'Hand Pan (H)',
    'zoom': 'Zoom (Z)'
  };

  function applyLaneToolClasses() {
    document.querySelectorAll('.track-lane').forEach(lane => {
      lane.classList.toggle('razor-mode', state.tool === 'razor');
      lane.classList.toggle('hand-mode', state.tool === 'hand');
      lane.classList.toggle('zoom-mode', state.tool === 'zoom');
      lane.classList.toggle('slip-mode', state.tool === 'slip');
      lane.classList.toggle('rate-mode', state.tool === 'rate-stretch');
      lane.classList.toggle('track-select-mode', state.tool === 'track-select');
    });
  }

  function setTool(tool) {
    state.tool = tool;
    document.querySelectorAll('#premiere-tool-dock [data-tool]').forEach(btn => {
      if (btn.dataset.tool === 'crop') return;
      btn.classList.toggle('active', btn.dataset.tool === tool);
    });
    const lbl = $('active-tool-label');
    if (lbl) lbl.textContent = TOOL_LABELS[tool] || tool;
    applyLaneToolClasses();
  }

  function wireCropBoxDrag() {
    const box = $('crop-box');
    box.addEventListener('pointerdown', (e) => {
      const c = getSelectedClip();
      if (!c) return;
      e.stopPropagation();
      pushHistory();

      const handle = e.target.dataset.handle || 'move';
      const rect = $('crop-overlay').getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const orig = { x: c.cropX, y: c.cropY, w: c.cropW, h: c.cropH };

      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / rect.width;
        const dy = (ev.clientY - startY) / rect.height;

        if (handle === 'move') {
          c.cropX = Number(clamp(orig.x + dx, 0, 1 - orig.w).toFixed(4));
          c.cropY = Number(clamp(orig.y + dy, 0, 1 - orig.h).toFixed(4));
        } else {
          if (handle.includes('e')) c.cropW = Number(clamp(orig.w + dx, 0.1, 1 - orig.x).toFixed(4));
          if (handle.includes('s')) c.cropH = Number(clamp(orig.h + dy, 0.1, 1 - orig.y).toFixed(4));
          if (handle.includes('w')) {
            const nx = clamp(orig.x + dx, 0, orig.x + orig.w - 0.1);
            c.cropW = Number((orig.w + (orig.x - nx)).toFixed(4));
            c.cropX = Number(nx.toFixed(4));
          }
          if (handle.includes('n')) {
            const ny = clamp(orig.y + dy, 0, orig.y + orig.h - 0.1);
            c.cropH = Number((orig.h + (orig.y - ny)).toFixed(4));
            c.cropY = Number(ny.toFixed(4));
          }
        }
        renderCropOverlay();
        renderInspector();
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        renderTimeline();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  // Boot
  initGlassSheen();
  wireEvents();
  updateStepButtonsLabel();
  syncWelcomeToModal();
  loadHealth();
  renderAll();
})();
