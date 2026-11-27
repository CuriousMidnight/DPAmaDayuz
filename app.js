import {
  FORMAT_LABELS,
  normalizeSource,
  detectFormat,
  normalizeHost,
  sanitizeHeaders,
  clearKeysToDashMap,
  createClearKeyJwkBuffer,
  rewriteMpdForClearKey,
  extractMpdDefaultKids,
  sanitizeProtectionConfig,
  readSource,
  parseShareableInput,
  resolveAliasSlug,
} from './player-utils.js?v=4';
import { qualityChoices, screenshotFilename, initFrameCapture, captureFrame } from './player-tools.js?v=4';
import { initPlayerControls } from './player-controls.js?v=4';
import { LiveMP4Player } from './live-mp4.js?v=4';
import {
  getEffectiveHeaders,
  getStoredProtectionConfig,
  getProtectionErrorText,
  isLikelyProtectionError,
} from './player-config.js?v=4';

const $ = (id) => document.getElementById(id);
const video = $('video');
const controls = initPlayerControls($('player'), video);
initFrameCapture(video);

let engine = null;
let hlsEngine = null;
let dashEngine = null;
let dashModulePromise = null;
let mpegtsPromise = null;
let hlsPromise = null;
let dashManualLevel = -1;
let source = null;
let generation = 0;
let readinessTimer = null;
let dashDecryptionWatchdog = null;
let failed = false;
let capturePending = false;
let captureBlocked = false;
let isMediaEncrypted = false;
let qualityMode = 'loading';
let customSessionProtection = null;
let customSessionHeaders = null;

let channels = [];
let activeChannelIndex = -1;

let screenshotFeedbackTimer = null;
let screenshotFadeTimer = null;

function showScreenshotFeedback(text, state = 'success') {
  clearTimeout(screenshotFeedbackTimer);
  clearTimeout(screenshotFadeTimer);
  const fb = $('screenshot-feedback');
  if (!fb) return;
  fb.textContent = text;
  fb.dataset.state = state;
  fb.classList.remove('is-fading');
  fb.hidden = false;

  screenshotFeedbackTimer = setTimeout(() => {
    fb.classList.add('is-fading');
    screenshotFadeTimer = setTimeout(() => {
      fb.hidden = true;
      fb.classList.remove('is-fading');
    }, 300);
  }, 300);
}

function loadScriptSequential(urls, globalKey) {
  if (window[globalKey]) return Promise.resolve(window[globalKey]);
  return new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      if (window[globalKey]) {
        resolve(window[globalKey]);
        return;
      }
      if (idx >= urls.length) {
        reject(new Error(`Could not load ${globalKey} library.`));
        return;
      }
      const script = document.createElement('script');
      script.src = urls[idx++];
      script.async = true;
      script.onload = () => {
        if (window[globalKey]) resolve(window[globalKey]);
        else tryNext();
      };
      script.onerror = tryNext;
      document.head.appendChild(script);
    };
    tryNext();
  });
}

function ensureMpegts() {
  if (window.mpegts) return Promise.resolve(window.mpegts);
  if (!mpegtsPromise) {
    mpegtsPromise = loadScriptSequential([
      'https://cdn.jsdelivr.net/npm/mpegts.js@1.8.0/dist/mpegts.js',
      './vendor/mpegts-1.8.0.js',
    ], 'mpegts').catch((err) => {
      mpegtsPromise = null;
      throw err;
    });
  }
  return mpegtsPromise;
}

function ensureHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsPromise) {
    hlsPromise = loadScriptSequential([
      'https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.min.js',
      './vendor/hls-1.6.13.min.js',
    ], 'Hls').catch((err) => {
      hlsPromise = null;
      throw err;
    });
  }
  return hlsPromise;
}

async function getDashModule() {
  if (!dashModulePromise) {
    dashModulePromise = import('./vendor/dashjs-5.1.1.js')
      .catch(() => import('https://cdn.jsdelivr.net/npm/dashjs@5.1.1/+esm'))
      .then((mod) => mod.default || mod)
      .catch((err) => {
        dashModulePromise = null;
        throw err;
      });
  }
  return dashModulePromise;
}

function resolveStreamHeaders(url, overrideHeaders = null) {
  const cleanOverride = sanitizeHeaders(overrideHeaders);
  return getEffectiveHeaders(url, url, cleanOverride);
}

function resolveStreamProtection(url, overrideProtection = null) {
  return (
    sanitizeProtectionConfig(overrideProtection) ||
    sanitizeProtectionConfig(customSessionProtection) ||
    getStoredProtectionConfig(url)
  );
}

function singleQuality(label, hint) {
  const sel = $('quality-select');
  if (!sel) return;
  sel.replaceChildren(new Option(label, '-1'));
  sel.disabled = true;
  if ($('quality-hint')) $('quality-hint').textContent = hint;
  if (sel.parentElement) sel.parentElement.title = hint;
}

