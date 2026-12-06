/* Local camera capture on phone or SD. Standalone audio keeps its transcription flow. */
(function (root) {
  'use strict';
  const { Store, TARGET, splitMJPEG } = root.SynapVisualStore;
  const capabilities = root.SynapCapabilities;
  const moduleInfo = () => root.SynapModules?.client?.module;
  const CACHE = 'synap-account-chakshu-v1:';
  const uid = () => String(root.SynapAuth?.session?.()?.profile?.uid || '');
  const delay = (ms) => new Promise((resolve) => root.setTimeout(resolve, ms));
  let owner = '',
    store = null,
    devices = [],
    error = '',
    session = null,
    working = false,
    offline = false,
    transfer = null,
    context = null,
    accountPending = false;
  let transferProgress = null,
    sdFiles = [],
    sdFilesDeviceId = '';
  let offlineStatus = null,
    wifi = null,
    wifiTimer,
    wifiPoll = null;
  const controllers = new Set();
  let workController = null;
  let associatedConnection = null;
  const MAX_VIDEO_BYTES = 32 * 1024 * 1024;
  const MAX_ODYSSEY_WAV_BYTES = 64 * 1024 * 1024;
  const SD_FILE_PATH =
    /^\/synap\/(?:[a-f0-9]{8}-[a-f0-9]{8}\.(?:jpg|mjpeg)|[a-z0-9][a-z0-9._-]{0,51}\.wav)$/i;
  const notify = () => root.dispatchEvent(new CustomEvent('synap-chakshu-changed'));
  const connectionStatus = () => {
    const connection = root.SynapDevices?.connection,
      client = root.SynapModules?.client,
      info = client?.context === connection ? client.module : null;
    if (connection && info && capabilities.hasMedia(info) && !capabilities.isChakshu(info))
      return {
        state: 'connected',
        message: (capabilities.profile(info)?.name || 'Pendant') + ' connected.',
      };
    return capabilities.cameraConnection(connection, client);
  };
  const connected = () =>
    connectionStatus().state === 'connected' ? root.SynapDevices.connection : null;
  async function prepareCamera() {
    const physical = root.SynapDevices?.connection,
      expected = owner;
    if (physical && !connected()) await root.SynapModules?.refresh();
    check(expected);
    if (physical !== root.SynapDevices?.connection)
      throw Error('Pendant connection changed. Retry capture.');
    if (!connected()) throw Error(connectionStatus().message);
  }
  const ready = () =>
    Boolean(
      owner &&
        (devices.some((device) => device.target === TARGET) ||
          (connected() &&
            capabilities.hasMedia(moduleInfo()) &&
            !capabilities.isChakshu(moduleInfo()))),
    );
  function check(expected) {
    if (!expected || uid() !== expected || owner !== expected)
      throw Error('Account changed. Return to the capture owner to continue.');
  }
  async function api(path, body, expected = owner, method = 'POST') {
    check(expected);
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const response = await root.SynapAuth.authedFetch(path, {
        method,
        expectedUid: expected,
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      check(expected);
      const data = await response.json();
      check(expected);
      if (!response.ok) throw Error(data.error?.message || 'Chakshu request failed.');
      return data;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  function requireAccess() {
    check(owner);
    if (!ready())
      throw Error('Device media library unavailable. Sign in and connect the associated pendant first.');
    return { owner, store };
  }
  function camera(kind, offlineCapture = false) {
    requireAccess();
    const next = connected();
    if (!next?.deviceId) throw Error(connectionStatus().message);
    const info = moduleInfo(),
      chakshu = capabilities.isChakshu(info);
    if (chakshu && !devices.some((device) => device.deviceId === next.deviceId))
      throw Error('Associate this Chakshu with your account first.');
    if (!capabilities.hasMedia(info))
      throw Error('Update pendant firmware to enable SD media transfer.');
    if (kind && !chakshu)
      throw Error('Camera capture is available only on Chakshu.');
    if (kind && !capabilities.canCapture(info, kind, offlineCapture))
      throw Error(
        offlineCapture
          ? 'Camera, microphone or SD card unavailable. Check hardware before recording offline.'
          : kind === 'video'
            ? 'Camera or microphone unavailable. Refresh hardware status and retry.'
            : 'Camera unavailable. Refresh hardware status and retry.',
      );
    if (context !== next) {
      context = next;
      transfer = new root.SynapChakshuTransfer.Client(next);
    }
    return transfer;
  }
  function saveCache() {
    localStorage.setItem(CACHE + owner, JSON.stringify(devices));
  }
  async function sync() {
    const next = uid();
    if (next !== owner) {
      controllers.forEach((controller) => controller.abort());
      workController?.abort();
      const old = session;
      if (old) {
        old.cancelled = true;
        old.controller.abort();
        if (old.audioOwned && old.audioSession)
          root.SynapAppControls.stopCapture(old.audioSession).catch(() => {});
      }
      session = null;
      offline = false;
      offlineStatus = null;
      wifi = null;
      sdFiles = [];
      sdFilesDeviceId = '';
      clearTimeout(wifiTimer);
      clearTimeout(offlineTimer);
      clearTimeout(autoSyncTimer);
      owner = next;
      devices = [];
      store = next ? new Store(next) : null;
      error = '';
      accountPending = false;
      if (next) {
        try {
          devices = JSON.parse(localStorage.getItem(CACHE + next) || '[]').filter(
            (d) => d.target === TARGET,
          );
        } catch (_) {
          devices = [];
        }
        const ownStore = store;
        ownStore.recover().catch((e) => {
          if (store === ownStore) {
            error = e.message;
            notify();
          }
        });
      }
      notify();
    }
    if (!owner || accountPending) return;
    accountPending = true;
    const expected = owner;
    try {
      const result = await api('/v1/devices', null, expected, 'GET');
      devices = (result.devices || []).filter((device) => device.target === TARGET);
      saveCache();
      error = '';
      const device = connected();
      if (device?.deviceId && !devices.some((d) => d.deviceId === device.deviceId)) {
        const result = await api(
          '/v1/devices/chakshu',
          { deviceId: device.deviceId, target: TARGET },
          expected,
          'PUT',
        );
        devices.push(result.device);
        saveCache();
      }
    } catch (e) {
      if (owner === expected)
        error = ready()
          ? 'Using the saved account association. Photos and videos stay on this phone.'
          : e.message;
    } finally {
      if (owner === expected) {
        accountPending = false;
        notify();
        if (
          ready() &&
          connected()?.deviceId &&
          capabilities.hasMedia(moduleInfo()) &&
          !session &&
          !working
        ) {
          if (capabilities.isChakshu(moduleInfo())) pollOffline();
          else schedulePendingSync(250);
        }
      }
    }
  }
  async function operation(action) {
    if (working || session || offline || wifi?.active)
      throw Error('Finish the current capture or download session first.');
    working = true;
    const controller = new AbortController(),
      expected = owner;
    workController = controller;
    error = '';
    notify();
    try {
      return await action(controller.signal);
    } catch (e) {
      if (owner === expected) error = e.message;
      throw e;
    } finally {
      working = false;
      if (workController === controller) workController = null;
      notify();
    }
  }
  async function snapshot(client, signal, preview = false) {
    const expected = owner;
    let lastProgressAt = 0;
    transferProgress = { percent: 0, totalBytes: 0, receivedBytes: 0 };
    notify();
    try {
      return await client.snapshot(
        signal,
        (fraction, totalBytes) => {
          if (expected !== owner || signal?.aborted) return;
          transferProgress = {
            percent: Math.floor(fraction * 100),
            totalBytes,
            receivedBytes: Math.round(fraction * totalBytes),
          };
          if (fraction === 1 || Date.now() - lastProgressAt >= 200) {
            lastProgressAt = Date.now();
            notify();
          }
        },
        preview,
      );
    } finally {
      if (expected === owner) {
        transferProgress = null;
        notify();
      }
    }
  }
  async function photo(withAudio = false) {
    if (session?.id && session.phase === 'recording') {
      const take = session,
        frame = await take.store.lastFrame(take.id);
      check(take.owner);
      if (!frame) throw Error('Wait for the first video frame.');
      const row = await take.store.create({
        kind: 'image',
        name: 'Video photo',
        deviceId: connected()?.deviceId,
        audioId: take.audioId,
        audioOffsetMs: frame.atMs,
        captureMode: 'video-frame',
      });
      await take.store.append(row.id, { blob: frame.blob, atMs: frame.atMs });
      await take.store.patch(row.id, { state: 'saved' });
      notify();
      return row.id;
    }
    return operation(async (signal) => {
      await prepareCamera();
      const owned = requireAccess(),
        device = connected(),
        client = camera('photo');
      // Only Chakshu gets the new bounded spoken-moment lifecycle.
      // Odyssey device audio/photo handling remains exactly as before.
      const chakshuMoment = capabilities.isChakshu(moduleInfo());
      let audio = root.SynapAppControls.recordingState();
      const audioOwned = withAudio;
      try {
        if (audioOwned) {
          if (audio.active) await saveAudio(audio.sessionId);
          audio = await root.SynapAppControls.startMediaAudio({ localOnly: true });
        }
        check(owned.owner);
        const atMs = audio.active ? audio.offsetMs : 0;
        const blob = await snapshot(client, signal);
        check(owned.owner);
        const row = await owned.store.create({
          kind: 'image',
          deviceId: device.deviceId,
          audioId: audio.active ? audio.recordingId : null,
          audioOffsetMs: atMs,
          name: 'Photo',
          captureMode: 'photo',
          localOnly: true,
        });
        await owned.store.append(row.id, { blob, atMs });
        await owned.store.patch(row.id, { state: 'saved' });
        // Photo + Audio is one bounded five-second spoken memory rather than
        // leaving a live microphone session recording indefinitely.
        if (audioOwned && audio.sessionId && chakshuMoment) {
          await delay(5000);
          check(owned.owner);
          await saveAudio(audio.sessionId);
        }
        notify();
        return row.id;
      } catch (e) {
        if (audioOwned && audio.sessionId)
          await root.SynapAppControls.stopCapture(audio.sessionId).catch(() => {});
        throw e;
      }
    });
  }
  // A spoken "explain what you see" is an explicit request to process that
  // specific JPEG. Ordinary photos and videos remain local and are never sent.
  async function describeSavedPhoto(scope, rowId, blob) {
    if (!blob || blob.type !== 'image/jpeg' || !blob.size || blob.size > 2 * 1024 * 1024)
      throw Error('Comprehension requires one complete JPEG no larger than 2 MiB.');
    const response = await root.SynapAuth.authedFetch('/v1/chakshu/describe', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob,
    });
    const data = await response.json();
    if (!response.ok) throw Error(data?.error?.message || 'Vision service could not describe the photo.');
    const description = String(data?.description || '').trim();
    if (!description) throw Error('The vision service returned no description.');
    check(scope.owner);
    await scope.store.addDescription(rowId, {
      atMs: 0, text: description, source: 'hey-snap-explicit',
      createdAt: new Date().toISOString(),
    });
    await scope.store.ackVoiceRequest(rowId, 'hey-snap-describe');
    await scope.store.patch(rowId, { descriptionPending: false, descriptionError: '' });
    notify();
    return description;
  }
  async function describe(id) {
    // Manual retry is permitted only on an explicitly Hey-Snap-marked photo.
    const scope = requireAccess();
    const row = await scope.store.get(id);
    if (!row || row.kind !== 'image' || !row.descriptionRequested)
      throw Error('Only a photo requested through Hey Snap can be described.');
    if ((row.voiceRequests || []).includes('hey-snap-describe'))
      return row.descriptions?.find((item) => item.source === 'hey-snap-explicit')?.text || '';
    const frame = await scope.store.firstFrame(id);
    if (!frame?.blob) throw Error('The saved photo cannot be found.');
    try { return await describeSavedPhoto(scope, id, frame.blob); }
    catch (error) {
      await scope.store.patch(id, { descriptionPending: true, descriptionError: String(error?.message || error).slice(0, 160) });
      throw error;
    }
  }
  async function saveAudio(sessionId) {
    if (!sessionId) return;
    await root.SynapAppControls.stopCapture(sessionId);
    // STOP acknowledgement schedules journal finalization in app.js. Wait for
    // that durable boundary before allowing startMediaAudio to choose a take.
    const deadline = Date.now() + 15000;
    while (true) {
      const audio = root.SynapAppControls.recordingState();
      // The journal can clear its ID while the capture owner is still releasing
      // resources and refreshing saved recordings. Wait for that transition too.
      if (audio.sessionId !== sessionId && !audio.settling) break;
      if (Date.now() >= deadline)
        throw Error('Audio is still saving. Please wait before changing capture mode.');
      await delay(50);
    }
  }
  async function startLive() {
    if (session || working || offline || wifi?.active)
      throw Error('Finish the current capture or download session first.');
    await prepareCamera();
    if (session || working || offline || wifi?.active)
      throw Error('Finish the current capture or download session first.');
    const owned = requireAccess(),
      client = camera('video'),
      deviceId = connected().deviceId;
    const take = {
      ...owned,
      controller: new AbortController(),
      cancelled: false,
      audioOwned: true,
      bytes: 0,
      phase: 'starting',
    };
    session = take;
    take.startDone = new Promise((resolve) => {
      take.finishStart = resolve;
    });
    error = '';
    notify();
    try {
      // A video soundtrack owns a new journal, never an earlier audio-only take.
      const previous = root.SynapAppControls.recordingState();
      if (previous.active) await saveAudio(previous.sessionId);
      check(take.owner);
      if (take.cancelled) throw Error('Video start cancelled.');
      const audio = await root.SynapAppControls.startMediaAudio({ localOnly: true });
      take.audioSession = audio.sessionId;
      take.audioId = audio.recordingId;
      check(take.owner);
      if (take.cancelled) throw Error('Video start cancelled.');
      const row = await take.store.create({
        kind: 'video',
        deviceId,
        audioId: audio.recordingId,
        name: 'Live video',
        captureMode: 'phone',
        localOnly: true,
        startedAt: audio.startedAt,
      });
      take.id = row.id;
      take.phase = 'recording';
      notify();
      take.task = (async () => {
        while (!take.cancelled) {
          const audio = root.SynapAppControls.recordingState();
          if (!audio.active || audio.recordingId !== take.audioId) break;
          if (audio.phase === 'interrupted') {
            await delay(300);
            continue;
          }
          const frameStarted = Date.now();
          const atMs = audio.offsetMs;
          const blob = await snapshot(client, take.controller.signal, true);
          check(take.owner);
          if (take.cancelled) break;
          if (take.bytes + blob.size > MAX_VIDEO_BYTES) {
            take.cancelled = true;
            error = 'Video saved at the 32 MiB clip limit. Start another take to continue.';
            break;
          }
          await take.store.append(take.id, { blob, atMs });
          take.bytes += blob.size;
          notify();
          // Capture/transfer time counts toward cadence. Yield more airtime
          // when the audio clock falls behind; never build a frame request queue.
          const current = root.SynapAppControls.recordingState();
          const cadence = current.phase === 'interrupted' ? 1500 : 400;
          await delay(Math.max(40, cadence - (Date.now() - frameStarted)));
        }
      })()
        .catch((e) => {
          if (!take.cancelled && owner === take.owner) {
            error = e.message;
            notify();
          }
        })
        .finally(async () => {
          take.phase = 'saving';
          notify();
          if (take.audioOwned)
            await saveAudio(take.audioSession).catch((e) => {
              if (owner === take.owner) error = e.message;
            });
          await take.store
            .patch(take.id, { state: take.cancelled ? 'saved' : 'interrupted' })
            .catch((e) => {
              if (owner === take.owner) error = e.message;
            });
          if (session === take) session = null;
          notify();
        });
    } catch (e) {
      take.cancelled = true;
      try {
        if (take.audioOwned && take.audioSession) await saveAudio(take.audioSession);
      } finally {
        if (session === take) session = null;
        error = e.message;
        notify();
      }
      throw e;
    } finally {
      take.finishStart();
    }
  }
  async function setAudio(on) {
    const scope = requireAccess();
    if (working) throw Error('Finish the current capture or transfer first.');
    working = true;
    notify();
    try {
      if (session || offline) await stop();
      check(scope.owner);
      const audio = root.SynapAppControls.recordingState();
      if (on) return await root.SynapAppControls.startMediaAudio();
      if (audio.active) return await saveAudio(audio.sessionId);
    } finally {
      working = false;
      notify();
    }
  }
  async function stop() {
    const take = session;
    if (take) {
      take.cancelled = true;
      take.controller.abort();
      take.phase = 'saving';
      notify();
      await take.startDone;
      await take.task;
    } else if (offline) {
      const expected = owner;
      await camera().request(6);
      const deadline = Date.now() + 15000;
      do {
        check(expected);
        await pollOffline();
        if (!offline) break;
        if (!connected() || Date.now() >= deadline)
          throw Error('Chakshu is still saving to SD. Reconnect and check the recording.');
        await delay(300);
      } while (offline);
    }
  }
  async function startOffline() {
    throw Error('SD capture is available only while Chakshu is disconnected. While connected, record directly to the app.');
  }
  async function startVideo() {
    return startLive();
  }
  async function diagnoseSD() {
    // Chakshu-only operation 35: reads latched state without touching microSD.
    if (!capabilities.isChakshu(moduleInfo()))
      throw Error('Chakshu SD diagnostics require a connected Chakshu.');
    const answer = await camera().request(35);
    const detail = JSON.parse(new TextDecoder().decode(answer.bytes));
    if (typeof detail.sdReady !== 'boolean' ||
        !Number.isSafeInteger(detail.sdClockHz) ||
        typeof detail.sdMountStage !== 'string')
      throw Error('Invalid Chakshu SD diagnostic response.');
    return detail;
  }
  async function refreshSD() {
    if (root.SynapAppControls.recordingState().active)
      throw Error('Stop recording before checking the SD card.');
    // Explicit SD recovery must wake Odyssey C3 out of the PWA's 30-second
    // remote-standby state before firmware operation 14 is dispatched.
    forgetSDProbe();
    await root.SynapPowerLifecycle?.wakeForActivity?.();
    try {
      if (
        capabilities.hasMedia(moduleInfo()) &&
        (!capabilities.isChakshu(moduleInfo()) || moduleInfo()?.mediaFeatures & 8)
      )
        await operation(async (signal) => camera().request(14, 0, '', signal));
      else await root.SynapModules.run(1);
    } finally {
      await root.SynapModules?.refresh();
    }
  }
  function decodeWifi(reply) {
    const next = JSON.parse(new TextDecoder().decode(reply.bytes));
    if (next.active !== true) return null;
    if (
      !/^Chakshu-[A-F0-9]{4}$/.test(next.ssid) ||
      !/^[a-f0-9]{32}$/.test(next.password) ||
      !/^http:\/\/192\.168\.4\.1\/\?key=[a-f0-9]{32}$/.test(next.url)
    )
      throw Error('The private download network could not be verified.');
    return next;
  }
  async function pollWifi() {
    if (wifiPoll) return wifiPoll;
    wifiPoll = refreshWifi().finally(() => {
      wifiPoll = null;
    });
    return wifiPoll;
  }
  async function refreshWifi() {
    clearTimeout(wifiTimer);
    const expected = owner;
    const deviceId = connected()?.deviceId;
    try {
      if (wifi?.deviceId && deviceId !== wifi.deviceId) return;
      const next = decodeWifi(await camera().request(21));
      check(expected);
      if (connected()?.deviceId !== deviceId) return;
      wifi = next ? { ...next, deviceId } : null;
    } catch (_) {
      /* Keep the join details while the phone changes networks. */
    }
    if (expected !== owner) return;
    notify();
    if (wifi?.active && connected()) wifiTimer = setTimeout(pollWifi, 5000);
  }
  async function startWifi() {
    if (root.SynapAppControls.recordingState().active)
      throw Error('Stop recording before starting Wi-Fi downloads.');
    if (!(moduleInfo()?.mediaFeatures & 4))
      throw Error('Update Chakshu firmware for Wi-Fi downloads.');
    return operation(async (signal) => {
      if (!capabilities.ready(moduleInfo(), 'sd'))
        throw Error('Insert an SD card, then choose Check SD card.');
      const expected = owner;
      // Recover a session whose start reply was interrupted without creating a
      // second network or leaving the card locked behind a repeated start.
      const existing = decodeWifi(await camera().request(21, 0, '', signal));
      const next = existing || decodeWifi(await camera().request(20, 0, '', signal));
      check(expected);
      wifi = next ? { ...next, deviceId: connected()?.deviceId } : null;
      if (!wifi) throw Error('Wi-Fi downloads did not start.');
      notify();
      wifiTimer = setTimeout(pollWifi, 5000);
    });
  }
  async function stopWifi() {
    if (!wifi?.active) return;
    const expected = owner;
    await camera().request(22);
    check(expected);
    // The firmware closes any current download before releasing the SD lease.
    const deadline = Date.now() + 12000;
    do {
      await delay(200);
      await pollWifi();
      check(expected);
      if (!wifi?.active) return;
    } while (Date.now() < deadline);
    throw Error('Finishing the current download. Use Finish downloads on Chakshu’s download page.');
  }
  let offlineTimer, autoSyncTimer, autoSyncPromise;
  /*
   * Exactly one automatic catalogue probe is allowed per connection, whether
   * storage is ready or missing. GPIO21 is both SD chip-select and the XIAO's
   * active-low orange USER_LED, so redundant catalogues cause visible LED
   * flicker and unnecessary SPI power. A reconnect or explicit Check SD card
   * re-arms discovery. That is the contention that cost us the audio
   * transport once already.
   *
   * The probe is forgotten whenever the card could plausibly have changed: a
   * new connection, a different device, or an explicit Check SD card.
   */
  let sdProbe = { deviceId: '', attempted: false };
  let c3SdRetryCount = 0;
  function forgetSDProbe() {
    sdProbe = { deviceId: '', attempted: false };
    c3SdRetryCount = 0;
  }
  /** One automatic catalogue per BLE connection. Explicit Check SD can re-arm it. */
  function sdWorthCataloguing(deviceId) {
    if (sdProbe.attempted && sdProbe.deviceId === deviceId) return false;
    sdProbe = { deviceId, attempted: true };
    return true;
  }
  function schedulePendingSync(delayMs = 1200) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
    if (!owner || !connected() || !ready()) return;
    // The app marks only a pre-1445 Odyssey C3 connection as OTA recovery.
    // Suppress background SD traffic on that link, then automatically restore
    // normal C3 catalogue discovery once build 1445+ reconnects normally.
    if (root.document?.body?.dataset.otaRecovery === 'c3' ||
      root.document?.body?.dataset.otaCommitted === 'true' ||
      root.document?.body?.dataset.otaTransferring === 'true') return;
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      syncPendingSD().catch((e) => {
        if (owner) {
          error = e.message;
          notify();
        }
      });
    }, moduleInfo()?.id === 2 && !c3SdRetryCount ? Math.max(delayMs, 2200) : delayMs);
  }
  async function pollOffline() {
    clearTimeout(offlineTimer);
    const expected = owner;
    try {
      const response = await camera().request(9);
      check(expected);
      const state = JSON.parse(new TextDecoder().decode(response.bytes)),
        wasOffline = offline;
      offline = state.active;
      offlineStatus = state;
      if (state.error)
        error =
          state.error === 9
            ? 'The SD card could not keep up. The partial recording was kept.'
            : 'SD recording failed. Keep the card and check partial files.';
      root.dispatchEvent(new CustomEvent('synap-chakshu-offline', { detail: state }));
      notify();
    } catch (e) {
      if (owner !== expected) return;
      if (offline)
        error =
          'SD recording may still be running on Chakshu. It stops at the selected clip limit. Reconnect to check it.';
      notify();
    }
    if (offline && connected()) offlineTimer = setTimeout(pollOffline, 2000);
    else if (connected()) schedulePendingSync(300);
  }
  function rememberCatalogue(files, deviceId) {
    if (!Array.isArray(files)) throw Error('Invalid SD catalogue.');
    const previous = new Map(sdFiles.map((file) => [file.path, file])),
      raw = files.flatMap((file) => {
        const path = String(file?.path || ''), bytes = Number(file?.bytes);
        if (!SD_FILE_PATH.test(path) || !Number.isSafeInteger(bytes) || bytes < 0) return [];
        const syncable = file?.syncable !== false && bytes > 44,
          crc32 = Number(file?.crc32),
          pcmBytes = Number(file?.pcmBytes),
          part = Number(file?.part),
          take = /^[0-9a-f]{16}$/i.test(String(file?.take || '')) ? String(file.take).toLowerCase() : '';
        return [{
          path,
          bytes,
          syncable,
          issue: syncable ? '' : String(file?.issue || 'incomplete').slice(0, 32),
          describe: Boolean(file?.describe),
          ...(Number.isSafeInteger(crc32) && crc32 >= 0 && crc32 <= 0xffffffff ? { crc32 } : {}),
          ...(Number.isSafeInteger(pcmBytes) && pcmBytes >= 0 && pcmBytes + 44 === bytes ? { pcmBytes } : {}),
          ...(Number.isSafeInteger(part) && part >= 0 ? { part } : {}),
          ...(take ? { take } : {}),
          seenAt: previous.get(path)?.seenAt || new Date().toISOString(),
        }];
      }),
      // A video is one logical capture. Its matching WAV is a soundtrack
      // companion and must not appear as a second pending audio item.
      videoStems = new Set(
        raw.filter((file) => /\.mjpeg$/i.test(file.path)).map((file) => file.path.replace(/\.mjpeg$/i, '')),
      ),
      next = raw.filter(
        (file) => !/\.wav$/i.test(file.path) || !videoStems.has(file.path.replace(/\.wav$/i, '')),
      ),
      before = JSON.stringify([sdFilesDeviceId, sdFiles.map((file) => [file.path, file.bytes, file.syncable, file.issue, file.crc32 ?? null, file.take || '', file.part ?? null, Boolean(file.describe)])]),
      after = JSON.stringify([deviceId || '', next.map((file) => [file.path, file.bytes, file.syncable, file.issue, file.crc32 ?? null, file.take || '', file.part ?? null, Boolean(file.describe)])]);
    sdFiles = next;
    sdFilesDeviceId = deviceId || '';
    if (before !== after) {
      notify();
      root.dispatchEvent(new CustomEvent('synap-visual-library-updated'));
    }
    return sdFiles.slice();
  }
  async function catalogueNow(signal) {
    if (root.document?.body?.dataset.otaCommitted === 'true' && moduleInfo()?.id === 2)
      throw Object.assign(Error('Odyssey C3 firmware is committed and awaiting restart. SD operations are paused.'), {mediaCode:1});
    const deviceId = connected()?.deviceId || '';
    try {
      const files = await camera().catalogue(signal);
      return rememberCatalogue(files, deviceId);
    } catch (failure) {
      // Catalogue discovery is observational. It must never tear down a live
      // or previously healthy filesystem. Explicit Check SD is the only PWA
      // path allowed to send firmware operation 14.
      if (moduleInfo()?.id === 2) {
        const failedStage = Number(failure?.storage?.sdProbe ?? moduleInfo()?.sdProbeState);
        const failedState = Number(failure?.storage?.sdState ?? moduleInfo()?.sdDetectionState);
        if (failure?.mediaCode === 3 && failedState === 2 && failedStage === 2) {
          failure.message =
            'C3 SD card initialization or FAT mount failed. See connection diagnostics for the device error.';
        } else if (failure?.mediaCode === 3 && failedState === 2 &&
                   failedStage >= 40 && ![48, 52, 68].includes(failedStage)) {
          failure.message =
            'C3 SD access suspended after a recorder write/file fault; this does not mean the card is missing. Retain recordings; fully reset SD power and confirm a clean FAT mount before retrying.';
        } else if (failure?.mediaCode === 7 || failedStage === 4) {
          failure.message =
            'C3 SD filesystem access failed. Choose Check SD card to remount explicitly.';
        }
      }
      throw failure;
    }
  }

  async function catalogue() {
    return operation((signal) => catalogueNow(signal));
  }
  async function importAudio(blob, deviceId, scope, onBegin, localOnly = false) {
    const bytes = new Uint8Array(await blob.arrayBuffer()),
      view = new DataView(bytes.buffer);
    const text = (at, n) => new TextDecoder().decode(bytes.subarray(at, at + n));
    if (
      bytes.length < 44 ||
      text(0, 4) !== 'RIFF' ||
      text(8, 4) !== 'WAVE' ||
      text(12, 4) !== 'fmt ' ||
      view.getUint16(20, true) !== 1 ||
      view.getUint16(22, true) !== 1 ||
      view.getUint32(24, true) !== 16000 ||
      view.getUint16(34, true) !== 16 ||
      text(36, 4) !== 'data' ||
      view.getUint32(40, true) !== bytes.length - 44
    )
      throw Error('Use Chakshu’s complete mono 16 kHz PCM WAV file.');
    check(scope.owner);
    const journal = new root.DKAudioStore({
      ...root.SynapRecordingJournal.options(),
      metadata: () => ({
        ownerUid: scope.owner,
        // The journal stores 50 ms / 1600-byte frames. Its final imported
        // packet is zero-padded, but the original WAV's PCM length must survive.
        sourcePcmBytes: bytes.length - 44,
        rollingTranscription: true,
        transcriptionWindowSeconds: 30,
        uploadAudioProcessing: 'none',
      }),
    });
    const id = await journal.begin(
      localOnly
        ? 'Video soundtrack'
        : capabilities.isChakshu(moduleInfo())
          ? 'Chakshu audio'
          : 'Odyssey SD audio',
      { deviceId },
      { localOnly },
    );
    try {
      // Attach the visual before any sealed audio window can trigger transcription.
      await onBegin(id);
      for (let at = 44, sequence = 0; at < bytes.length; at += 1600) {
        check(scope.owner);
        const payload = new Uint8Array(1600);
        payload.set(bytes.subarray(at, Math.min(at + 1600, bytes.length)));
        journal.append(id, { sequence: sequence++, chunk: 0, total: 1, payload });
        if (sequence % 100 === 0) await journal.flush();
      }
      await journal.close(id);
      root.dispatchEvent(
        new CustomEvent('synap-recording-saved', {
          detail: { recordingId: id, source: 'chakshu-import' },
        }),
      );
      return id;
    } catch (e) {
      await journal.close(id, 'import-interrupted').catch(() => {});
      throw e;
    }
  }
  async function importFilesNow(files, deviceId = devices[0]?.deviceId, options = {}) {
    const autoDescribe = options.deferDescription !== true;
    const scope = requireAccess();
    let count = 0;
    for (const file of files) {
      if (!/\.(jpg|jpeg|mjpeg)$/i.test(file.name)) continue;
      check(scope.owner);
      if (file.size > MAX_VIDEO_BYTES) throw Error('Import camera files up to 32 MiB each.');
      const image = /\.jpe?g$/i.test(file.name),
        stem = file.name.replace(/\.[^.]+$/, ''),
        timingFile = files.find((f) => f.name === stem + '.json');
      const timing = timingFile ? JSON.parse(await timingFile.text()) : null,
        descriptionRequested = Boolean(image && timing?.schema === 1 && timing?.voice === 'describe');
      if (
        !image && timing &&
        (!Array.isArray(timing.frameTimesMs) ||
          timing.frameTimesMs.some(
            (t, i, a) => !Number.isFinite(t) || t < 0 || (i && t < a[i - 1]),
          ))
      )
        throw Error('Invalid video frame timeline.');
      const encoded = new Uint8Array(await file.arrayBuffer());
      if (!image && timing && timing.visualCrc32 !== undefined) {
        const claimed = timing.visualCrc32;
        if (!Number.isSafeInteger(claimed) || claimed < 0 || claimed > 0xffffffff)
          throw Error('Chakshu SD video checksum metadata is invalid. Preserve the original.');
        let crc = 0xffffffff;
        for (const byte of encoded) {
          crc ^= byte;
          for (let i = 0; i < 8; i++)
            crc = ((crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)) >>> 0;
        }
        if (((~crc) >>> 0) !== claimed)
          throw Error('Chakshu SD video checksum failed. The SD original is retained; do not delete.');
      }
      const frames = splitMJPEG(encoded, timing?.frameTimesMs);
      if (
        !image && timing &&
        (timing.frameTimesMs.length !== frames.length ||
          !Number.isFinite(timing.durationMs) ||
          timing.durationMs < frames.at(-1).atMs)
      )
        throw Error('The video and frame timeline do not match.');
      const audioFile = files.find((f) => f.name === stem + '.wav');
      if (audioFile?.size > MAX_VIDEO_BYTES) throw Error('Import audio files up to 32 MiB each.');
      const row = await scope.store.create({
        kind: image ? 'image' : 'video',
        deviceId,
        name: file.name,
        audioId: null,
        captureMode: 'import',
        localOnly: true,
        timingEstimated: !image && !timing,
        sourceName: file.name,
        descriptionRequested,
        descriptionPending: descriptionRequested,
        ...(!image &&
        timing &&
        Number.isInteger(timing.width) &&
        timing.width > 0 &&
        timing.width <= 2048 &&
        Number.isInteger(timing.height) &&
        timing.height > 0 &&
        timing.height <= 1536
          ? {
              sdCapture: {
                width: timing.width,
                height: timing.height,
                audioMs: timing.durationMs,
                frames: frames.length,
                droppedFrames:
                  Number.isSafeInteger(timing.droppedFrames) && timing.droppedFrames >= 0
                    ? timing.droppedFrames
                    : 0,
              },
            }
          : {}),
      });
      try {
        for (const frame of frames) {
          check(scope.owner);
          await scope.store.append(row.id, frame);
        }
        if (audioFile)
          await importAudio(
            audioFile,
            deviceId,
            scope,
            (audioId) => scope.store.patch(row.id, { audioId }),
            true,
          );
        await scope.store.patch(row.id, {
          state: 'saved',
          durationMs: timing?.durationMs || frames.at(-1).atMs,
        });
        // Do not roll back a verified local JPEG if vision/cloud processing
        // is unavailable. Preserve the image and mark a retryable request.
        if (descriptionRequested && autoDescribe) {
          try {
            await describeSavedPhoto(scope, row.id, frames[0].blob);
          } catch (error) {
            await scope.store.patch(row.id, {
              descriptionPending: true,
              descriptionError: String(error?.message || error).slice(0, 160),
            });
          }
        }
      } catch (e) {
        await scope.store.patch(row.id, { state: 'interrupted' });
        throw e;
      }
      count++;
    }
    for (const file of files) {
      if (
        !/\.wav$/i.test(file.name) ||
        files.some(
          (f) =>
            /\.(mjpeg|jpe?g)$/i.test(f.name) &&
            f.name.replace(/\.[^.]+$/, '') === file.name.replace(/\.wav$/i, ''),
        )
      )
        continue;
      const audioLimit = capabilities.isChakshu(moduleInfo()) ? MAX_VIDEO_BYTES : MAX_ODYSSEY_WAV_BYTES;
      if (file.size > audioLimit) throw Error('Recording exceeds this phone import limit. Keep the SD original.');
      await importAudio(file, deviceId, scope, async () => {});
      count++;
    }
    if (!count)
      throw Error('Select a JPEG photo or MJPEG video, with its matching WAV and JSON files.');
    notify();
    return count;
  }
  async function importSD(path, progress) {
    return operation(async (signal) => {
      const scope = requireAccess(),
        client = camera(),
        files = [];
      const deviceId = connected().deviceId;
      const add = async (name) => {
        const blob = await client.file(name, signal, progress);
        files.push(new File([blob], name.split('/').pop()));
      };
      await add(path);
      check(scope.owner);
      if (path.endsWith('.mjpeg') ||
          (capabilities.isChakshu(moduleInfo()) && path.endsWith('.jpg'))) {
        const companions = path.endsWith('.mjpeg') ? ['json', 'wav'] : ['json', 'wav'];
        for (const extension of companions) {
          try {
            await add(path.replace(/\.(mjpeg|jpg)$/i, '.' + extension));
          } catch (e) {
            if (!/SD file unavailable/.test(e.message)) throw e;
          }
        }
      }
      check(scope.owner);
      return importFilesNow(files, deviceId);
    });
  }
  async function moveSD(path, progress) {
    const verified = root.SynapChakshuV2?.moveSD;
    if (!verified)
      throw Error('Verified SD sync is still loading. Retry in a moment.');
    return verified(path, progress);
  }
  async function syncPendingSD() {
    if (autoSyncPromise) return autoSyncPromise;
    if (
      !owner ||
      !connected() ||
      !ready() ||
      working ||
      session ||
      offline ||
      wifi?.active ||
      root.SynapChakshuV2?.busy ||
      root.SynapAppControls?.recordingState?.().active ||
      root.document?.body?.dataset.otaCommitted === 'true' ||
      root.document?.body?.dataset.otaTransferring === 'true'
    )
      return 0;
    const expected = owner,
      deviceId = connected()?.deviceId,
      module = moduleInfo();
    if (!deviceId) return 0;
    // Request one observational catalogue even when SD is unavailable so the
    // device's mount and persisted recorder errors reach connection diagnostics.
    if (!sdWorthCataloguing(deviceId)) return 0;
    // Background sync is discovery-only. SD media remains on the device and is
    // represented in the shared Library until the user explicitly syncs it.
    // Sync verification never deletes the SD source; deleteSDItem() is the
    // separate, user-confirmed path for removing an SD copy.
    autoSyncPromise = (async () => {
      // Discovery is background work. Do not set the foreground
      // 'working' flag or reject a photo/video just because the SD inbox is
      // being refreshed; the transfer client still serializes BLE requests.
      let files;
      try {
        files = await catalogueNow();
      } finally {
        await root.SynapModules?.refresh?.().catch(() => {});
        // A verified SD mount can coexist with an offline recorder FAT-write
        // failure. Firmware op27 is a bounded READ-ONLY failure report, never a
        // remount or test write. Once per link, surface its first CMD24/CMD25
        // phase in existing app diagnostics, even when catalogue() returned [].
        const liveModule = moduleInfo();
        if (connected()?.deviceId === deviceId && liveModule?.id === 2 && Number(liveModule.sdProbeState) >= 40) {
          try {
            const report = await camera().request(27);
            const detail = JSON.parse(new TextDecoder().decode(report.bytes));
            check(expected);
            if (connected()?.deviceId === deviceId && detail && typeof detail === 'object') {
              root.dispatchEvent(new CustomEvent('synap-capture-diagnostic', {
                detail: { operation: 27, stage: 'offline-recorder-first-fault', deviceId, storage: detail },
              }));
            }
          } catch (diagnosticFailure) {
            // A failed observational diagnostic may not hide a readable
            // catalogue, remount storage, or turn off BLE connection.
            root.dispatchEvent(new CustomEvent('synap-capture-diagnostic', {
              detail: { operation: 27, stage: 'offline-recorder-report-unavailable',
                deviceId, message: String(diagnosticFailure?.message || diagnosticFailure) },
            }));
          }
        }
      }
      error = '';
      c3SdRetryCount = 0;
      check(expected);
      if (connected()?.deviceId !== deviceId) return 0;
      root.dispatchEvent(new CustomEvent('synap-chakshu-sd-pending', {
        detail: { deviceId, count: files.length, files: files.slice() },
      }));
      return files.length;
    })().catch((failure) => {
      // C3 can be mounting after BLE starts or finishing an offline take.
      // A first BUSY/NO_SD response must not permanently suppress discovery.
      // Chakshu retains its one-probe-per-link policy for battery/SD-CS safety.
      const sameDevice = connected()?.deviceId === deviceId;
      const c3 = moduleInfo()?.id === 2;
      const busyCard = failure?.mediaCode === 1 || /\bbusy\b/i.test(String(failure?.message || ''));
      const retryAllowed = busyCard && c3SdRetryCount < 8;
      if (sameDevice && c3 && retryAllowed) {
        c3SdRetryCount++;
        sdProbe = { deviceId, attempted: false };
        const retryMs = 15000;
        root.setTimeout(() => {
          if (connected()?.deviceId === deviceId && owner === expected &&
              root.document?.body?.dataset.otaTransferring !== 'true' &&
              !root.SynapAppControls?.recordingState?.().active)
            schedulePendingSync(0);
        }, retryMs);
      }
      throw failure;
    }).finally(() => {
      autoSyncPromise = null;
    });
    return autoSyncPromise;
  }
  const apiObject = {
    sync,
    photo,
    startLive,
    startVideo,
    setAudio,
    startOffline,
    refreshSD,
    diagnoseSD,
    startWifi,
    stopWifi,
    stop,
    describe,
    catalogue,
    importSD,
    moveSD,
    syncPendingSD,
    importFiles: (files, deviceId, options) => operation(() => importFilesNow(files, deviceId, options)),
    pollOffline,
    get state() {
      return {
        transferProgress,
        owner,
        available: ready(),
        connected: Boolean(connected()),
        connectionStatus: connectionStatus(),
        cameraReady: capabilities.canCapture(moduleInfo(), 'photo'),
        videoReady: capabilities.canCapture(moduleInfo(), 'video'),
        // Connected capture never writes new media to SD. This flag is retained
        // for cached callers but deliberately false while the app owns BLE.
        offlineReady: false,
        sdProfilesSupported: Boolean(moduleInfo()?.mediaFeatures & 16),
        storageReady: capabilities.hasMedia(moduleInfo()) && capabilities.ready(moduleInfo(), 'sd'),
        sdFiles: sdFiles.slice(),
        sdFilesDeviceId,
        sdPendingCount: sdFiles.length,
        mediaSupported: capabilities.hasMedia(moduleInfo()),
        voiceSupported: false,
        devices,
        error,
        working,
        offline,
        offlineStatus,
        wifi,
        wifiSupported: Boolean(moduleInfo()?.id === 3 && (moduleInfo()?.mediaFeatures & 4)),
        sdVideoPreferred: false,
        session: session ? { id: session.id, phase: session.phase } : null,
      };
    },
    get store() {
      return store;
    },
    get busy() {
      return working || offline || Boolean(session) || Boolean(wifi?.active);
    },
  };
  root.SynapChakshu = apiObject;
  root.addEventListener('synap-device-identified', sync);
  root.addEventListener('synap-module-changed', () => {
    const next = connected();
    const deviceId = root.SynapDevices?.connection?.deviceId;
    if (sdFilesDeviceId && deviceId && sdFilesDeviceId !== deviceId) {
      sdFiles = [];
      sdFilesDeviceId = '';
      root.dispatchEvent(new CustomEvent('synap-visual-library-updated'));
    }
    if (wifi?.deviceId && deviceId && wifi.deviceId !== deviceId) {
      wifi = null;
      clearTimeout(wifiTimer);
    }
    if (
      next?.deviceId &&
      (next !== associatedConnection || !devices.some((d) => d.deviceId === next.deviceId))
    ) {
      associatedConnection = next;
      sync();
    }
    if (next && wifi?.active && !working) pollWifi();
    if (next && !wifi?.active) schedulePendingSync(1200);
    notify();
  });
  root.addEventListener('synap-gatt-disconnected', () => {
    context = null;
    transfer = null;
    // The card may be swapped, seated or simply mount cleanly on the next boot.
    forgetSDProbe();
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
    session?.controller.abort();
    notify();
  });
  root.addEventListener('synap-chakshu-media-pending', () => {
    pollOffline();
    schedulePendingSync(1200);
  });
  root.addEventListener('online', sync);
  root.SynapAuth?.onChange(sync);
  sync();
})(globalThis);
