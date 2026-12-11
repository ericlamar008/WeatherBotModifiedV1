export interface CityLocation {
  slug: string;
  name: string;
  unit: 'C' | 'F';
  region: 'us' | 'eu' | 'asia' | 'ca' | 'sa' | 'af' | 'intl';
  tz: string;
  station: string;
  lat: number;
  lon: number;
  resolve_source: 'wunderground' | 'noaa' | 'hko';
}

export const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

export const IRAN_TZ_NAME = 'Asia/Tehran';

export const US_CITIES = new Set<string>([
  'atlanta',
  'austin',
  'chicago',
  'dallas',
  'denver',
  'houston',
  'los-angeles',
  'miami',
  'nyc',
  'seattle',
]);

export const GEO_UPGRADED_CITIES = new Set<string>([
  'jeddah',
  'tel-aviv',
  'seoul',
  'mexico-city',
  'toronto',
  'madrid',
  'milan',
  'paris',
  'houston',
  'miami',
  'nyc',
  'kuala-lumpur',
  'shanghai',
  'buenos-aires',
  'denver',
]);

export const GEM_PRUNED_CITIES = new Set<string>([
  'jeddah',
  'seoul',
  'tel-aviv',
  'toronto',
  'mexico-city',
  'seattle',
  'buenos-aires',
  'kuala-lumpur',
  'milan',
  'shanghai',
]);