function resetVideoTools() {
  hlsEngine = null;
  dashEngine = null;
  dashManualLevel = -1;
  qualityMode = 'loading';
  capturePending = false;
  captureBlocked = false;
  isMediaEncrypted = false;
  singleQuality('Loading…', 'Available qualities appear after loading.');
  if ($('screenshot-button')) $('screenshot-button').disabled = true;
  if ($('screenshot-label')) $('screenshot-label').textContent = 'Save screenshot';
  clearTimeout(screenshotFeedbackTimer);
  clearTimeout(screenshotFadeTimer);
  if ($('screenshot-feedback')) {
    $('screenshot-feedback').classList.remove('is-fading');
    $('screenshot-feedback').hidden = true;
  }
}

function refreshQuality() {
  if (failed || !source) return;
  const sel = $('quality-select');
  const hintEl = $('quality-hint');
  if (!sel) return;

  if (qualityMode === 'native') {
    singleQuality('Auto (browser)', 'Your browser manages quality for this stream.');
  } else if (qualityMode === 'flv' || qualityMode === 'mp4' || qualityMode === 'mkv') {
    singleQuality(video.videoHeight ? `Original · ${video.videoHeight}p` : 'Original', 'This source provides one quality.');
  } else if (qualityMode === 'hls' && hlsEngine?.levels?.length) {
    const choices = qualityChoices(hlsEngine.levels, video.videoHeight);
    if (choices.length === 1) {
      singleQuality(choices[0].label, 'This playlist provides one quality.');
    } else {
      const selected = hlsEngine.manualLevel;
      sel.replaceChildren(new Option('Auto', '-1'), ...choices.map(({ label, index }) => new Option(label, String(index))));
      sel.value = String(selected);
      sel.disabled = false;
      const active = choices.find(({ index }) => index === hlsEngine.currentLevel);
      const hintText = selected === -1
        ? `Auto adjusts to your connection${active ? ` · ${active.label}` : ''}.`
        : `Selected ${choices.find(({ index }) => index === selected)?.label || 'quality'}.`;
      if (hintEl) hintEl.textContent = hintText;
      if (sel.parentElement) sel.parentElement.title = hintText;
    }
  } else if (qualityMode === 'dash' && dashEngine) {
    let reps = [];
    try { reps = dashEngine.getRepresentationsByType?.('video') || []; } catch { reps = []; }
    if (!reps.length) {
      singleQuality(video.videoHeight ? `Auto · ${video.videoHeight}p` : 'Auto (DASH)', 'Adaptive bitrate managed by DASH.');
      return;
    }
    const choices = qualityChoices(reps, video.videoHeight);
    if (choices.length === 1) {
      singleQuality(choices[0].label, 'This DASH manifest provides one video representation.');
    } else {
      sel.replaceChildren(new Option('Auto', '-1'), ...choices.map(({ label, index }) => new Option(label, String(index))));
      sel.value = String(dashManualLevel);
      sel.disabled = false;
      let currentRep = null;
      try { currentRep = dashEngine.getCurrentRepresentationForType?.('video'); } catch { /* ignore */ }
      const active = currentRep ? choices.find((c) => c.id === currentRep.id || c.index === currentRep.index) : null;
      const hintText = dashManualLevel === -1
        ? `Auto adjusts to your connection${active ? ` · ${active.label}` : ''}.`
        : `Selected ${choices.find(({ index }) => index === dashManualLevel)?.label || 'quality'}.`;
      if (hintEl) hintEl.textContent = hintText;
      if (sel.parentElement) sel.parentElement.title = hintText;
    }
  }
}

function refreshScreenshot() {
  const btn = $('screenshot-button');
  if (!btn) return;
  const url = source?.url || '';
  const currentProtection = url ? resolveStreamProtection(url) : null;
  const isEncryptedMpd = source?.type === 'dash' && (
    isMediaEncrypted ||
    Boolean(video.mediaKeys) ||
    Boolean(currentProtection?.licenseUrl || currentProtection?.clearKeys)
  );

  if (isEncryptedMpd) {
    btn.disabled = true;
    btn.classList.add('is-drm-blocked');
    btn.title = 'Screenshots unavailable for encrypted DASH streams';
    return;
  }

  btn.classList.remove('is-drm-blocked');
  btn.title = 'Save current frame as PNG';
  btn.disabled = !source || failed || capturePending || captureBlocked || video.readyState < 2 || !video.videoWidth || !video.videoHeight || video.seeking;
}

