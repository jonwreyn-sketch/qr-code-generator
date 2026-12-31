// Browser-only UbiBot View Channel integration. No shared credentials or feed history.
(() => {
  'use strict';
  const el = id => document.getElementById('indoor-' + id);
  const form = el('form'), grid = el('grid'), setup = el('setup'), view = el('view');
  const name = el('name'), key = el('key'), channel = el('channel'), remember = el('remember');
  const sensors = new Map();
  const interval = 5 * 60_000;
  const validID = id => /^[1-9][0-9]{0,18}$/.test(id);
  const validKey = value => /^[a-zA-Z0-9._~-]{8,160}$/.test(value);
  // Copying from a narrow console table can introduce whitespace or invisible
  // direction marks. Keep key case and punctuation exactly as supplied.
  const clean = value => value.replace(/[\s\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu, '');
  const readID = value => clean(value).replace(/^channelid[:=]/i, '').replace(/^0+(?=\d)/, '');
  const readKey = value => clean(value).replace(/^read(?:api)?key[:=]/i, '');
  let editing = null, saving = false, loaded = false, checking = false;
  const active = () => !view.hidden && !document.hidden;

  // A browser-local, non-exportable key protects the stored bytes. Anyone using
  // this profile can still use saved connections, so persistence is opt-in.
  let opening;
  function database() {
    return opening ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('weather.indoor.v1', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('sensors');
      req.onsuccess = () => resolve(req.result);
      req.onerror = req.onblocked = () => reject(new Error());
    });
  }
  async function stored(mode, run) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sensors', mode);
      const req = run(tx.objectStore('sensors'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(new Error());
    });
  }
  const forget = id => stored('readwrite', db => db.delete(id));
  async function persist({id, label, token}) {
    const secret = await crypto.subtle.generateKey({name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify({id, label, token}));
    const box = await crypto.subtle.encrypt({name:'AES-GCM', iv}, secret, data);
    await stored('readwrite', db => db.put({id, secret, iv, box}, id));
  }
  async function restore() {
    try {
      const saved = await stored('readonly', db => db.getAll());
      for (const {id, secret, iv, box} of saved) {
        try {
          const bytes = await crypto.subtle.decrypt({name:'AES-GCM', iv}, secret, box);
          const item = JSON.parse(new TextDecoder().decode(bytes));
          if (item.id !== id || !validID(id) || !validKey(item.token) || typeof item.label !== 'string') throw Error();
          sensors.set(id, {...item, saved:true});
        } catch {
          if (validID(id)) sensors.set(id, {id, label:'Channel ' + id, saved:true, problem:'Re-enter your read key or remove this sensor.'});
        }
      }
    } catch {
      remember.disabled = true;
      remember.dataset.unavailable = "true";
      el('privacy').textContent = 'Browser storage is unavailable. Keys go directly to UbiBot and are forgotten on reload.';
    }
    loaded = true;
    updateView();
  }

  // UbiBot can return JSON-encoded strings for last_values. Ignore all other
  // channel data, including location, network info, and any returned keys.
  function asObject(value) {
    if (typeof value === 'string') {
      try { return JSON.parse(value) || {}; } catch { return {}; }
    }
    return value && typeof value === 'object' ? value : {};
  }
  function timestamp(value) {
    if (!value) return null;
    let t = Number(value);
    if (!Number.isFinite(t)) t = Date.parse(value);
    if (t < 1e11) t *= 1000;
    return Number.isFinite(t) && t > 0 && t < 8.64e15 ? t : null;
  }
  function measurement(data, min, max) {
    const raw = data?.value;
    if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) return null;
    return {value, at:timestamp(data.created_at)};
  }
  class ConnectionError extends Error {
    constructor(message, ref, field = null) {
      super(message + ' (' + ref + ')');
      this.field = field;
    }
  }
  const problemText = err => err instanceof ConnectionError ? err.message :
    'Couldn’t reach UbiBot. Check your connection and try again. (NETWORK)';

  // Never copy the API response, URL, or error description into the page.
  // Only locally defined categories and the numeric HTTP status are safe to show.
  function rejected(status, body) {
    const code = String(body?.errorCode || body?.error_code || '').trim().toLowerCase();
    const error = (type, message, field) => new ConnectionError(message, type + '-' + status, field);
    if (status === 429 || ['request_too_fast','over_limit','too_many_requests'].includes(code)) {
      return error('LIMIT', 'UbiBot’s request limit was reached. Wait a few minutes and try again.');
    }
    if (code === 'invalid_channel_id' || code === 'channel_not_found') {
      return error('ID', 'UbiBot couldn’t find that Channel ID. Copy the number above Serial Number in Data Warehouse.', channel);
    }
    if (code === 'invalid_read_key' || code === 'invalid_api_key') {
      return error(code === 'invalid_read_key' ? 'READ' : 'KEY',
        'UbiBot rejected the key for this channel. Copy a full key from Read API Key, or create a new read key for this sensor.', key);
    }
    if (code === 'permission_denied_force_log_off') {
      return error('LOGIN', 'UbiBot rejected the credentials. Sign in to the console again and copy a current read key for this sensor.', key);
    }
    if (code === 'account_require_verify') {
      return error('VERIFY', 'UbiBot needs account verification. Sign in to the console to finish activation.');
    }
    if (code === 'low_balance') {
      return error('PLAN', 'UbiBot returned a balance warning for this request. Check the channel plan before changing any keys.');
    }
    if (code === 'invalid_format' || code === 'missing_data') {
      return error('REQUEST', 'UbiBot reported a missing or incorrectly formatted input. Paste just the Channel ID and the full read key.');
    }
    if (status === 403 && !body) {
      return error('BLOCKED', 'The request was blocked without a UbiBot error message. Try again on a different network.');
    }
    if (status === 401 || status === 403 || code === 'permission_denied') {
      return error('ACCESS', 'UbiBot denied access. Check that this channel has an active read key and that your account can access it.');
    }
    if (status === 404) return error('PATH', 'The UbiBot address was unavailable. Try again later.');
    if (status >= 500) return error('SERVICE', 'UbiBot is temporarily unavailable. Please try again later.');
    return error('RESPONSE', 'UbiBot returned an unexpected response. Try again, then share only the error code if it continues.');
  }

  function decodeChannel(data, id) {
    // A single-channel request can return "channel" or a "channels" list.
    // Always match by ID, even if the response contains only one device.
    const candidates = [data?.channel, data?.channels].flat().filter(c => c && typeof c === 'object');
    if (!candidates.some(c => c.channel_id != null)) {
      throw new ConnectionError('UbiBot did not return an identifiable sensor.', 'FORMAT');
    }
    const record = candidates.find(c => String(c.channel_id).trim() === id);
    if (!record) throw new ConnectionError('UbiBot returned a different sensor. Check the Channel ID.', 'MISMATCH', channel);
    const values = asObject(record.last_values);
    const temperature = measurement(values.field1, -100, 150);
    const humidity = measurement(values.field2, 0, 100);
    if (!temperature && !humidity) {
      throw new ConnectionError('No temperature or humidity reading yet. Sync the sensor in UbiBot, then try again.', 'NO-DATA');
    }
    return {temperature, humidity, sync:timestamp(record.last_entry_date), net:String(record.net)};
  }
  async function readSensor({id, token}) {
    if (!validID(id)) throw new ConnectionError('Enter a numeric Channel ID.', 'ID', channel);
    if (!validKey(token)) throw new ConnectionError('Paste the full Read API Key.', 'KEY', key);
    const url = new URL('https://webapi.ubibot.com/channels/' + id);
    url.searchParams.set('api_key', token);
    const controller = new AbortController();
    const limit = setTimeout(() => controller.abort(), 14000);
    try {
      const reply = await fetch(url, {
        signal:controller.signal, credentials:'omit', cache:'no-store', mode:'cors',
        referrerPolicy:'no-referrer', redirect:'error'
      });
      const data = await reply.json().catch(() => null);
      if (!reply.ok || !data || (data.result != null && data.result !== 'success') || (data.result == null && (data.errorCode || data.error_code))) {
        throw rejected(reply.status, data);
      }
      return decodeChannel(data, id);
    } catch (err) {
      if (controller.signal.aborted) throw new ConnectionError('UbiBot took too long to respond. Try again.', 'TIMEOUT');
      throw err;
    } finally { clearTimeout(limit); }
  }

  const dateFormat = new Intl.DateTimeFormat('en-CA', {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
  const old = t => !t || Date.now() - t > 30 * 60000 || t > Date.now() + 5 * 60000;
  function status(sensor) {
    const r = sensor.reading;
    if (sensor.problem) return ['Update failed','warn'];
    if (!r) return [sensor.busy ? 'Checking…' : 'Waiting',''];
    if (r.net === '0') return ['Offline','warn'];
    if (!navigator.onLine) return ['Browser offline','warn'];
    if ([r.temperature,r.humidity].some(v => v && !v.at)) return ['Time unknown','warn'];
    if ([r.temperature,r.humidity].some(v => v && old(v.at))) return ['Check reading time','warn'];
    if (!r.temperature || !r.humidity) return ['Partial reading','warn'];
    if (r.net === '1') return ['Online','good'];
    return [r.net === '-1' ? 'Manual upload' : 'Last reported',''];
  }
  function element(parent, tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }
  function renderReading(parent, label, reading, unit) {
    const column = element(parent, 'div');
    element(column, 'span', '', label);
    element(column, 'strong', '', reading ? Number(reading.value.toFixed(1)) + unit : '—');
    const time = element(column, 'time', '', reading?.at ? dateFormat.format(reading.at) : reading ? 'Time unavailable' : 'No reading');
    if (reading?.at) time.dateTime = new Date(reading.at).toISOString();
    time.dataset.old = String(!!reading && old(reading.at));
  }
  function draw(sensor) {
    if (!sensor.card) {
      sensor.card = element(grid, 'article', 'in-card');
      const top = element(sensor.card, 'div', 'in-card-top');
      element(top, 'h3', '', sensor.label);
      const edit = element(top, 'button', 'in-edit', 'Edit');
      edit.type = 'button';
      edit.setAttribute('aria-label','Edit ' + sensor.label);
      edit.onclick = () => { if (!saving) startForm(sensor); };
      element(sensor.card, 'div', 'in-measurements');
      element(sensor.card, 'div', 'in-card-bottom');
      element(sensor.card, 'p', 'in-problem');
    }
    const card = sensor.card;
    const metrics = card.querySelector('.in-measurements');
    metrics.replaceChildren();
    renderReading(metrics, 'Temperature', sensor.reading?.temperature, '°C');
    renderReading(metrics, 'Humidity', sensor.reading?.humidity, '%');
    const strip = card.querySelector('.in-card-bottom');
    strip.replaceChildren();
    const [message, tone] = status(sensor);
    const state = element(strip, 'span', 'in-state', message);
    state.dataset.tone = tone;
    if (sensor.reading?.sync) state.title = 'Last UbiBot sync ' + dateFormat.format(sensor.reading.sync);
    element(strip, 'span', '', sensor.saved ? 'Saved on this browser' : 'Until reload');
    card.querySelector('.in-problem').textContent = sensor.problem || '';
  }
  function summary() {
    const count = sensors.size;
    const checked = Math.max(0, ...Array.from(sensors.values(), item => item.checked || 0));
    const last = checked ? ' · Last check ' + new Date(checked).toLocaleTimeString('en-CA', {hour:'numeric',minute:'2-digit'}) : '';
    el('tools').hidden = el('note').hidden = !count;
    el('summary').textContent = count + (count === 1 ? ' sensor' : ' sensors') + ' · UbiBot' + (checking ? ' · Checking…' : last);
    el('refresh').disabled = checking;
    el('refresh').setAttribute('aria-busy', String(checking));
    el('add').disabled = !setup.hidden;
  }
  function drawList() {
    grid.replaceChildren();
    for (const sensor of sensors.values()) {
      sensor.card = null;
      draw(sensor);
    }
    summary();
  }
  async function refresh(manual = false) {
    if (!active() || !loaded || checking || !sensors.size) return;
    const due = [...sensors.values()].filter(sensor =>
      sensor.token && Date.now() - (sensor.checked || 0) >= (manual ? 60000 : interval));
    if (!due.length) {
      if (manual) el('notice').textContent = 'Checked within the last minute. Try again shortly.';
      return;
    }
    el('notice').textContent = '';
    checking = true;
    summary();
    for (const [i, sensor] of due.entries()) {
      if (!active()) break;
      if (i) await new Promise(resolve => setTimeout(resolve, 1100));
      if (!active() || sensors.get(sensor.id) !== sensor) continue;
      sensor.busy = true;
      sensor.checked = Date.now();
      draw(sensor);
      try {
        sensor.reading = await readSensor(sensor);
        sensor.problem = '';
      } catch (err) {
        sensor.problem = problemText(err);
      } finally {
        sensor.busy = false;
        if (sensors.get(sensor.id) === sensor) draw(sensor);
      }
    }
    checking = false;
    summary();
  }

  function resetForm() {
    editing = null;
    form.reset();
    key.value = '';
    el('length').textContent = '';
    for (const input of [key, channel, name]) input.removeAttribute('aria-invalid');
    el('error').textContent = '';
    setup.hidden = true;
  }
  function startForm(sensor = null, focus = true) {
    resetForm();
    editing = sensor;
    name.value = sensor?.label || '';
    channel.value = sensor?.id || '';
    channel.readOnly = Boolean(sensor);
    remember.checked = Boolean(sensor?.saved);
    key.required = !sensor?.token;
    key.placeholder = key.required ? 'Paste the read-only key' : 'Leave blank to keep the current key';
    el('title').textContent = sensor ? 'Edit sensor' : 'Connect a sensor';
    el('save').textContent = sensor ? 'Save changes' : 'Connect sensor';
    el('cancel').hidden = !sensors.size;
    el('remove').hidden = !sensor;
    el('notice').textContent = '';
    setup.hidden = false;
    summary();
    if (focus) {
      setup.scrollIntoView({block:'nearest'});
      name.focus({preventScroll:true});
    }
  }
  function formError(message, input) {
    el('error').textContent = message;
    if (input) {
      input.setAttribute('aria-invalid','true');
      input.focus();
    }
  }
  function busy(value) {
    saving = value;
    for (const control of form.elements) {
      if (control !== remember || !control.dataset.unavailable) control.disabled = value;
    }
    el('save').textContent = value ? 'Checking…' : editing ? 'Save changes' : 'Connect sensor';
    form.setAttribute('aria-busy', String(value));
  }
  function finish() {
    resetForm();
    drawList();
    if (!sensors.size) startForm(null, false);
    else if (active()) el('add').focus({preventScroll:true});
  }

  form.addEventListener('input', event => {
    event.target.removeAttribute('aria-invalid');
    el('error').textContent = '';
    if (event.target === key) {
      const n = readKey(key.value).length;
      el('length').textContent = n ? n + ' characters' : '';
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving) return;
    el('error').textContent = '';
    for (const input of [channel, key, name]) input.removeAttribute('aria-invalid');
    const id = readID(channel.value);
    const token = key.value ? readKey(key.value) : (editing?.token || '');
    if (!validID(id)) return formError('Enter a numeric Channel ID from UbiBot.', channel);
    if (editing && id !== editing.id) return formError('Add a new sensor to change the Channel ID.', channel);
    if (!editing && sensors.has(id)) return formError('This sensor is already connected. Edit it to update the key or room name.', channel);
    if (/[*•…]/.test(token) || token.includes('...')) {
      return formError('The key looks masked or incomplete. Copy the full Read API Key using the console’s copy button.', key);
    }
    if (!validKey(token)) return formError('Paste only the Read API Key from this sensor’s API Keys tab.', key);
    const label = name.value.trim() || 'Channel ' + id;
    if (label.includes(token)) return formError('Use a room name without the API key.', name);
    const sensor = {id, token, label, saved:remember.checked};
    busy(true);
    try {
      if (editing && token === editing.token && editing.reading && !editing.problem) {
        sensor.reading = editing.reading;
        sensor.checked = editing.checked;
      } else {
        sensor.reading = await readSensor(sensor);
        sensor.checked = Date.now();
      }
      try {
        if (sensor.saved) await persist(sensor);
        else if (editing?.saved) await forget(id);
      } catch {
        formError(sensor.saved ? 'Couldn’t save on this browser. Uncheck Remember to connect until reload.' :
          'Couldn’t remove the saved connection. Check browser storage settings and try again.');
        return;
      }
      sensors.set(id, sensor);
      finish();
    } catch (err) {
      formError(problemText(err));
      if (err instanceof ConnectionError && err.field) err.field.setAttribute('aria-invalid','true');
    } finally {
      busy(false);
      if (view.hidden) resetForm();
    }
  });
  el('remove').onclick = async () => {
    if (saving || !editing || !confirm('Remove this sensor from this browser? Its UbiBot data will be unchanged.')) return;
    busy(true);
    try {
      if (editing.saved) await forget(editing.id);
      sensors.delete(editing.id);
      finish();
    } catch {
      formError('Couldn’t remove the saved connection. Check browser storage settings and try again.');
    } finally { busy(false); }
  };
  el('cancel').onclick = () => { if (!saving) finish(); };
  el('add').onclick = () => startForm();
  el('refresh').onclick = () => refresh(true);

  function updateView() {
    const indoor = location.hash === '#indoor';
    view.hidden = !indoor;
    document.getElementById('outdoor-view').hidden = indoor;
    document.getElementById('search').hidden = indoor;
    const forecastLink = document.getElementById('forecast-open');
    (indoor ? el('open') : forecastLink).setAttribute('aria-current', 'page');
    (indoor ? forecastLink : el('open')).removeAttribute('aria-current');
    if (!indoor) {
      if (!saving) resetForm();
      return;
    }
    if (!loaded || saving) return;
    if (!sensors.size) startForm(null, false);
    drawList();
    refresh();
  }
  window.addEventListener('hashchange', updateView);
  function tick() {
    if (!active() || !loaded) return;
    for (const sensor of sensors.values()) draw(sensor);
    refresh();
  }
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('pageshow', tick);
  window.addEventListener('online', tick);
  window.addEventListener('offline', tick);
  setInterval(tick, 15000);
  document.querySelector('.weather-mode').hidden = false;
  updateView();
  restore();
})();
