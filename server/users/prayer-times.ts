import { CalculationMethod, Coordinates, HighLatitudeRule, Madhab, PrayerTimes } from 'adhan';
import { HttpError } from '../errors.js';

export const PRAYER_NAMES = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'] as const;
export type PrayerName = typeof PRAYER_NAMES[number];
export type PrayerKind = 'adhan' | 'before' | 'jamaat' | 'custom';
export type PrayerSettings = {
  version: 1; enabled: boolean; language: 'en' | 'ur' | 'ar';
  location: { latitude: number; longitude: number; label: string; zone: string };
  method: 'karachi' | 'mwl' | 'ummAlQura' | 'egyptian' | 'northAmerica' | 'dubai';
  madhab: 'hanafi' | 'shafi';
  highLatitudeRule: 'recommended' | 'middleOfNight' | 'seventhOfNight' | 'twilightAngle';
  preReminderMinutes: 0 | 5 | 10 | 15 | 30; volume: number; respectSilent: true;
  prayers: Record<PrayerName, { enabled: boolean; sound: 'azan' | 'tone' | 'silent'; offsetMinutes: number; manualMinutes: number | null; jamaatMinutes: number | null }>;
  customReminders: { id: string; label: string; minutes: number; weekdays: number[]; enabled: boolean; sound: 'tone' | 'silent' }[];
};
export type PrayerEvent = {
  id: string; at: number; date: string; prayer: PrayerName | 'custom';
  kind: PrayerKind; label: string; silent: boolean; beforeMinutes?: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function invalid(): never { throw new HttpError(400, 'Choose valid prayer reminder settings.'); }
function bool(value: unknown): boolean { if (typeof value !== 'boolean') invalid(); return value; }
function integer(value: unknown, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) invalid();
  return value;
}
function number(value: unknown, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) invalid();
  return value;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value.trim();
}
function choice<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) invalid();
  return value as T;
}
function optionalMinutes(value: unknown): number | null { return value === null ? null : integer(value, 0, 1439); }

export function validatePrayerSettings(value: unknown): PrayerSettings {
  const input = object(value, ['version', 'enabled', 'language', 'location', 'method', 'madhab', 'highLatitudeRule', 'preReminderMinutes', 'volume', 'respectSilent', 'prayers', 'customReminders']);
  if (input.version !== 1 || input.respectSilent !== true || ![0, 5, 10, 15, 30].includes(Number(input.preReminderMinutes)) || typeof input.preReminderMinutes !== 'number') invalid();
  const loc = object(input.location, ['latitude', 'longitude', 'label', 'zone']);
  const zone = text(loc.zone, 100);
  try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { invalid(); }
  const prayersInput = object(input.prayers, PRAYER_NAMES);
  const prayers = {} as PrayerSettings['prayers'];
  for (const name of PRAYER_NAMES) {
    const item = object(prayersInput[name], ['enabled', 'sound', 'offsetMinutes', 'manualMinutes', 'jamaatMinutes']);
    prayers[name] = {
      enabled: bool(item.enabled), sound: choice(item.sound, ['azan', 'tone', 'silent']),
      offsetMinutes: integer(item.offsetMinutes, -60, 60), manualMinutes: optionalMinutes(item.manualMinutes),
      jamaatMinutes: optionalMinutes(item.jamaatMinutes),
    };
  }
  if (!Array.isArray(input.customReminders) || input.customReminders.length > 10) invalid();
  const seen = new Set<string>();
  const customReminders = input.customReminders.map((value) => {
    const item = object(value, ['id', 'label', 'minutes', 'weekdays', 'enabled', 'sound']);
    const id = text(item.id, 40);
    if (!/^[A-Za-z0-9_-]+$/.test(id) || seen.has(id) || !Array.isArray(item.weekdays) || item.weekdays.length < 1 || item.weekdays.length > 7) invalid();
    seen.add(id);
    const weekdays = item.weekdays.map((day) => integer(day, 1, 7));
    if (new Set(weekdays).size !== weekdays.length) invalid();
    return { id, label: text(item.label, 80), minutes: integer(item.minutes, 0, 1439), weekdays,
      enabled: bool(item.enabled), sound: choice(item.sound, ['tone', 'silent']) };
  });
  return {
    version: 1, enabled: bool(input.enabled), language: choice(input.language, ['en', 'ur', 'ar']),
    location: { latitude: number(loc.latitude, -90, 90), longitude: number(loc.longitude, -180, 180), label: text(loc.label, 100), zone },
    method: choice(input.method, ['karachi', 'mwl', 'ummAlQura', 'egyptian', 'northAmerica', 'dubai']),
    madhab: choice(input.madhab, ['hanafi', 'shafi']),
    highLatitudeRule: choice(input.highLatitudeRule, ['recommended', 'middleOfNight', 'seventhOfNight', 'twilightAngle']),
    preReminderMinutes: input.preReminderMinutes as PrayerSettings['preReminderMinutes'],
    volume: number(input.volume, 0, 1), respectSilent: true, prayers, customReminders,
  };
}