function dispose() {
  clearTimeout(readinessTimer);
  clearTimeout(dashDecryptionWatchdog);
  dashDecryptionWatchdog = null;
  controls.setSource();
  const previous = engine;
  engine = null;
  hlsEngine = null;
  dashEngine = null;
  if (previous) {
    if (typeof previous.destroy === 'function') previous.destroy();
    else if (typeof previous.reset === 'function') previous.reset();
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
}

function fail(title, message) {
  if (failed) return;
  failed = true;
  dispose();
  if ($('video-message-title')) $('video-message-title').textContent = title;
  if ($('video-message-text')) $('video-message-text').textContent = message;
  if ($('video-message')) $('video-message').hidden = false;
  singleQuality('Unavailable', 'Load a playable video to see its quality.');
  refreshScreenshot();
}

function networkFailure(resource = 'video', code) {
  const httpStatus = Number(code);
  let message = `Could not load the ${resource}. `;
  if (httpStatus === 401 || httpStatus === 403) {
    message += `The video host denied access (HTTP ${httpStatus}).`;
  } else if (httpStatus === 404 || httpStatus === 410) {
    message += `The host could not find it (HTTP ${httpStatus}).`;
  } else {
    if (httpStatus >= 400 && httpStatus <= 599) message += `The host returned HTTP ${httpStatus}. `;
    message += 'Check that the stream URL is reachable and allows CORS.';
  }
  fail('Stream unavailable', message);
}

function loadSource(raw, selected = 'auto', live = false, { inlineHeaders = null, inlineProtection = null, title = '' } = {}) {
  const embeddedShare = parseShareableInput(raw, document.baseURI);
  if (embeddedShare) {
    if (!embeddedShare.url && embeddedShare.aliasSlug) {
      resolveAliasSlug(embeddedShare.aliasSlug).then((resolved) => {
        if (!resolved?.url) {
          fail(`Preset "${embeddedShare.aliasSlug}" not found`, `Could not find "${embeddedShare.aliasSlug}" in streams.json.`);
          return;
        }
        loadSource(resolved.url, resolved.type || 'auto', Boolean(resolved.live), {
          inlineHeaders: resolved.headers || null,
          inlineProtection: resolved.protection || null,
          title: resolved.title || embeddedShare.aliasSlug,
        });
      });
      return;
    }
    if (embeddedShare.url) {
      raw = embeddedShare.url;
      if (embeddedShare.type && embeddedShare.type !== 'auto') selected = embeddedShare.type;
      if (embeddedShare.live) live = true;
      if (embeddedShare.headers && !inlineHeaders) inlineHeaders = embeddedShare.headers;
      if (embeddedShare.protection && !inlineProtection) inlineProtection = embeddedShare.protection;
    }
  }

  let url, type;
  try {
    url = normalizeSource(raw, document.baseURI);
    type = detectFormat(url, selected);
  } catch (error) {
    fail('Invalid stream URL', error.message);
    return;
  }

  customSessionHeaders = inlineHeaders ? sanitizeHeaders(inlineHeaders) : null;
  customSessionProtection = inlineProtection ? sanitizeProtectionConfig(inlineProtection) : null;

  generation++;
  const current = generation;
  source = null;
  dispose();
  resetVideoTools();
  failed = false;

  const effectiveHeaders = resolveStreamHeaders(url, customSessionHeaders);
  const effectiveProtection = resolveStreamProtection(url, customSessionProtection);

  source = {
    url,
    type,
    live: ['flv', 'mp4'].includes(type) && live,
    headers: effectiveHeaders,
    protection: effectiveProtection,
    title,
  };

  if (title) {
    document.title = `${title} — DashPlay`;
  }

  controls.setSource({
    live: source.live,
    bufferedOnly: source.live,
    getLivePosition: () => {
      if (hlsEngine) return hlsEngine.liveSyncPosition;
      if (dashEngine?.isDynamic?.()) {
        try { return dashEngine.getDvrWindow?.()?.end; } catch { return undefined; }
      }
      return undefined;
    },
    restartLive: ['flv', 'hls', 'dash'].includes(type) ? () => {
      if (current !== generation || failed) return;
      if (type === 'dash' && dashEngine?.isDynamic?.()) {
        try {
          dashEngine.seekToOriginalLive?.();
          video.play().catch(() => {});
          return;
        } catch { /* fallback to reload */ }
      }
      loadSource(url, type, live, { inlineHeaders, inlineProtection, title });
      video.play().catch(() => {});
    } : null,
  });

  if ($('video-message')) $('video-message').hidden = true;
  video.removeAttribute('poster');

  readinessTimer = setTimeout(() => {
    if (current === generation && video.readyState < 1) {
      fail(
        'The source is taking too long',
        'Check that the stream URL is still available and allows CORS.'
      );
    }
  }, 30000);

  try {
    if (type === 'flv') {
      qualityMode = 'flv';
      refreshQuality();
      startFlvPlayback(url, current, effectiveHeaders);
    } else if (type === 'mp4' || type === 'mkv') {
      qualityMode = type;
      refreshQuality();
      if (type === 'mp4' && source.live) {
        engine = new LiveMP4Player(video, url, (error) => {
          if (current !== generation || failed) return;
          if (error.network) networkFailure('live MP4 stream', error.status);
          else fail('Live MP4 playback is unavailable', error.message);
        }, effectiveHeaders || {});
        engine.load();
      } else {
        video.dataset.corsFallbackTried = 'false';
        video.crossOrigin = 'anonymous';
        video.src = url;
        video.load();
      }
    } else if (type === 'dash') {
      qualityMode = 'dash';
      refreshQuality();
      startDashPlayback(url, current, effectiveHeaders, effectiveProtection);
    } else {
      startHlsPlayback(url, current, effectiveHeaders, effectiveProtection);
    }
  } catch (error) {
    fail('Playback is unavailable', error.message);
  }
}

async function startFlvPlayback(url, current, effectiveHeaders) {
  try {
    const mpegts = await ensureMpegts();
    if (current !== generation || failed) return;
    if (!mpegts?.isSupported?.()) {
      throw new Error('FLV playback needs Media Source Extensions.');
    }
    mpegts.LoggingControl.enableAll = false;
    const flvPlayer = mpegts.createPlayer({ type: 'flv', url, isLive: source.live, cors: true }, {
      enableWorker: true,
      enableStashBuffer: !source.live,
      autoCleanupSourceBuffer: true,
      ...(effectiveHeaders ? { headers: effectiveHeaders } : {}),
      ...(source.live ? {
        autoCleanupMinBackwardDuration: 240,
        autoCleanupMaxBackwardDuration: 360,
      } : {}),
    });
    engine = flvPlayer;
    flvPlayer.on(mpegts.Events.ERROR, (kind, _detail, info) => {
      if (current !== generation) return;
      if (kind === mpegts.ErrorTypes.NETWORK_ERROR) networkFailure('FLV stream', info?.code);
      else fail('This video could not be decoded', 'The FLV file may be invalid or its codec may not be supported.');
    });
    flvPlayer.attachMediaElement(video);
    flvPlayer.load();
  } catch (error) {
    if (current === generation && !failed) {
      fail('FLV playback is unavailable', error.message);
    }
  }
}

async function startHlsPlayback(url, current, effectiveHeaders, effectiveProtection) {
  try {
    const Hls = await ensureHls().catch(() => null);
    if (current !== generation || failed) return;
    if (Hls && Hls.isSupported()) {
      const clearKeys = effectiveProtection?.clearKeys;
      const hasClearKeys = Boolean(clearKeys && Object.keys(clearKeys).length);
      const jwkBuffer = hasClearKeys ? createClearKeyJwkBuffer(clearKeys) : null;
      const hasDrm = hasClearKeys || Boolean(effectiveProtection?.licenseUrl);

      const hls = new Hls({
        enableWorker: true,
        ...(hasDrm ? {
          emeEnabled: true,
          drmSystems: {
            ...(hasClearKeys ? {
              'org.w3.clearkey': {
                licenseUrl: 'data:application/json;base64,e30=',
              },
            } : {}),
            ...(effectiveProtection?.licenseUrl ? {
              'com.widevine.alpha': {
                licenseUrl: effectiveProtection.licenseUrl,
              },
            } : {}),
          },
          licenseXhrSetup(xhr, licenseUrl) {
            if (hasClearKeys && jwkBuffer) {
              xhr.open = () => {};
              xhr.send = () => {
                setTimeout(() => {
                  try {
                    Object.defineProperty(xhr, 'readyState', { value: 4, configurable: true });
                    Object.defineProperty(xhr, 'status', { value: 200, configurable: true });
                    Object.defineProperty(xhr, 'response', { value: jwkBuffer, configurable: true });
                  } catch { /* ignore */ }
                  if (typeof xhr.onreadystatechange === 'function') {
                    xhr.onreadystatechange();
                  }
                }, 0);
              };
            } else {
              const siteHdrs = getEffectiveHeaders(licenseUrl, url, customSessionHeaders || effectiveHeaders);
              const protHdrs = effectiveProtection?.headers;
              const merged = { ...(siteHdrs || {}), ...(protHdrs || {}) };
              for (const [k, v] of Object.entries(merged)) {
                try { xhr.setRequestHeader(k, v); } catch { /* ignore */ }
              }
            }
          },
          licenseResponseCallback(xhr) {
            if (hasClearKeys && jwkBuffer) return jwkBuffer;
            return xhr.response;
          },
        } : {}),
        xhrSetup(xhr, reqUrl) {
          const hdrs = getEffectiveHeaders(reqUrl, url, customSessionHeaders || effectiveHeaders);
          if (!hdrs) return;
          if (!xhr.readyState) xhr.open('GET', reqUrl, true);
          for (const [k, v] of Object.entries(hdrs)) {
            try { xhr.setRequestHeader(k, v); } catch { /* ignore */ }
          }
        },
      });
      engine = hls;
      hlsEngine = hls;
      qualityMode = 'hls';
      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        if (current === generation && !failed) controls.setLive(data.details.live);
      });
      for (const event of [Hls.Events.MANIFEST_PARSED, Hls.Events.LEVELS_UPDATED, Hls.Events.LEVEL_SWITCHED]) {
        hls.on(event, () => { if (current === generation && !failed) refreshQuality(); });
      }
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (current !== generation || !data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          const resource = data.details?.startsWith('manifest') ? 'playlist'
            : data.details?.startsWith('level') ? 'variant playlist'
            : data.details?.startsWith('key') ? 'encryption key' : 'video segment';
          networkFailure(resource, data.response?.code);
        } else if (data.type === Hls.ErrorTypes.KEY_SYSTEM_ERROR) {
          fail('Decryption key error', 'Could not decrypt this HLS stream. Check the configured keys or license URL.');
        } else {
          fail('This stream could not be decoded', 'The playlist or a video segment is invalid or unsupported.');
        }
      });
      hls.attachMedia(video);
      hls.loadSource(url);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      qualityMode = 'native';
      refreshQuality();
      video.crossOrigin = 'anonymous';
      video.src = url;
      video.load();
    } else {
      throw new Error('HLS playback is not supported in this browser.');
    }
  } catch (error) {
    if (current === generation && !failed) {
      fail('HLS playback is unavailable', error.message);
    }
  }
}

