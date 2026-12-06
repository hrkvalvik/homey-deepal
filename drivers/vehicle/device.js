'use strict';

const Homey = require('homey');
const DeepalClient = require('../../lib/DeepalClient');

const { DeepalAuthError } = DeepalClient.errors;
const { FLASH_HONK } = DeepalClient;

// Limits taken from the Home Assistant integration (const.py) to protect the 12 V battery.
const WAKE_STALE_AFTER_S = 120;
const WAKE_COOLDOWN_MS = 5 * 60 * 1000;
const WAKE_REPORT_TIMEOUT_MS = 60 * 1000;
const WAKE_BEFORE_COMMAND_TIMEOUT_MS = 30 * 1000;
// The car runs a physical cycle; repeating sooner is rejected by the vehicle.
const ACTION_COOLDOWN_MS = { flash: 30000, horn: 6000, flashAndHorn: 30000 };

const TIRE_CAPABILITIES = {
  frontLeft: 'deepal_tire_pressure.front_left',
  frontRight: 'deepal_tire_pressure.front_right',
  rearLeft: 'deepal_tire_pressure.rear_left',
  rearRight: 'deepal_tire_pressure.rear_right',
};
const TIRE_ALARM_CAPABILITY = 'deepal_warning.tire_pressure';
// Up to 0.3.2 the warning lights were Homey alarms (alarm_generic.*), whose
// automatic Flow cards all read "Generic alarm"; they are moved on init.
const OLD_WARNING_PREFIX = 'alarm_generic.';
const WARNING_PREFIX = 'deepal_warning.';
const SEAT_CAPABILITIES = { driver: 'deepal_seat_heat.driver', passenger: 'deepal_seat_heat.passenger' };
const STEERING_CAPABILITY = 'deepal_steering_wheel_heat';
// After a confirmed change the car can keep reporting the old value for a while;
// reports that disagree are ignored for this long.
const COMMAND_HOLD_MS = 3 * 60 * 1000;

// Live connection: a full MQTT read still happens this often, live reports fill the gaps.
const LIVE_FULL_READ_MS = 30 * 60 * 1000;
// Live reports arrive in bursts while the car is awake; apply them together.
const LIVE_APPLY_DELAY_MS = 2000;
const EVENT_LOG_ENTRIES = 30;
const EVENT_TEXT_MAX = 1500;
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
// Events the S05 is known to send. Others show their code until named here.
const CAR_EVENTS = {
  VehChrgDchaStsinfDisRep: { en: 'Charging status notice', no: 'Ladestatusvarsel' },
  AbnNotSleepEvent: { en: 'A control unit did not go to sleep', no: 'En styreenhet sovnet ikke' },
};
// Sent once per control unit within seconds; one log entry and Flow per burst.
const BURST_EVENTS = new Set(['AbnNotSleepEvent']);
const BURST_WINDOW_MS = 60 * 1000;
// The car's condition services; anything else on the live connection is logged as an event.
const CONDITION_SERVICES = new Set(['car_condition', 'BDC_Service', 'BMS_Service', 'OBC_Service', 'THU_Service', 'troubleDiagonotics']);
// Timestamps that change in every report; left out when comparing messages.
const TIMESTAMP_KEYS = new Set(['latestDate', 'lastUpdatedTime', 'dt', 'ts']);
// Identifiers kept out of the event log and Flow tokens.
const PRIVATE_KEYS = /^(vin|uid|cid|ruid|did|userId|carId|deviceId|lat|lon|lng|latitude|longitude)$/i;

// Only S05 (MQTT) cars report these, so they are added the first time a value arrives.
const WARNING_LIGHTS = [
  { key: 'battery12v', capability: 'deepal_warning.battery_12v', title: { en: '12 V battery warning', no: '12 V-batterivarsel' } },
  { key: 'abs', capability: 'deepal_warning.abs', title: { en: 'ABS warning', no: 'ABS-varsel' } },
  { key: 'brake', capability: 'deepal_warning.brake', title: { en: 'Brake warning', no: 'Bremsevarsel' } },
  { key: 'brakeFluid', capability: 'deepal_warning.brake_fluid', title: { en: 'Brake fluid warning', no: 'Bremsevæskevarsel' } },
  { key: 'eps', capability: 'deepal_warning.power_steering', title: { en: 'Power steering warning', no: 'Servostyringsvarsel' } },
  { key: 'powerLimit', capability: 'deepal_warning.power_limit', title: { en: 'Power limit warning', no: 'Varsel om effektbegrensning' } },
  { key: 'powerSystem', capability: 'deepal_warning.power_system', title: { en: 'Power system warning', no: 'Varsel om kraftsystem' } },
  { key: 'tractionBatteryLow', capability: 'deepal_warning.traction_battery_low', title: { en: 'Traction battery low', no: 'Lavt nivå på traksjonsbatteri' } },
  { key: 'keyBatteryLow', capability: 'deepal_warning.key_battery', title: { en: 'Key fob battery low', no: 'Lavt batteri i nøkkelen' } },
];