function formatter(zone: string): Intl.DateTimeFormat {
  let value = formatters.get(zone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-CA', { timeZone: zone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    if (formatters.size >= 128) formatters.delete(formatters.keys().next().value!);
    formatters.set(zone, value);
  }
  return value;
}
function civilParts(at: number, zone: string) {
  const parts = formatter(zone).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}
export function prayerLocalDate(at: number, zone: string): string {
  const p = civilParts(at, zone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
export function prayerDateOffset(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function wallValue(at: number, zone: string): number {
  const p = civilParts(at, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
export function prayerWallTime(date: string, minutes: number, zone: string): number {
  const [year, month, day] = date.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const probe = target + hours * 3_600_000;
    offsets.add(wallValue(probe, zone) - probe);
  }
  const candidates = [...offsets].map((offset) => target - offset).sort((a, b) => a - b);
  const exact = candidates.find((at) => wallValue(at, zone) === target);
  if (exact !== undefined) return exact;
  // Match ZonedDateTime: gaps move forward by the gap; overlaps use the earlier instant.
  const shifted = candidates.map((at) => ({ at, delta: wallValue(at, zone) - target }))
    .filter((value) => value.delta > 0).sort((a, b) => a.delta - b.delta || a.at - b.at)[0];
  if (!shifted) throw new Error('Prayer reminder wall time could not be resolved.');
  return shifted.at;
}

export function prayerEventsForDate(settings: PrayerSettings, date: string): PrayerEvent[] {
  if (!settings.enabled) return [];
  const methods = { karachi: CalculationMethod.Karachi, mwl: CalculationMethod.MuslimWorldLeague,
    ummAlQura: CalculationMethod.UmmAlQura, egyptian: CalculationMethod.Egyptian,
    northAmerica: CalculationMethod.NorthAmerica, dubai: CalculationMethod.Dubai };
  const params = methods[settings.method]();
  params.methodAdjustments = { fajr: 0, sunrise: settings.method === 'dubai' ? -3 : 0,
    dhuhr: settings.method === 'ummAlQura' ? 0 : settings.method === 'dubai' ? 3 : 1,
    asr: settings.method === 'dubai' ? 3 : 0, maghrib: settings.method === 'dubai' ? 3 : 0, isha: 0 };
  params.madhab = settings.madhab === 'hanafi' ? Madhab.Hanafi : Madhab.Shafi;
  params.highLatitudeRule = settings.highLatitudeRule === 'recommended'
    ? Math.abs(settings.location.latitude) >= 48 ? HighLatitudeRule.SeventhOfTheNight : HighLatitudeRule.MiddleOfTheNight
    : { middleOfNight: HighLatitudeRule.MiddleOfTheNight, seventhOfNight: HighLatitudeRule.SeventhOfTheNight, twilightAngle: HighLatitudeRule.TwilightAngle }[settings.highLatitudeRule];
  const [year, month, day] = date.split('-').map(Number);
  const times = new PrayerTimes(new Coordinates(settings.location.latitude, settings.location.longitude), new Date(year, month - 1, day, 12), params);
  const events: PrayerEvent[] = [];
  for (const name of PRAYER_NAMES) {
    const config = settings.prayers[name];
    if (!config.enabled) continue;
    const base = config.manualMinutes === null ? times[name].getTime() : prayerWallTime(date, config.manualMinutes, settings.location.zone);
    const at = base + config.offsetMinutes * 60_000;
    if (Number.isFinite(at)) {
      events.push({ id: `${date}:${name}:adhan`, at, date, prayer: name, kind: 'adhan', label: name, silent: config.sound === 'silent' });
      if (settings.preReminderMinutes) events.push({ id: `${date}:${name}:before`, at: at - settings.preReminderMinutes * 60_000,
        date, prayer: name, kind: 'before', label: name, silent: config.sound === 'silent', beforeMinutes: settings.preReminderMinutes });
    }
    if (config.jamaatMinutes !== null) {
      const jamaatDate = name === 'isha' && config.jamaatMinutes < 720 ? prayerDateOffset(date, 1) : date;
      events.push({ id: `${date}:${name}:jamaat`, at: prayerWallTime(jamaatDate, config.jamaatMinutes, settings.location.zone),
        date, prayer: name, kind: 'jamaat', label: name, silent: config.sound === 'silent' });
    }
  }
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
  for (const custom of settings.customReminders) {
    if (!custom.enabled || !custom.weekdays.includes(weekday)) continue;
    events.push({ id: `${date}:custom:${custom.id}`, at: prayerWallTime(date, custom.minutes, settings.location.zone),
      date, prayer: 'custom', kind: 'custom', label: custom.label, silent: custom.sound === 'silent' });
  }
  return events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}
export function prayerEventsNear(settings: PrayerSettings, at: number): PrayerEvent[] {
  const date = prayerLocalDate(at, settings.location.zone);
  return [-1, 0, 1].flatMap((days) => prayerEventsForDate(settings, prayerDateOffset(date, days)))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}