async function startDashPlayback(url, current, effectiveHeaders, effectiveProtection) {
  try {
    const dashjs = await getDashModule();
    if (current !== generation || failed) return;
    if (!dashjs?.MediaPlayer) throw new Error('The DASH library could not initialize.');

    const player = dashjs.MediaPlayer().create();
    engine = player;
    dashEngine = player;

    const clearKeys = effectiveProtection?.clearKeys && Object.keys(effectiveProtection.clearKeys).length
      ? effectiveProtection.clearKeys
      : null;
    const dashClearKeys = clearKeys ? clearKeysToDashMap(clearKeys) : null;

    if (dashClearKeys || effectiveProtection?.licenseUrl) {
      if (!window.isSecureContext) {
        fail('HTTPS required for encrypted playback', 'Key decryption requires the player and parent page to be served over HTTPS.');
        return;
      }
      const policy = document.permissionsPolicy || document.featurePolicy;
      if (policy?.allowsFeature && policy.allowsFeature('encrypted-media') === false) {
        fail(
          'Encrypted media blocked by iframe',
          'The parent page embedded this player without allow="encrypted-media" on the <iframe>, so the browser is blocking key decryption.'
        );
        return;
      }
    }

    player.updateSettings({
      debug: { logLevel: dashjs.Debug?.LOG_LEVEL_NONE ?? 0 },
      streaming: {
        abr: { autoSwitchBitrate: { video: true } },
        ...(dashClearKeys ? {
          protection: {
            ignoreEmeEncryptedEvent: true,
          },
          capabilities: {
            useMediaCapabilitiesApi: false,
          },
        } : {}),
      },
    });

    player.addRequestInterceptor((request) => {
      const hdrs = getEffectiveHeaders(request.url, url, customSessionHeaders || effectiveHeaders);
      if (hdrs && Object.keys(hdrs).length) {
        request.headers = Object.assign(request.headers || {}, hdrs);
      }
      return Promise.resolve(request);
    });

    if (dashClearKeys) {
      const firstKidHex = Object.keys(clearKeys)[0] || '';
      player.addResponseInterceptor((response) => {
        if (typeof response?.data === 'string' && response.data.includes('<MPD')) {
          const manifestKids = extractMpdDefaultKids(response.data);
          if (manifestKids.length > 0) {
            const hasMatchingKid = manifestKids.some((kid) => clearKeys[kid]);
            if (!hasMatchingKid) {
              fail(
                'Decryption key error',
                `The configured keys do not match this stream (requires Key ID ${manifestKids[0]}).`
              );
              return Promise.reject(new Error('Key ID mismatch'));
            }
          }
          response.data = rewriteMpdForClearKey(response.data, firstKidHex);
        }
        return Promise.resolve(response);
      });
    }

    player.registerLicenseRequestFilter((request) => {
      const siteHdrs = getEffectiveHeaders(request.url, url, customSessionHeaders || effectiveHeaders);
      const merged = { ...(siteHdrs || {}), ...(effectiveProtection?.headers || {}) };
      if (Object.keys(merged).length) {
        request.headers = Object.assign(request.headers || {}, merged);
      }
      return Promise.resolve();
    });

    if (dashClearKeys) {
      player.setProtectionData({
        'org.w3.clearkey': {
          clearkeys: dashClearKeys,
          initDataTypes: ['keyids', 'cenc'],
          priority: 0,
        },
      });
    } else if (effectiveProtection?.licenseUrl) {
      const protData = { serverURL: effectiveProtection.licenseUrl, priority: 1 };
      if (effectiveProtection.headers && Object.keys(effectiveProtection.headers).length) {
        protData.httpRequestHeaders = effectiveProtection.headers;
      }
      if (effectiveProtection.robustness) {
        protData.videoRobustness = effectiveProtection.robustness;
        protData.audioRobustness = effectiveProtection.robustness;
      }
      const keySys = atob('Y29tLndpZGV2aW5lLmFscGhh');
      player.setProtectionData({ [keySys]: protData });
    }

    const events = dashjs.MediaPlayer.events || {};
    const onStreamUpdated = () => {
      if (current !== generation || failed) return;
      try { controls.setLive(Boolean(player.isDynamic?.())); } catch { /* ignore */ }
      refreshQuality();
    };
    for (const ev of [events.STREAM_INITIALIZED, events.QUALITY_CHANGE_RENDERED, events.REPRESENTATION_SWITCH, 'streamInitialized', 'qualityChangeRendered']) {
      if (ev) player.on(ev, onStreamUpdated);
    }

    const handleProtectionOrDashError = (event, forceProtection = false) => {
      if (current !== generation || failed) return;
      const hasClearKeys = Boolean(clearKeys && Object.keys(clearKeys).length);
      if (hasClearKeys) {
        fail(
          'Decryption key error',
          'This encrypted stream could not be decrypted with the configured keys.'
        );
        return;
      }
      if (forceProtection || isLikelyProtectionError(event)) {
        fail(
          'Encrypted DASH stream',
          'This stream requires keys or a license URL configured in channels.json.'
        );
        return;
      }
      const errObj = event?.error || event;
      const statusCode = errObj?.data?.response?.status ?? errObj?.data?.request?.status;
      if (errObj?.code === 27 || errObj?.code === 25 || statusCode) {
        networkFailure('DASH manifest or segment', statusCode);
      } else {
        const msg = errObj?.message || errObj?.data?.message || getProtectionErrorText(event) || 'The video could not be played.';
        fail('DASH playback error', msg);
      }
    };

    player.on('public_keyError', () => {
      if (current !== generation || failed) return;
      fail('Decryption key error', 'Key decryption failed. Check the configured keys.');
    });

    player.on('public_keyStatusesChanged', (ev) => {
      if (current !== generation || failed) return;
      const session = ev?.data;
      if (session?.keyStatuses) {
        for (const [, status] of session.keyStatuses.entries()) {
          if (status === 'internal-error' || status === 'output-restricted') {
            fail('Decryption key error', `The media decrypter rejected the decryption key (${status}).`);
            return;
          }
        }
      }
    });

    player.on('playbackError', (ev) => handleProtectionOrDashError(ev));
    player.on('sourceBufferError', (ev) => handleProtectionOrDashError(ev));
    player.on(events.ERROR || 'error', (ev) => handleProtectionOrDashError(ev, false));

    if (dashClearKeys) {
      clearTimeout(dashDecryptionWatchdog);
      dashDecryptionWatchdog = setTimeout(() => {
        if (current === generation && !failed && video.currentTime === 0 && video.readyState < 3) {
          fail('Decryption key error', 'The video cannot decrypt frames with the configured keys.');
        }
      }, 7000);
      const onProgress = () => {
        if (video.currentTime > 0.1 || video.readyState >= 3) {
          clearTimeout(dashDecryptionWatchdog);
          dashDecryptionWatchdog = null;
          video.removeEventListener('timeupdate', onProgress);
          video.removeEventListener('playing', onProgress);
        }
      };
      video.addEventListener('timeupdate', onProgress);
      video.addEventListener('playing', onProgress);
    }

    player.initialize(video, url, false);
  } catch (error) {
    if (current === generation && !failed) {
      fail('DASH playback is unavailable', error.message);
    }
  }
}