/**
 * Homey builds the "… for [duration]" Flow cards of on/off values from these
 * history labels, so each light gets its own ("ABS warning on") instead of
 * the shared "Warning light on".
 */
function warningLightOptions(title) {
  return {
    title,
    insightsTitleTrue: { en: `${title.en} on`, no: `${title.no} på` },
    insightsTitleFalse: { en: `${title.en} off`, no: `${title.no} av` },
  };
}

// The named Flow cards: Homey's own cards for these sub-capabilities all read
// "Generic alarm" / "Contact alarm", so each gets an id the dropdowns use.
const OPENINGS = {
  doors: { capability: 'alarm_contact.doors', title: { en: 'Doors / hood', no: 'Dører / panser' } },
  trunk: { capability: 'alarm_contact.trunk', title: { en: 'Trunk', no: 'Bagasjerom' } },
  windows: { capability: 'alarm_contact.windows', title: { en: 'Windows', no: 'Vinduer' } },
};
const LIGHTS = {
  tire_pressure: { capability: TIRE_ALARM_CAPABILITY, title: { en: 'Tire pressure warning', no: 'Dekktrykkvarsel' } },
  ...Object.fromEntries(WARNING_LIGHTS.map(({ capability, title }) => [capability.replace(WARNING_PREFIX, ''), { capability, title }])),
};

class VehicleDevice extends Homey.Device {