export const LOCATIONS: Record<string, CityLocation> = {
  ankara: { slug: 'ankara', name: 'Ankara', unit: 'C', region: 'eu', tz: 'Europe/Istanbul', station: 'LTAC', lat: 40.1281, lon: 32.9951, resolve_source: 'wunderground' },
  atlanta: { slug: 'atlanta', name: 'Atlanta', unit: 'F', region: 'us', tz: 'America/New_York', station: 'KATL', lat: 33.6407, lon: -84.4277, resolve_source: 'wunderground' },
  austin: { slug: 'austin', name: 'Austin', unit: 'F', region: 'us', tz: 'America/Chicago', station: 'KAUS', lat: 30.1975, lon: -97.6664, resolve_source: 'wunderground' },
  'buenos-aires': { slug: 'buenos-aires', name: 'Buenos Aires', unit: 'C', region: 'sa', tz: 'America/Argentina/Buenos_Aires', station: 'SAEZ', lat: -34.8222, lon: -58.5358, resolve_source: 'noaa' },
  'cape-town': { slug: 'cape-town', name: 'Cape Town', unit: 'C', region: 'af', tz: 'Africa/Johannesburg', station: 'FACT', lat: -33.9648, lon: 18.6017, resolve_source: 'wunderground' },
  chicago: { slug: 'chicago', name: 'Chicago', unit: 'F', region: 'us', tz: 'America/Chicago', station: 'KORD', lat: 41.9742, lon: -87.9073, resolve_source: 'wunderground' },
  dallas: { slug: 'dallas', name: 'Dallas', unit: 'F', region: 'us', tz: 'America/Chicago', station: 'KDAL', lat: 32.8471, lon: -96.8518, resolve_source: 'wunderground' },
  denver: { slug: 'denver', name: 'Denver', unit: 'F', region: 'us', tz: 'America/Denver', station: 'KBKF', lat: 39.7017, lon: -104.7527, resolve_source: 'wunderground' },
  'hong-kong': { slug: 'hong-kong', name: 'Hong Kong', unit: 'C', region: 'asia', tz: 'Asia/Hong_Kong', station: 'HKO', lat: 22.3022, lon: 114.1746, resolve_source: 'hko' },
  houston: { slug: 'houston', name: 'Houston', unit: 'F', region: 'us', tz: 'America/Chicago', station: 'KHOU', lat: 29.6454, lon: -95.2789, resolve_source: 'wunderground' },
  istanbul: { slug: 'istanbul', name: 'Istanbul', unit: 'C', region: 'eu', tz: 'Europe/Istanbul', station: 'LTFM', lat: 41.2753, lon: 28.7519, resolve_source: 'noaa' },
  jeddah: { slug: 'jeddah', name: 'Jeddah', unit: 'C', region: 'asia', tz: 'Asia/Riyadh', station: 'OEJN', lat: 21.6796, lon: 39.1565, resolve_source: 'wunderground' },
  'kuala-lumpur': { slug: 'kuala-lumpur', name: 'Kuala Lumpur', unit: 'C', region: 'asia', tz: 'Asia/Kuala_Lumpur', station: 'WMKK', lat: 2.7456, lon: 101.7099, resolve_source: 'wunderground' },
  'los-angeles': { slug: 'los-angeles', name: 'Los Angeles', unit: 'F', region: 'us', tz: 'America/Los_Angeles', station: 'KLAX', lat: 33.9416, lon: -118.4085, resolve_source: 'wunderground' },
  madrid: { slug: 'madrid', name: 'Madrid', unit: 'C', region: 'eu', tz: 'Europe/Madrid', station: 'LEMD', lat: 40.4983, lon: -3.5676, resolve_source: 'wunderground' },
  'mexico-city': { slug: 'mexico-city', name: 'Mexico City', unit: 'C', region: 'sa', tz: 'America/Mexico_City', station: 'MMMX', lat: 19.4363, lon: -99.0721, resolve_source: 'wunderground' },
  miami: { slug: 'miami', name: 'Miami', unit: 'F', region: 'us', tz: 'America/New_York', station: 'KMIA', lat: 25.7959, lon: -80.287, resolve_source: 'wunderground' },
  milan: { slug: 'milan', name: 'Milan', unit: 'C', region: 'eu', tz: 'Europe/Rome', station: 'LIMC', lat: 45.6306, lon: 8.7281, resolve_source: 'wunderground' },
  munich: { slug: 'munich', name: 'Munich', unit: 'C', region: 'eu', tz: 'Europe/Berlin', station: 'EDDM', lat: 48.3537, lon: 11.775, resolve_source: 'wunderground' },
  nyc: { slug: 'nyc', name: 'New York', unit: 'F', region: 'us', tz: 'America/New_York', station: 'KLGA', lat: 40.7772, lon: -73.8726, resolve_source: 'wunderground' },
  paris: { slug: 'paris', name: 'Paris', unit: 'C', region: 'eu', tz: 'Europe/Paris', station: 'LFPB', lat: 48.9694, lon: 2.4414, resolve_source: 'wunderground' },
  seattle: { slug: 'seattle', name: 'Seattle', unit: 'F', region: 'us', tz: 'America/Los_Angeles', station: 'KSEA', lat: 47.4447, lon: -122.3144, resolve_source: 'noaa' },
  seoul: { slug: 'seoul', name: 'Seoul', unit: 'C', region: 'asia', tz: 'Asia/Seoul', station: 'RKSI', lat: 37.4691, lon: 126.4505, resolve_source: 'wunderground' },
  shanghai: { slug: 'shanghai', name: 'Shanghai', unit: 'C', region: 'asia', tz: 'Asia/Shanghai', station: 'ZSPD', lat: 31.1443, lon: 121.8083, resolve_source: 'wunderground' },
  singapore: { slug: 'singapore', name: 'Singapore', unit: 'C', region: 'asia', tz: 'Asia/Singapore', station: 'WSSS', lat: 1.3502, lon: 103.994, resolve_source: 'wunderground' },
  'tel-aviv': { slug: 'tel-aviv', name: 'Tel Aviv', unit: 'C', region: 'asia', tz: 'Asia/Jerusalem', station: 'LLBG', lat: 32.0114, lon: 34.8867, resolve_source: 'noaa' },
  tokyo: { slug: 'tokyo', name: 'Tokyo', unit: 'C', region: 'asia', tz: 'Asia/Tokyo', station: 'RJTT', lat: 35.5494, lon: 139.7798, resolve_source: 'wunderground' },
  toronto: { slug: 'toronto', name: 'Toronto', unit: 'C', region: 'ca', tz: 'America/Toronto', station: 'CYYZ', lat: 43.6772, lon: -79.6306, resolve_source: 'wunderground' },
};