// --- Channel Switcher (channels.json) --------------------------------------

const CLEARKEY_CAESAR_SHIFT = 13;

function caesarDecodePrintable(text, shift = CLEARKEY_CAESAR_SHIFT) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 32 && code <= 126) {
      out += String.fromCharCode(((code - 32 - shift + 95) % 95) + 32);
    } else {
      out += text[i];
    }
  }
  return out;
}

function decodeClearKeyEntry(entry) {
  if (typeof entry !== 'string') return entry;
  const trimmed = entry.trim();
  if (!trimmed || trimmed.includes(':') || /^[0-9a-fA-F-]{32,36}=[0-9a-fA-F]{32}/.test(trimmed)) return trimmed;
  const payload = trimmed.startsWith('ck:') ? trimmed.slice(3) : trimmed;
  try {
    const shifted = atob(payload);
    const decoded = caesarDecodePrintable(shifted);
    if (decoded.includes(':') || decoded.includes('=')) return decoded;
  } catch { /* fallback to raw */ }
  return trimmed;
}

function decodeChannelClearKeys(rawKeys) {
  if (!rawKeys) return rawKeys;
  if (Array.isArray(rawKeys)) {
    return rawKeys.map(decodeClearKeyEntry);
  }
  if (typeof rawKeys === 'string') {
    return decodeClearKeyEntry(rawKeys);
  }
  return rawKeys;
}