  async onInit() {
    this.condition = null;
    this.lastWakeAt = 0;
    this.lastActionAt = {};
    this.polling = false;
    this.holds = {};
    this.stopListener = null;
    this.lastFullReadAt = 0;

    await this._migrateWarningLights();

    // Cars paired with an older version lack these capabilities.
    for (const capability of [
      ...Object.values(TIRE_CAPABILITIES), TIRE_ALARM_CAPABILITY, ...Object.values(SEAT_CAPABILITIES), STEERING_CAPABILITY,
    ]) {
      if (!this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
    }
    await this.setCapabilityOptions(SEAT_CAPABILITIES.driver, { title: { en: 'Driver seat heating', no: 'Setevarme fører' } }).catch(this.error);
    await this.setCapabilityOptions(SEAT_CAPABILITIES.passenger, { title: { en: 'Passenger seat heating', no: 'Setevarme passasjer' } }).catch(this.error);
    // Options stored on devices paired earlier lack the translated titles from the manifest.
    for (const [capability, options] of Object.entries(this.driver.manifest.capabilitiesOptions || {})) {
      if (options.title && this.hasCapability(capability)) {
        const labels = Object.fromEntries(['title', 'insightsTitleTrue', 'insightsTitleFalse']
          .filter(key => options[key]).map(key => [key, options[key]]));
        await this.setCapabilityOptions(capability, labels).catch(this.error);
      }
    }
    for (const { capability, title } of WARNING_LIGHTS) {
      if (this.hasCapability(capability)) await this.setCapabilityOptions(capability, warningLightOptions(title)).catch(this.error);
    }
    this.warningLightTrigger = this.homey.flow.getDeviceTriggerCard('warning_light_on');
    this.carMessageTrigger = this.homey.flow.getDeviceTriggerCard('car_message_received');
    this.carEventTrigger = this.homey.flow.getDeviceTriggerCard('car_event_received');
    this.namedTriggers = Object.fromEntries(['opening_opened', 'opening_closed', 'warning_light_turned_on', 'warning_light_turned_off']
      .map(id => [id, this.homey.flow.getDeviceTriggerCard(id)]));

    this.registerCapabilityListener('locked', value => this._runCommand(
      client => client.setLocked(this.vehicleId, value), { pin: true },
    ));
    this.registerCapabilityListener('deepal_climate', value => this._setClimate(value, this.getCapabilityValue('target_temperature')));
    this.registerCapabilityListener('target_temperature', async value => {
      if (this.getCapabilityValue('deepal_climate')) await this._setClimate(true, value);
    });
    this.registerCapabilityListener(SEAT_CAPABILITIES.driver, value => this._setSeatHeat({ driver: Number(value) }));
    this.registerCapabilityListener(SEAT_CAPABILITIES.passenger, value => this._setSeatHeat({ passenger: Number(value) }));
    this.registerCapabilityListener(STEERING_CAPABILITY, value => this._setSteeringWheelHeat(value));

    this._schedulePolling();
    this.homey.setTimeout(() => this.poll(), 2000);
    this.homey.setTimeout(() => this._updateListener(), 10000);
  }

  /** Replace the alarm_generic.* warning lights of cars paired before 0.3.3, keeping their values. */
  async _migrateWarningLights() {
    for (const capability of this.getCapabilities()) {
      if (!capability.startsWith(OLD_WARNING_PREFIX)) continue;
      const replacement = WARNING_PREFIX + capability.slice(OLD_WARNING_PREFIX.length);
      const value = this.getCapabilityValue(capability);
      try {
        if (!this.hasCapability(replacement)) await this.addCapability(replacement);
        if (typeof value === 'boolean') await this.setCapabilityValue(replacement, value);
        await this.removeCapability(capability);
        this.log('Moved', capability, 'to', replacement);
      } catch (err) {
        this.error('Warning light migration', capability, err.message);
      }
    }
  }

  get vehicleId() {
    return this.getData().id;
  }

  get isMqttVehicle() {
    return DeepalClient.isMqttVehicle(this.getStoreValue('protocolType'));
  }

  _client() {
    const client = this.homey.app.getClient();
    client.controlPin = this.getSetting('control_pin') || null;
    return client;
  }

  _schedulePolling() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    const minutes = Math.max(2, Number(this.getSetting('poll_interval')) || 5);
    this.pollTimer = this.homey.setInterval(() => this.poll(), minutes * 60 * 1000);
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('control_pin') && newSettings.control_pin) {
      if (!/^\d{6}$/.test(newSettings.control_pin)) throw new Error(this.homey.__('errors.pin_format'));
      // Verified against the account so a wrong PIN is rejected instead of stored.
      await this.homey.app.getClient().verifyControlPin(newSettings.control_pin);
    }
    if (changedKeys.includes('poll_interval')) {
      this.homey.setTimeout(() => this._schedulePolling(), 0);
    }
    if (changedKeys.includes('live_connection')) {
      this.homey.setTimeout(() => this._updateListener(), 0);
    }
  }

  async onDeleted() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this._stopListener();
  }

  async onUninit() {
    this._stopListener();
  }

  // --- Telemetry -----------------------------------------------------------------

  /** Periodic poll. Never wakes the car. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const client = this._client();
      let condition = null;
      if (this.isMqttVehicle && Date.now() - this.lastFullReadAt < LIVE_FULL_READ_MS) {
        condition = client.getLiveCondition(this.vehicleId);
      }
      if (this.isMqttVehicle && !condition) {
        try {
          condition = await client.getMqttCondition(this.vehicleId);
          this.lastFullReadAt = Date.now();
        } catch (err) {
          this.log('MQTT condition unavailable, using REST snapshot:', err.message);
        }
      }
      if (condition) await this._overlayComfort(client, condition);
      else condition = await client.getRestCondition(this.vehicleId);
      await this._applyCondition(condition);
      if (!this.getAvailable()) await this.setAvailable();
    } catch (err) {
      await this._handleError(err);
    } finally {
      this.polling = false;
    }
  }

  /**
   * The S05's MQTT report has no trustworthy steering wheel state and sleeping
   * seat modules report nothing, so take those from the server's condition:
   * the steering wheel whenever it is reported, the seats when that report is
   * not older than the MQTT one.
   */
  async _overlayComfort(client, condition) {
    let rest;
    try {
      rest = await client.getRestCondition(this.vehicleId);
    } catch (err) {
      this.log('Comfort overlay unavailable:', err.message);
      return;
    }
    if (rest.steeringWheelHeat !== null) condition.steeringWheelHeat = rest.steeringWheelHeat;
    const restIsOlder = condition.lastUpdated && rest.lastUpdated && rest.lastUpdated < condition.lastUpdated;
    if (!restIsOlder) {
      for (const seat of Object.keys(SEAT_CAPABILITIES)) {
        if (rest.seatHeat[seat] !== null) condition.seatHeat[seat] = rest.seatHeat[seat];
      }
    }
  }

  // --- Live connection (experimental) -------------------------------------------------

  /** Start or stop the always-on MQTT connection to match the setting. */
  _updateListener() {
    const wanted = this.isMqttVehicle && Boolean(this.getSetting('live_connection'));
    if (!wanted) {
      this._stopListener();
      return;
    }
    if (this.stopListener) return;
    try {
      this.stopListener = this._client().startListener(this.vehicleId, {
        onMessage: message => this._onLiveMessage(message).catch(err => this.error('live message', err.message)),
        onState: (state, err) => {
          this.log(`Live connection ${state}${err ? `: ${err.message}` : ''}`);
          if (state === 'error') this._addEventLog('connection', err ? err.message : 'error');
        },
      });
    } catch (err) {
      this.error('Live connection not started:', err.message);
      this._addEventLog('connection', err.message);
    }
  }

  _stopListener() {
    if (this.stopListener) this.stopListener();
    this.stopListener = null;
    if (this.liveApplyTimer) this.homey.clearTimeout(this.liveApplyTimer);
    this.liveApplyTimer = null;
  }

  /**
   * One message from the live connection. Condition reports update the
   * device; everything else (events, messages, unknown services) and any
   * parameter the car has not reported before goes to the event log and the
   * "Car message received" Flow card, so we can learn what the car sends.
   */
  async _onLiveMessage({ topic, payload, services, params, condition, newKeys = [] }) {
    const kind = this._topicKind(topic);
    const other = services.filter(item => !item || !CONDITION_SERVICES.has(item.service_code));
    const eventTopic = /event|msg|strategy|alarm|notice/i.test(kind);

    for (const item of other.filter(entry => entry && entry.event_code)) await this._handleCarEvent(kind, item);
    const rest = other.filter(entry => !entry || !entry.event_code);
    if (rest.length || (!services.length && eventTopic)) {
      const content = rest.length ? rest : this._withoutEnvelope(payload);
      // Events always fire the Flow; unknown report services are only logged.
      await this._reportCarMessage(kind, content, { trigger: eventTopic });
    }
    if (newKeys.length) {
      const values = Object.fromEntries(newKeys.map(key => [key, params[key]]));
      await this._reportCarMessage(`${kind} (new values)`, values, { trigger: false });
    }

    if (condition) {
      this.pendingLiveCondition = condition;
      if (!this.liveApplyTimer) {
        this.liveApplyTimer = this.homey.setTimeout(() => {
          this.liveApplyTimer = null;
          const pending = this.pendingLiveCondition;
          this.pendingLiveCondition = null;
          if (pending) this._applyLiveCondition(pending).catch(err => this.error('live apply', err.message));
        }, LIVE_APPLY_DELAY_MS);
      }
    } else if (Object.keys(params).length && !this.polling) {
      // No full condition to merge into yet: read one.
      this.homey.setTimeout(() => this.poll(), LIVE_APPLY_DELAY_MS);
    }
  }

  /** Live reports carry no trustworthy seat or steering wheel state; keep what the last poll found. */
  async _applyLiveCondition(condition) {
    if (this.condition) {
      condition.steeringWheelHeat = this.condition.steeringWheelHeat;
      condition.seatHeat = { ...this.condition.seatHeat };
    }
    await this._applyCondition(condition);
  }

  /**
   * Log a message from the car and, for events, fire the Flow card. A message
   * identical to the previous one from the same service (timestamps aside) is
   * skipped for 10 minutes; the car repeats reports in bursts.
   */
  async _reportCarMessage(kind, content, { trigger, label = null }) {
    const compact = this._compact(this._redact(content));
    let service = label || '';
    if (!service && Array.isArray(content)) {
      service = [...new Set(content.map(item => item && (item.event_code || item.service_code || item.command_code)).filter(Boolean))].join(', ');
    }
    const key = `${kind} ${service}`;
    const fingerprint = JSON.stringify(compact, (name, value) => (TIMESTAMP_KEYS.has(name) ? undefined : value));
    this.lastCarMessages = this.lastCarMessages || {};
    const last = this.lastCarMessages[key];
    if (last && last.fingerprint === fingerprint && Date.now() - last.at < REPEAT_WINDOW_MS) return;
    this.lastCarMessages[key] = { fingerprint, at: Date.now() };

    const text = JSON.stringify(compact).slice(0, EVENT_TEXT_MAX);
    this.log('Car message', kind, service, text);
    this._addEventLog(kind, `${service ? `${service} ` : ''}${text}`);
    if (trigger) await this.carMessageTrigger.trigger(this, { kind, service, text }).catch(this.error);
  }

  /**
   * One event from the car (an item with an event_code). It fires "The car
   * sent [event]" unless it repeats a burst, and is logged and fires "The car
   * sent a message" unless the owner hid it in the settings.
   */
  async _handleCarEvent(kind, item) {
    const code = String(item.event_code);
    const name = CAR_EVENTS[code] ? this._localized(CAR_EVENTS[code]) : code;
    const seen = this.getStoreValue('seenEvents') || {};
    if (!seen[code]) {
      seen[code] = { service: item.service_code || null };
      await this.setStoreValue('seenEvents', seen).catch(this.error);
    }

    this.lastEventAt = this.lastEventAt || {};
    const now = Date.now();
    if (BURST_EVENTS.has(code) && now - (this.lastEventAt[code] || 0) < BURST_WINDOW_MS) return;
    this.lastEventAt[code] = now;

    const text = JSON.stringify(this._compact(this._redact(item.params || {}))).slice(0, EVENT_TEXT_MAX);
    await this.carEventTrigger.trigger(this, { event: name, code, text }, { event: code }).catch(this.error);
    if (this._hiddenEvents().has(code.toLowerCase())) return;
    await this._reportCarMessage(kind, item.params || {}, { trigger: true, label: name === code ? code : `${name} (${code})` });
  }

  _hiddenEvents() {
    return new Set(String(this.getSetting('event_filter') || '').split(/[\s,;]+/).filter(Boolean).map(code => code.toLowerCase()));
  }

  /** Choices for the event dropdown: any, the known events, and every event this car has sent. */
  carEventChoices(query) {
    const codes = [...new Set([...Object.keys(CAR_EVENTS), ...Object.keys(this.getStoreValue('seenEvents') || {})])];
    const choices = [
      { id: 'any', name: this.homey.__('flow.any_event') },
      ...codes.map(code => ({ id: code, name: CAR_EVENTS[code] ? this._localized(CAR_EVENTS[code]) : code, description: code })),
    ];
    const q = String(query || '').toLowerCase();
    return choices.filter(choice => !q || choice.name.toLowerCase().includes(q) || choice.id.toLowerCase().includes(q));
  }

  /** Drop empty fields: the car fills every service item with a dozen nulls. */
  _compact(value) {
    if (Array.isArray(value)) return value.map(item => this._compact(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([, item]) => item !== null && item !== undefined && item !== '')
      .map(([name, item]) => [name, this._compact(item)]));
  }

  /** The topic without the `$vdp` prefix and device ids, for example `server/event`. */
  _topicKind(topic) {
    const parts = String(topic || '').split('/');
    if (parts[0] !== '$vdp') return parts.join('/');
    return parts.slice(1).filter(part => part !== parts[1]).join('/') || 'unknown';
  }

  _withoutEnvelope(payload) {
    const { b, did, sers, rs, ...rest } = payload || {};
    return rest;
  }

  _redact(value) {
    if (Array.isArray(value)) return value.map(item => this._redact(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, PRIVATE_KEYS.test(key) ? '…' : this._redact(item)]));
  }

  /** Newest first, in the device settings, so the owner can read it in the Homey app. */
  _addEventLog(kind, text) {
    const time = new Date().toLocaleString(this.homey.i18n.getLanguage(), { timeZone: this.homey.clock.getTimezone() });
    const entries = String(this.getSetting('event_log') || '').split('\n\n').filter(Boolean);
    entries.unshift(`${time} ${kind}: ${text}`);
    this.setSettings({ event_log: entries.slice(0, EVENT_LOG_ENTRIES).join('\n\n') }).catch(err => this.error('event log', err.message));
  }

  /** Wake an S05 and wait for a fresh report, respecting the per-vehicle cooldown. */
  async wakeAndRefresh(timeoutMs = WAKE_REPORT_TIMEOUT_MS) {
    if (!this.isMqttVehicle) return this.poll();
    if (Date.now() - this.lastWakeAt < WAKE_COOLDOWN_MS) {
      this.log('Wake skipped: cooldown active');
      return this.poll();
    }
    this.lastWakeAt = Date.now();
    const previous = this.condition ? this.condition.lastUpdated : null;
    const condition = await this._client().wakeAndWaitForReport(this.vehicleId, previous, timeoutMs);
    if (condition) await this._applyCondition(condition);
    return undefined;
  }

  async _wakeIfStale() {
    if (!this.isMqttVehicle || !this.getSetting('allow_wake')) return;
    const last = this.condition && this.condition.lastUpdated;
    if (last && Date.now() / 1000 - last < WAKE_STALE_AFTER_S) return;
    try {
      await this.wakeAndRefresh(WAKE_BEFORE_COMMAND_TIMEOUT_MS);
    } catch (err) {
      this.log('Wake before command failed, sending anyway:', err.message);
    }
  }

  async _applyCondition(condition) {
    this.condition = condition;
    const set = async (capability, value) => {
      if (value === null || value === undefined || Number.isNaN(value)) return;
      if (!this.hasCapability(capability)) return;
      const hold = this.holds[capability];
      if (hold && Date.now() < hold.until && hold.value !== value) return;
      const previous = this.getCapabilityValue(capability);
      if (previous !== value) {
        await this.setCapabilityValue(capability, value).catch(err => this.error(capability, err.message));
        await this._fireNamedTriggers(capability, value, previous);
      }
    };

    await set('measure_battery', condition.socPercent);
    await set('deepal_range', condition.rangeKm);
    await set('deepal_odometer', condition.odometerKm);
    await set('measure_temperature', condition.insideTemperatureC);
    await set('measure_temperature.outside', condition.outsideTemperatureC);
    await set('measure_humidity', condition.humidityPercent);
    await set('locked', condition.locked);
    await set('deepal_climate', condition.climateOn);
    if (condition.targetTemperatureC !== null && condition.targetTemperatureC >= 16 && condition.targetTemperatureC <= 32) {
      await set('target_temperature', condition.targetTemperatureC);
    }
    for (const [seat, capability] of Object.entries(SEAT_CAPABILITIES)) {
      const level = condition.seatHeat ? condition.seatHeat[seat] : null;
      await set(capability, level === null ? null : String(level));
    }
    await set(STEERING_CAPABILITY, condition.steeringWheelHeat);
    await set('measure_current', condition.chargeCurrentA);
    await set('deepal_charge_time_remaining', condition.remainingChargeTimeMin);

    const doorsOpen = Object.values(condition.doorsOpen).some(Boolean) || condition.hoodOpen;
    await set('alarm_contact.doors', doorsOpen);
    await set('alarm_contact.trunk', condition.trunkOpen);
    await set('alarm_contact.windows', Object.values(condition.windowsOpen).some(Boolean));

    for (const [position, capability] of Object.entries(TIRE_CAPABILITIES)) {
      await set(capability, condition.tires[position].pressureBar);
    }
    const tireAlarms = Object.values(condition.tires).map(tire => tire.alarm).filter(alarm => alarm !== null);
    const tpmsLight = condition.warningLights ? condition.warningLights.tpms : null;
    if (tireAlarms.length || tpmsLight !== null) {
      await set(TIRE_ALARM_CAPABILITY, tireAlarms.some(alarm => alarm !== 0) || tpmsLight === true);
    }

    await this._applyWarningLights(condition);

    const chargingState = this._evChargingState(condition);
    const wasCharging = this.getCapabilityValue('ev_charging_state') === 'plugged_in_charging';
    await set('ev_charging_state', chargingState);
    if (chargingState) {
      const isCharging = chargingState === 'plugged_in_charging';
      if (isCharging && !wasCharging) await this.driver.chargingStartedTrigger.trigger(this).catch(this.error);
      if (!isCharging && wasCharging) await this.driver.chargingStoppedTrigger.trigger(this).catch(this.error);
    }

    if (condition.lastUpdated) {
      await set('deepal_last_update', new Date(condition.lastUpdated * 1000).toLocaleString(this.homey.i18n.getLanguage(), {
        timeZone: this.homey.clock.getTimezone(),
      }));
    }

    this.emitWidgetState();
  }

  /** Pick the text for the Homey language, falling back to English. */
  _localized(text) {
    return text[this.homey.i18n.getLanguage()] || text.en;
  }

  /** Add each warning light on its first report, then trigger the Flow card when one turns on. */
  async _applyWarningLights(condition) {
    const values = { ...(condition.warningLights || {}), keyBatteryLow: condition.keyBatteryLow };
    for (const { key, capability, title } of WARNING_LIGHTS) {
      const value = values[key];
      // null: unknown (not reported, or the car is off and the bits are not trusted).
      if (value === null || value === undefined) continue;
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability);
        await this.setCapabilityOptions(capability, warningLightOptions(title)).catch(this.error);
      }
      const previous = this.getCapabilityValue(capability);
      const wasOn = previous === true;
      if (previous !== value) {
        await this.setCapabilityValue(capability, value).catch(err => this.error(capability, err.message));
        await this._fireNamedTriggers(capability, value, previous);
      }
      if (value && !wasOn) {
        await this.warningLightTrigger.trigger(this, { light: this._localized(title) }).catch(this.error);
      }
    }
  }

  /**
   * Fire the named "opened/closed" and "warning light on/off" cards. Nothing
   * fires for the first value after pairing, except a light that is already on.
   */
  async _fireNamedTriggers(capability, value, previous) {
    const opening = Object.entries(OPENINGS).find(([, item]) => item.capability === capability);
    if (opening && typeof previous === 'boolean') {
      const [part, { title }] = opening;
      const card = this.namedTriggers[value ? 'opening_opened' : 'opening_closed'];
      await card.trigger(this, { part: this._localized(title) }, { part }).catch(this.error);
      return;
    }
    const light = Object.entries(LIGHTS).find(([, item]) => item.capability === capability);
    if (light && (previous === true || value === true)) {
      const [id, { title }] = light;
      const card = this.namedTriggers[value ? 'warning_light_turned_on' : 'warning_light_turned_off'];
      await card.trigger(this, { light: this._localized(title) }, { light: id }).catch(this.error);
    }
  }

  /** For the "… is open" condition card. */
  isOpen(part) {
    const parts = part === 'any' ? Object.keys(OPENINGS) : [part];
    return parts.some(id => OPENINGS[id] && this.hasCapability(OPENINGS[id].capability) && this.getCapabilityValue(OPENINGS[id].capability) === true);
  }

  /** For the "… is on" condition card. */
  isWarningLightOn(light) {
    const ids = light === 'any' ? Object.keys(LIGHTS) : [light];
    return ids.some(id => LIGHTS[id] && this.hasCapability(LIGHTS[id].capability) && this.getCapabilityValue(LIGHTS[id].capability) === true);
  }

  _evChargingState(condition) {
    if (condition.charging === true) return 'plugged_in_charging';
    if (condition.chargerConnected === true) return 'plugged_in';
    if (condition.chargerConnected === false || condition.charging === false) return 'plugged_out';
    return null;
  }

  async _handleError(err) {
    this.error(err.message);
    if (err instanceof DeepalAuthError) {
      await this.setUnavailable(this.homey.__('errors.session_expired')).catch(this.error);
      this.emitWidgetState();
    }
  }

  // --- Dashboard widget ------------------------------------------------------------

  /** Everything the car widget draws, including the per-door detail the capabilities aggregate. */
  getWidgetState() {
    const value = capability => (this.hasCapability(capability) ? this.getCapabilityValue(capability) : null);
    const condition = this.condition;
    const tire = position => ({
      bar: value(TIRE_CAPABILITIES[position]),
      alarm: condition ? Boolean(condition.tires[position].alarm) : false,
    });
    return {
      carId: this.vehicleId,
      name: this.getName(),
      available: this.getAvailable(),
      isMqtt: this.isMqttVehicle,
      hasPin: Boolean(this.getSetting('control_pin')),
      lastUpdated: condition ? condition.lastUpdated : null,
      battery: value('measure_battery'),
      rangeKm: value('deepal_range'),
      chargingState: value('ev_charging_state'),
      chargeCurrentA: value('measure_current'),
      chargeTimeRemainingMin: value('deepal_charge_time_remaining'),
      locked: value('locked'),
      climateOn: value('deepal_climate'),
      targetTemperature: value('target_temperature'),
      insideTemperature: value('measure_temperature'),
      outsideTemperature: value('measure_temperature.outside'),
      doors: condition ? condition.doorsOpen : null,
      windows: condition ? condition.windowsOpen : null,
      hoodOpen: condition ? condition.hoodOpen : null,
      trunkOpen: value('alarm_contact.trunk'),
      anyDoorOpen: value('alarm_contact.doors'),
      anyWindowOpen: value('alarm_contact.windows'),
      tires: {
        frontLeft: tire('frontLeft'),
        frontRight: tire('frontRight'),
        rearLeft: tire('rearLeft'),
        rearRight: tire('rearRight'),
      },
      warnings: WARNING_LIGHTS.filter(light => value(light.capability) === true).map(light => this._localized(light.title)),
      seatHeat: {
        driver: value(SEAT_CAPABILITIES.driver) === null ? null : Number(value(SEAT_CAPABILITIES.driver)),
        passenger: value(SEAT_CAPABILITIES.passenger) === null ? null : Number(value(SEAT_CAPABILITIES.passenger)),
      },
      steeringWheelHeat: value(STEERING_CAPABILITY),
    };
  }

  emitWidgetState() {
    this.homey.api.realtime('deepal:state', this.getWidgetState()).catch(err => this.error('widget realtime', err.message));
  }

  /** Run a widget action. Resolves when the car confirmed it; throws a readable error otherwise. */
  async runWidgetAction(action, value) {
    const setAfter = async (capability, newValue, listener) => {
      await listener;
      await this.setCapabilityValue(capability, newValue).catch(this.error);
    };
    switch (action) {
      case 'lock': await setAfter('locked', true, this.triggerCapabilityListener('locked', true)); break;
      case 'unlock': await setAfter('locked', false, this.triggerCapabilityListener('locked', false)); break;
      case 'climate_on': await this.flowClimateOn({ temperature: Number(value) || this.getCapabilityValue('target_temperature') || 22 }); break;
      case 'climate_off': await this.flowClimateOff(); break;
      case 'set_temperature': {
        const temperature = Math.min(32, Math.max(16, Math.round(Number(value) * 2) / 2));
        await setAfter('target_temperature', temperature, this.triggerCapabilityListener('target_temperature', temperature));
        break;
      }
      case 'flash': await this.flowFlash(); break;
      case 'horn': await this.flowHorn(); break;
      case 'open_trunk': await this.flowOpenTrunk(); break;
      case 'windows_open': await this.flowSetWindows({ state: 'open' }); break;
      case 'windows_close': await this.flowSetWindows({ state: 'close' }); break;
      case 'refresh': await this.flowWakeAndRefresh(); break;
      case 'seat_heat_driver': await this._setSeatHeat({ driver: Number(value) }); break;
      case 'seat_heat_passenger': await this._setSeatHeat({ passenger: Number(value) }); break;
      case 'steering_on': await this._setSteeringWheelHeat(true); break;
      case 'steering_off': await this._setSteeringWheelHeat(false); break;
      default: throw new Error(`Unknown action: ${action}`);
    }
    this.emitWidgetState();
  }

  // --- Commands --------------------------------------------------------------------

  /** Send a signed command, wait for the car to confirm and refresh. Throws a readable error. */
  /**
   * Commands run one at a time: a Flow starts its actions together, and
   * overlapping commands make the car act on only one of them.
   */
  _runCommand(send, options) {
    const run = () => this._runCommandNow(send, options);
    const result = (this.commandQueue || Promise.resolve()).then(run, run);
    this.commandQueue = result.catch(() => {});
    return result;
  }

  async _runCommandNow(send, { pin = false } = {}) {
    if (pin && !this.getSetting('control_pin')) throw new Error(this.homey.__('errors.pin_required'));
    if (pin) await this._wakeIfStale();
    try {
      const client = this._client();
      const commandId = await send(client);
      const result = await client.waitForCommand(this.vehicleId, commandId);
      if (result.status === 'failed') {
        throw new Error(this.homey.__('errors.command_failed', { reason: result.message || result.raw?.resultCode || '?' }));
      }
      // No answer from the car within the wait: it may never have received the command.
      if (result.status === 'pending') throw new Error(this.homey.__('errors.command_unconfirmed'));
      this.homey.setTimeout(() => this.poll(), 5000);
    } catch (err) {
      await this._handleError(err);
      throw err;
    }
  }

  _setClimate(enabled, targetTemperature) {
    const temperature = Number(targetTemperature) || 22;
    const runtime = Number(this.getSetting('climate_runtime')) || 30;
    return this._runCommand(client => client.setAirConditioner(this.vehicleId, enabled, temperature, runtime));
  }

  /** Remember a confirmed value so a stale report right after the command cannot flip it back. */
  async _confirm(capability, value) {
    this.holds[capability] = { value, until: Date.now() + COMMAND_HOLD_MS };
    await this.setCapabilityValue(capability, value).catch(this.error);
  }

  async _setSeatHeat(levels) {
    await this._runCommand(client => client.setSeatHeat(this.vehicleId, levels));
    for (const [seat, level] of Object.entries(levels)) {
      await this._confirm(SEAT_CAPABILITIES[seat], String(level));
    }
    this.emitWidgetState();
  }

  async _setSteeringWheelHeat(on) {
    await this._runCommand(client => client.setSteeringWheelHeat(this.vehicleId, on));
    await this._confirm(STEERING_CAPABILITY, Boolean(on));
    this.emitWidgetState();
  }

  /** Flash/horn actions: refuse while the car still runs the previous cycle; start the cooldown once accepted. */
  async _runTimedAction(action, actionType) {
    const wait = (this.lastActionAt[action] || 0) + ACTION_COOLDOWN_MS[action] - Date.now();
    if (wait > 0) throw new Error(this.homey.__('errors.cooldown', { seconds: Math.ceil(wait / 1000) }));
    await this._runCommand(client => client.flashHonk(this.vehicleId, actionType));
    this.lastActionAt[action] = Date.now();
  }

  // --- Flow card handlers (registered in app.js) -----------------------------------

  async flowClimateOn({ temperature }) {
    await this._setClimate(true, temperature);
    await this.setCapabilityValue('target_temperature', temperature).catch(this.error);
    await this.setCapabilityValue('deepal_climate', true).catch(this.error);
  }

  async flowClimateOff() {
    await this._setClimate(false, this.getCapabilityValue('target_temperature'));
    await this.setCapabilityValue('deepal_climate', false).catch(this.error);
  }

  async flowFlash() {
    await this._runTimedAction('flash', FLASH_HONK.FLASH);
  }

  async flowHorn() {
    await this._runTimedAction('horn', FLASH_HONK.HORN);
  }

  async flowFlashAndHorn() {
    await this._runTimedAction('flashAndHorn', FLASH_HONK.FLASH_AND_HORN);
  }

  async flowOpenTrunk() {
    await this._runCommand(client => client.setTrunk(this.vehicleId, true), { pin: true });
  }

  async flowSetWindows({ state }) {
    await this._runCommand(client => client.setWindows(this.vehicleId, state === 'open'), { pin: true });
  }

  async flowSetChargeLimit({ percent }) {
    // Not supported by the S05 EV (accepted without effect); the PHEV supports it.
    await this._runCommand(client => client.setChargeLimit(this.vehicleId, percent));
  }

  async flowWakeAndRefresh() {
    await this.wakeAndRefresh();
  }

  async flowSetSeatHeat({ seat, level }) {
    const value = Number(level);
    const levels = seat === 'both' ? { driver: value, passenger: value } : { [seat]: value };
    await this._setSeatHeat(levels);
  }

  async flowSetSteeringWheelHeat({ state }) {
    await this._setSteeringWheelHeat(state === 'on');
  }

}

module.exports = VehicleDevice;