const NAME_TO_SLUG: Record<string, string> = Object.fromEntries(
  Object.values(LOCATIONS).map((loc) => [loc.name.toLowerCase(), loc.slug]),
);

export function getCitySlugFromName(nameStr: string): string {
  const low = (nameStr || '').trim().toLowerCase();
  if (low in NAME_TO_SLUG) {
    return NAME_TO_SLUG[low];
  }
  return low.replace(/\s+/g, '-');
}

export function getCityName(slug: string, fallback?: string): string {
  return LOCATIONS[slug]?.name || fallback || slug;
}

export function buildPolymarketUrl(citySlug: string, dateStr: string, isMin = false): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!match) return 'https://polymarket.com';
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const month = MONTHS[monthIdx];
  if (!month) return 'https://polymarket.com';
  const kind = isMin ? 'lowest' : 'highest';
  return `https://polymarket.com/event/${kind}-temperature-in-${citySlug}-on-${month}-${day}-${year}`;
}

export function formatIranDateTime(isoOrDate: string | Date): string {
  const dt = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(dt.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: IRAN_TZ_NAME,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return `${dt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }
}

export function formatIranDate(isoOrDate: string | Date): string {
  const dt = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(dt.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: IRAN_TZ_NAME,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return dt.toISOString().slice(0, 10);
  }
}

export function getIranHour(isoOrDate: string | Date): number {
  const dt = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(dt.getTime())) return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: IRAN_TZ_NAME,
      hour: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const h = Number(parts.find((p) => p.type === 'hour')?.value || '0');
    return h % 24;
  } catch {
    return (dt.getUTCHours() + 3) % 24;
  }
}

export function formatIranTimeRange(lockedAt?: string | null, closedAt?: string | null): string {
  if (!lockedAt || !closedAt) return '-';
  const d1 = new Date(lockedAt);
  const d2 = new Date(closedAt);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return '-';
  const fmt = (d: Date) => {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: IRAN_TZ_NAME,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(d);
      const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
      return `${get('hour')}:${get('minute')}`;
    } catch {
      return d.toISOString().slice(11, 16);
    }
  };
  const date1 = formatIranDate(d1);
  const date2 = formatIranDate(d2);
  if (date1 && date2 && date1 !== date2) {
    return `${date1.slice(5)} ${fmt(d1)} → ${date2.slice(5)} ${fmt(d2)}`;
  }
  return `${fmt(d1)} → ${fmt(d2)}`;
}

export interface LocalDayStatusResult {
  kind: 'local_day_open' | 'awaiting_settlement';
  remainingSeconds: number;
}

export function localDayStatus(dateStr: string, tzName: string, now: Date = new Date()): LocalDayStatusResult {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!match) {
    return { kind: 'awaiting_settlement', remainingSeconds: 0 };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // Compute UTC timestamp corresponding to 23:59:59 on target local date in tzName
  try {
    // Approximate midnight UTC of next day, then adjust by timezone offset
    const nextDayUtc = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
    const probe = new Date(nextDayUtc);
    const localParts = new Intl.DateTimeFormat('en-US', {
      timeZone: tzName || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(probe);
    const get = (t: string) => Number(localParts.find((p) => p.type === t)?.value || '0');
    const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    const offsetMs = localAsUtc - nextDayUtc;
    const endOfLocalDayUtc = nextDayUtc - offsetMs;
    const remainingSeconds = Math.floor((endOfLocalDayUtc - now.getTime()) / 1000);
    if (remainingSeconds > 0) {
      return { kind: 'local_day_open', remainingSeconds };
    }
    return { kind: 'awaiting_settlement', remainingSeconds: 0 };
  } catch {
    const endUtc = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
    const remainingSeconds = Math.floor((endUtc - now.getTime()) / 1000);
    if (remainingSeconds > 0) {
      return { kind: 'local_day_open', remainingSeconds };
    }
    return { kind: 'awaiting_settlement', remainingSeconds: 0 };
  }
}

export function hoursLeftStr(hours: number | null | undefined): string {
  if (hours == null || Number.isNaN(hours)) return '';
  const totalMinutes = Math.max(0, Math.round(hours * 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${h}h ${m}m remaining`;
}