function normalizeChannelItem(item, idx) {
  if (!item || typeof item !== 'object') return null;
  const rawUrl = String(item.url || '').trim();
  if (!rawUrl) return null;

  const title = String(item.title || item.name || (idx === 0 ? 'Main' : `Cam ${idx}`)).trim();
  const type = String(item.type || 'auto').trim().toLowerCase() || 'auto';
  const live = Boolean(item.live);
  const headers = sanitizeHeaders(item.headers);

  const rawProt = item.protection && typeof item.protection === 'object' ? item.protection : {};
  const rawKeys = item.keys ?? item.key ?? item.clearkeys ?? item.clearKeys ?? rawProt.keys ?? rawProt.key ?? rawProt.clearKeys ?? rawProt.clearkeys;
  const protection = sanitizeProtectionConfig({
    ...rawProt,
    clearKeys: decodeChannelClearKeys(rawKeys),
    licenseUrl: item.licenseUrl ?? rawProt.licenseUrl,
    robustness: item.robustness ?? rawProt.robustness,
    headers: item.licenseHeaders ?? rawProt.headers,
  });

  return {
    title,
    url: rawUrl,
    type,
    live,
    headers,
    protection,
    isDefault: Boolean(item.default),
  };
}

async function fetchChannelsConfig(configPath = 'channels.json') {
  const res = await fetch(new URL(configPath, document.baseURI).href, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Failed to load ${configPath} (HTTP ${res.status})`);
  const data = await res.json();
  const list = Array.isArray(data)
    ? data
    : (Array.isArray(data?.streams) ? data.streams : (Array.isArray(data?.channels) ? data.channels : []));
  return list.map(normalizeChannelItem).filter(Boolean);
}

function renderChannelSwitcher() {
  const container = $('channel-switcher');
  if (!container) return;
  if (channels.length <= 1) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }

  container.replaceChildren(...channels.map((ch, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'channel-btn';
    btn.textContent = ch.title;
    btn.title = ch.title;
    btn.setAttribute('aria-pressed', String(idx === activeChannelIndex));
    btn.addEventListener('click', () => {
      if (idx === activeChannelIndex && !failed) return;
      selectChannel(idx, { autoplay: true });
    });
    return btn;
  }));
  container.hidden = false;
}

function selectChannel(index, { autoplay = false } = {}) {
  const ch = channels[index];
  if (!ch) return;
  activeChannelIndex = index;
  renderChannelSwitcher();
  loadSource(ch.url, ch.type, ch.live, {
    inlineHeaders: ch.headers,
    inlineProtection: ch.protection,
    title: ch.title,
  });
  if (autoplay) {
    video.play().catch(() => {});
  }
}

function findInitialChannelIndex() {
  const params = new URLSearchParams(location.search);
  const requested = (params.get('ch') || params.get('channel') || params.get('stream') || '').trim();
  if (requested) {
    const lower = requested.toLowerCase();
    const byTitle = channels.findIndex((c) => c.title.toLowerCase() === lower);
    if (byTitle !== -1) return byTitle;
    const num = Number(requested);
    if (Number.isInteger(num)) {
      if (num >= 1 && num <= channels.length) return num - 1;
      if (num === 0 && channels.length > 0) return 0;
    }
  }
  const defaultIdx = channels.findIndex((c) => c.isDefault);
  return defaultIdx !== -1 ? defaultIdx : 0;
}

// --- Video & Control Events ------------------------------------------------

video.addEventListener('loadedmetadata', () => {
  if (!source || failed) return;
  clearTimeout(readinessTimer);
  refreshQuality();
  if (qualityMode === 'native') controls.setLive(video.duration === Infinity);
});
video.addEventListener('durationchange', () => {
  if (qualityMode === 'native' && source && !failed) controls.setLive(video.duration === Infinity);
});
video.addEventListener('canplay', () => {
  if (!source || failed) return;
  clearTimeout(readinessTimer);
  refreshScreenshot();
});
for (const event of ['loadeddata', 'seeked', 'resize', 'playing']) {
  video.addEventListener(event, () => { refreshQuality(); refreshScreenshot(); });
}
for (const event of ['seeking', 'emptied']) {
  video.addEventListener(event, refreshScreenshot);
}
video.addEventListener('encrypted', () => {
  isMediaEncrypted = true;
  refreshScreenshot();
});
video.addEventListener('error', () => {
  if (!source || failed || !video.error) return;
  if ((source.type === 'mp4' || source.type === 'mkv') && !source.live && video.readyState < 1 && video.dataset.corsFallbackTried === 'false') {
    video.dataset.corsFallbackTried = 'true';
    video.removeAttribute('crossorigin');
    video.src = source.url;
    video.load();
    return;
  }
  if (video.error.code === MediaError.MEDIA_ERR_NETWORK) {
    networkFailure(FORMAT_LABELS[source.type] || 'video');
  } else if (isMediaEncrypted || source?.protection || video.error.code === MediaError.MEDIA_ERR_DECODE) {
    fail('Decryption error', 'The video player failed to decode media frames. Check the configured keys.');
  } else {
    fail('This source could not be played', 'Check that the stream URL and codecs are supported by your browser.');
  }
});

$('quality-select')?.addEventListener('change', () => {
  if (failed) return;
  const level = Number($('quality-select').value);
  if (qualityMode === 'hls' && hlsEngine) {
    if (!Number.isInteger(level) || level < -1 || level >= hlsEngine.levels.length) return;
    hlsEngine.currentLevel = level;
    refreshQuality();
  } else if (qualityMode === 'dash' && dashEngine) {
    dashManualLevel = level;
    try {
      if (level === -1) {
        dashEngine.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } });
      } else {
        dashEngine.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
        dashEngine.setRepresentationForTypeByIndex('video', level, true);
      }
    } catch { /* ignore */ }
    refreshQuality();
  }
});

$('screenshot-button')?.addEventListener('click', async () => {
  const btn = $('screenshot-button');
  if (!btn || btn.disabled || !source) return;
  const current = generation;
  const filename = screenshotFilename(source.url, video.currentTime);
  capturePending = true;
  if ($('screenshot-label')) $('screenshot-label').textContent = 'Saving…';
  if ($('screenshot-feedback')) $('screenshot-feedback').hidden = true;
  refreshScreenshot();
  try {
    const blob = await captureFrame(video);
    if (current !== generation || failed) return;
    const objectURL = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectURL;
    link.download = filename;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectURL), 60000);
    }
    showScreenshotFeedback(`Screenshot ready · ${filename}`, 'success');
  } catch (error) {
    if (current !== generation || failed) return;
    if (error.name === 'SecurityError') {
      captureBlocked = true;
      showScreenshotFeedback('This video host does not allow screenshots (CORS required).', 'error');
    } else {
      showScreenshotFeedback(error.message || 'Could not save the screenshot.', 'error');
    }
  } finally {
    if (current === generation) {
      capturePending = false;
      if ($('screenshot-label')) $('screenshot-label').textContent = 'Save screenshot';
      refreshScreenshot();
      controls.reveal();
    }
  }
});

$('retry-button')?.addEventListener('click', () => {
  if (source) {
    loadSource(source.url, source.type, source.live, {
      inlineHeaders: source.headers,
      inlineProtection: source.protection,
      title: source.title,
    });
  } else {
    boot();
  }
});

// --- Boot ------------------------------------------------------------------

async function boot() {
  const initial = readSource(location.search, location.hash);
  if (initial.url || initial.aliasSlug) {
    if (initial.url) {
      loadSource(initial.url, initial.type, initial.live, {
        inlineHeaders: initial.headers,
        inlineProtection: initial.protection,
      });
    } else {
      const resolved = await resolveAliasSlug(initial.aliasSlug);
      if (!resolved?.url) {
        fail(`Preset "${initial.aliasSlug}" not found`, `Could not find "${initial.aliasSlug}" in streams.json.`);
        return;
      }
      loadSource(resolved.url, resolved.type || 'auto', Boolean(resolved.live), {
        inlineHeaders: resolved.headers || null,
        inlineProtection: resolved.protection || null,
        title: resolved.title || initial.aliasSlug,
      });
    }
    return;
  }

  try {
    const params = new URLSearchParams(location.search);
    const configPath = params.get('config') || 'channels.json';
    channels = await fetchChannelsConfig(configPath);
    if (!channels.length) {
      fail('No streams configured', 'Add at least one stream entry in channels.json.');
      return;
    }
    const startIdx = findInitialChannelIndex();
    selectChannel(startIdx, { autoplay: false });
  } catch (error) {
    fail('Could not load channels.json', error.message);
  }
}

boot();
